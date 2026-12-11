// Does the page actually render?
//
// Nothing here asked that until the site went blank in production.
//
// Decide.jsx has carried this warning for months: "Three separate times, a value
// has been moved from module scope into Decide()'s state while a sibling kept
// referencing the old name. Vite builds it clean and the page renders BLANK with a
// ReferenceError at runtime. If you change what Decide() owns, grep this whole file
// for the name and pass it as a prop — and load the page before pushing, because
// the build will not tell you."
//
// It happened a fourth time. A pull request removed `const byRequests` and left one
// JSX reference to it. The build passed. 119 tests passed. CodeQL passed. The
// container job passed, because the container serves files and never opens one. The
// bundle shipped and `<div id="root">` stayed empty.
//
// It stayed hidden for four days only because the deployment was disconnected; the
// first successful deploy after reconnecting is what exposed it.
//
// So: build the real bundle, serve it, open it in headless Chrome, and fail if the
// root is empty or the console reports an uncaught error. This is the only check
// here that executes the frontend rather than inspecting it.

import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// Chrome is already a build dependency here — it renders the paper PDF, the OG card
// and the icons. Where it is genuinely absent (a bare CI image), skip loudly rather
// than fail, because a missing browser is not a broken page.
const CHROME = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  // GitHub's ubuntu runners ship google-chrome-stable; the bare name is a
  // symlink that is not always present.
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/opt/google/chrome/chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium'
].filter(Boolean).find((c) => (c.startsWith('/') ? existsSync(c) : false))

const hasDist = existsSync(join(ROOT, 'dist', 'index.html'))
const skip = !CHROME ? 'no Chrome available'
  : !hasDist ? 'dist not built — run npm run build first'
  : false

let proc
let BASE

before(async () => {
  if (skip) return
  proc = spawn(process.execPath, [join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let log = ''
  const collect = (d) => { log = (log + d.toString()).slice(-4000) }
  proc.stdout.on('data', collect)
  proc.stderr.on('data', collect)

  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const m = log.match(/listening on :(\d+)/)
    if (m) {
      BASE = `http://127.0.0.1:${m[1]}`
      try {
        const r = await fetch(`${BASE}/api/health`)
        await r.text()
        if (r.ok) return
      } catch { /* not answering yet */ }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`server never started:\n${log}`)
})

after(() => { if (proc && !proc.killed) proc.kill('SIGKILL') })

// --dump-dom waits for the virtual time budget, so the app has mounted by the time
// the DOM is printed. Console output goes to stderr with --enable-logging.
function render(url) {
  const args = [
    '--headless', '--disable-gpu', '--no-sandbox',
    '--enable-logging=stderr', '--log-level=0',
    '--virtual-time-budget=9000', '--dump-dom', url
  ]
  let dom = ''
  let stderr = ''
  try {
    dom = execFileSync(CHROME, args, { encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    dom = err.stdout?.toString() || ''
    stderr = err.stderr?.toString() || ''
  }
  return { dom, stderr }
}

describe('the built page actually renders', { skip }, () => {
  test('#root is not empty, and the console reports no uncaught error', () => {
    const { dom, stderr } = render(`${BASE}/`)

    // The exact shape of the production failure: `<div id="root"></div>` and
    // nothing else. Measured by total DOM size rather than by matching the closing
    // tag — React nests deeply and a regex for the end of #root is a regex that
    // will one day quietly match nothing and assert on an empty string, which is
    // how this check would come to pass while the page was blank.
    //
    // Broken production build: 4,205 bytes. Working build: ~53,700. The threshold
    // sits well clear of the shell-only case and well under a real render.
    assert.ok(dom.includes('id="root"'), 'the page did not serve the app shell at all')
    assert.ok(
      dom.length > 20000,
      `The DOM is ${dom.length} bytes — the shell served but the app did not mount. ` +
      `A blank page looks exactly like this.\n` +
      `Console:\n${stderr.split('\n').filter((l) => /CONSOLE/.test(l)).slice(0, 5).join('\n')}`
    )
    assert.doesNotMatch(dom, /<div id="root"><\/div>/, '#root is empty: the app did not mount')

    const uncaught = stderr.split('\n').filter((l) => /Uncaught|ReferenceError|TypeError/.test(l))
    assert.deepEqual(
      uncaught, [],
      `The page logged an uncaught error. This is the "builds clean, renders blank" ` +
      `failure Decide.jsx warns about:\n${uncaught.join('\n')}`
    )
  })

  test('the verdict and the workload inputs are present', () => {
    // Not just "something rendered" — the parts a visitor came for. A partial mount
    // that drops the calculator would pass the emptiness check above.
    const { dom } = render(`${BASE}/`)
    const text = dom.replace(/<[^>]+>/g, ' ')
    for (const needle of ['plimsoll', 'Estimate']) {
      assert.ok(text.includes(needle), `expected "${needle}" in the rendered page`)
    }
  })
})
