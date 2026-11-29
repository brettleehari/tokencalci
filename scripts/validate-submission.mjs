// Validates a submitted benchmark before it can become an anchor.
//
// This project holds no shared credentials: whoever runs a sweep uses their own key
// and submits the result. That is the right security posture, and it moves the whole
// trust question into review — a submitted file is a claim about hardware nobody else
// touched.
//
// So the checks here are mostly semantic rather than structural. A JSON file with the
// right keys is easy; a run whose numbers are internally consistent, whose
// environment is fully recorded, and whose throughput moves the way a real serving
// stack moves, is not. None of this can prove a result honest. All of it makes an
// inconsistent one visible, and tells the submitter what is missing.
//
//   npm run bench:validate data/benchmarks/<file>.json
//   npm run bench:validate                      # every file, as CI runs it

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, basename } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIR = join(ROOT, 'data', 'benchmarks')

const problems = []
const warnings = []
const fail = (f, msg) => problems.push(`${f}: ${msg}`)
const warn = (f, msg) => warnings.push(`${f}: ${msg}`)

function validate(file) {
  const f = basename(file)
  let run
  try {
    run = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    return fail(f, `not valid JSON — ${e.message}`)
  }

  // ---- 1. the contract -------------------------------------------------------
  if (run.schema !== 'tokencalci/benchmark@1') {
    fail(f, `schema must be "tokencalci/benchmark@1", got ${JSON.stringify(run.schema)}`)
  }
  for (const k of ['measuredAt', 'model', 'precision', 'environment', 'engine', 'rows']) {
    if (run[k] == null) fail(f, `missing required field "${k}"`)
  }
  if (problems.length) return
  if (!/^\d{4}-\d{2}-\d{2}$/.test(run.measuredAt)) fail(f, `measuredAt must be YYYY-MM-DD, got "${run.measuredAt}"`)
  if (Date.parse(run.measuredAt) > Date.now() + 864e5) fail(f, `measuredAt is in the future`)

  // ---- 2. the environment, which is what makes it reviewable -----------------
  const env = run.environment || {}
  for (const k of ['gpuName', 'gpuCount', 'driver']) {
    if (!env[k]) fail(f, `environment.${k} is required — a throughput number whose hardware is unknown cannot be compared`)
  }
  if (!run.engine?.version) fail(f, 'engine.version is required — throughput moves by ~2x per serving-engine generation')

  // The interconnect is the whole tensor-parallelism question. NVLink and PCIe
  // answer differently, and published benchmarks almost never say which.
  if (!env.interconnect || env.interconnect === 'unknown') {
    if ((env.gpuCount ?? 0) > 1) {
      fail(f, 'environment.interconnect is unknown on a multi-GPU run — NVLink and PCIe answer different questions about tensor parallelism')
    } else {
      warn(f, 'environment.interconnect is unknown (acceptable on a single GPU)')
    }
  }
  if (env.gpusHomogeneous === false) fail(f, 'the GPUs were not identical — a mixed machine cannot test parallelism scaling')

  // ---- 3. the rows -----------------------------------------------------------
  const rows = Array.isArray(run.rows) ? run.rows : []
  const ok = rows.filter((r) => !r.failed)
  if (!ok.length) return fail(f, 'no successful rows')
  if (ok.length < 2) warn(f, 'only one successful row — too few to show any trend')

  for (const [i, r] of ok.entries()) {
    const where = `rows[${i}] (tp=${r.tp}, concurrency=${r.concurrency})`
    for (const k of ['tp', 'concurrency', 'totalTokPerSec']) {
      if (typeof r[k] !== 'number' || !Number.isFinite(r[k])) fail(f, `${where}: ${k} must be a finite number`)
    }
    if (r.totalTokPerSec <= 0) fail(f, `${where}: totalTokPerSec must be positive`)
    if (r.tp > (env.gpuCount ?? 0)) fail(f, `${where}: tp=${r.tp} exceeds the ${env.gpuCount} GPUs recorded`)
    // Output throughput is a subset of total, by construction.
    if (r.outputTokPerSec != null && r.outputTokPerSec > r.totalTokPerSec * 1.001) {
      fail(f, `${where}: outputTokPerSec exceeds totalTokPerSec — these cannot both be right`)
    }
    if (r.ttftMsP99 != null && r.ttftMsP50 != null && r.ttftMsP99 < r.ttftMsP50) {
      fail(f, `${where}: p99 time-to-first-token is below p50`)
    }
    if (r.completed != null && r.completed <= 0) fail(f, `${where}: completed must be positive`)
  }

  // ---- 4. does it behave like a serving stack? -------------------------------
  // Continuous batching means throughput rises with concurrency, steeply at first.
  // A flat curve usually means the client, not the server, was the bottleneck.
  const byTp = {}
  for (const r of ok) (byTp[r.tp] ||= []).push(r)
  for (const [tp, rs] of Object.entries(byTp)) {
    if (rs.length < 2) continue
    const sorted = [...rs].sort((a, b) => a.concurrency - b.concurrency)
    const lo = sorted[0], hi = sorted[sorted.length - 1]
    if (hi.concurrency / lo.concurrency >= 8 && hi.totalTokPerSec < lo.totalTokPerSec * 1.5) {
      warn(f, `tp=${tp}: throughput barely moved from concurrency ${lo.concurrency} to ${hi.concurrency} ` +
        `(${Math.round(lo.totalTokPerSec)} -> ${Math.round(hi.totalTokPerSec)} tok/s). ` +
        `Continuous batching should scale here — check the load generator was not the bottleneck.`)
    }
  }

  // ---- 5. verification status ------------------------------------------------
  // A single run is one person's machine on one day. `verified` means a second,
  // independent submission reproduced the same configuration.
  if (run.verified != null) {
    if (typeof run.verified !== 'object' || !run.verified.reproducedBy || !run.verified.file) {
      fail(f, 'verified must be an object naming reproducedBy and the file that reproduced it')
    }
  }

  const tps = [...new Set(ok.map((r) => r.tp))].sort((a, b) => a - b)
  const cs = [...new Set(ok.map((r) => r.concurrency))].sort((a, b) => a - b)
  console.log(`  ${f}`)
  console.log(`    ${run.model} at ${run.precision} · ${env.gpuCount}x ${env.gpuName} · ${env.interconnect ?? '?'} · ${run.engine.name} ${run.engine.version}`)
  console.log(`    tp ${tps.join(',')} · concurrency ${cs.join(',')} · ${ok.length}/${rows.length} rows · ${run.verified ? 'VERIFIED by ' + run.verified.reproducedBy : 'unverified (single run)'}`)
}

const args = process.argv.slice(2)
const files = args.length
  ? args.map((a) => join(ROOT, a))
  : (existsSync(DIR) ? readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => join(DIR, f)) : [])

if (!files.length) {
  console.log('No submissions to validate.')
  process.exit(0)
}

console.log(`Validating ${files.length} submission(s):\n`)
for (const f of files) validate(f)

if (warnings.length) {
  console.log('\nWarnings — not fatal, but a reviewer should look:')
  for (const w of warnings) console.log(`  ! ${w}`)
}
if (problems.length) {
  console.log('\nRejected:')
  for (const p of problems) console.log(`  x ${p}`)
  console.log(`\n${problems.length} problem(s). See docs/benchmark-protocol.md for what a submission must record.`)
  process.exit(1)
}
console.log(`\nAll ${files.length} submission(s) valid.`)
