// Validate the observation log.
//
// An unparseable observation file is worse than no file, because the next run reads
// it back to decide what moved: one corrupt line and a value silently looks "new"
// forever, or worse, looks unchanged when it moved. This is the gate.
//
// Run by the daily workflow before it commits, and by CI on every push, so a bad
// append cannot reach the branch.
//
//   npm run observe:check

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OBS = join(ROOT, 'data', 'observations')

if (!existsSync(OBS)) {
  console.log('no data/observations yet — nothing to check')
  process.exit(0)
}

const problems = []
let obs = 0
let digests = 0
const sources = []

for (const entry of readdirSync(OBS, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue

  const src = entry.name
  const dir = join(OBS, src)
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  if (!files.length) problems.push(`${src}/ has no .jsonl files`)

  for (const f of files) {
    if (!/^\d{4}-\d{2}\.jsonl$/.test(f)) {
      problems.push(`${src}/${f} is not named YYYY-MM.jsonl`)
    }
    const lines = readFileSync(join(dir, f), 'utf8').split('\n')
    let fileDigests = 0
    let lastDate = ''

    lines.forEach((line, i) => {
      if (!line.trim()) {
        // A blank line is only legal as the trailing newline.
        if (i !== lines.length - 1) problems.push(`${src}/${f}:${i + 1} is blank`)
        return
      }
      const where = `${src}/${f}:${i + 1}`
      let o
      try { o = JSON.parse(line) } catch { problems.push(`${where} is not valid JSON`); return }

      if (!o.k) problems.push(`${where} has no kind`)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(o.t || '')) problems.push(`${where} has no valid date`)

      // Append-only means chronological. An out-of-order date means something
      // rewrote history, which breaks every trend read off this file.
      if (o.t && lastDate && o.t < lastDate) problems.push(`${where} dated ${o.t} follows ${lastDate} — the log is not append-only`)
      if (o.t) lastDate = o.t

      // The month file must hold only that month, or "last month's value" lookups
      // land in the wrong file.
      if (o.t && !o.t.startsWith(f.slice(0, 7))) problems.push(`${where} dated ${o.t} is in ${f}`)

      if (o.k === 'obs') {
        obs++
        if (!o.id) problems.push(`${where} is an observation with no id`)
        if (o.v == null) problems.push(`${where} is an observation with no value`)
        // Every row says whether it is a first sighting or a movement from a known
        // previous value. Neither means the change detection wrote something it
        // could not explain.
        if (!o.first && o.was === undefined) problems.push(`${where} is neither a first sighting nor a movement`)
      } else if (o.k === 'digest') {
        digests++
        fileDigests++
        if (typeof o.checked !== 'number' && !o.error) problems.push(`${where} is a digest with no count and no error`)
      } else {
        problems.push(`${where} has unknown kind "${o.k}"`)
      }
    })

    if (!fileDigests) problems.push(`${src}/${f} has no digest line — a quiet month is indistinguishable from a broken job`)
  }
  sources.push(src)
}

if (!digests) problems.push('no digest lines anywhere — the log cannot prove the pipeline ran')

if (problems.length) {
  console.error(`observation log is invalid — ${problems.length} problem(s):\n`)
  for (const p of problems.slice(0, 40)) console.error(`  ${p}`)
  if (problems.length > 40) console.error(`  ...and ${problems.length - 40} more`)
  process.exit(1)
}

console.log(`observation log ok: ${obs} observations, ${digests} digests, ${sources.length} source(s) (${sources.join(', ')})`)
