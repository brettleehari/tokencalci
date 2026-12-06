import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Install the guards before the script loads so a regression can never rent
// a machine, launch a benchmark, fetch a feed, or write a result in this test.
const guard = 'data:text/javascript,' + encodeURIComponent(`
  import child from 'node:child_process'
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'

  const block = (operation) => () => {
    console.error('Help attempted ' + operation)
    process.exit(1)
  }
  globalThis.fetch = block('fetch')
  for (const method of ['execFileSync', 'execSync', 'spawn']) child[method] = block(method)
  for (const method of ['appendFileSync', 'mkdirSync', 'mkdtempSync', 'rmSync', 'unlinkSync', 'writeFileSync']) {
    fs[method] = block(method)
  }
  syncBuiltinESMExports()
`)

function checkHelp(script, args = []) {
  const entry = fileURLToPath(new URL(`../scripts/${script}`, import.meta.url))
  const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}
  const result = spawnSync(process.execPath, ['--import', guard, entry, ...args, '--help'], {
    encoding: 'utf8', env, timeout: 10000
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.ok(result.stdout.startsWith(`Usage: node scripts/${script} `), result.stdout)
  return result.stdout
}

for (const [script, flag] of [
  ['bench-cloud.mjs', '--max-price'],
  ['benchmark-tp.mjs', '--dry-run'],
  ['observe.mjs', '--source'],
  ['paper-drift.mjs', '--threshold']
]) {
  test(`${script} prints help without running the job`, () => {
    assert.ok(checkHelp(script).includes(flag))
  })
}

test('cloud benchmark help takes precedence over rental authorization', () => {
  const help = checkHelp('bench-cloud.mjs', ['--yes'])
  for (const flag of ['--max-price', '--max-minutes', '--yes']) assert.ok(help.includes(flag))
})
