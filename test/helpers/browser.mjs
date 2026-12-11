// A minimal Chrome DevTools Protocol driver: launch, navigate, click, read, and —
// the whole point — collect every uncaught exception the page throws.
//
// No Puppeteer. Node has a global WebSocket and Chrome speaks CDP over it, so the
// driver is about a hundred lines and adds nothing to package.json. Chrome is
// already here anyway: it renders the paper PDF, the OG card and the icons.
//
// WHY THIS EXISTS. `--dump-dom` can load a page but cannot click one, and the app's
// tabs are React state rather than URL state. A bug behind the Paper tab, or in the
// Copy as Markdown button, is invisible to anything that only fetches the page —
// and "builds clean, renders blank" has now happened four times in this file's
// history.

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const CHROME = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  // GitHub's ubuntu runners ship google-chrome-stable; the bare name is a symlink
  // that is not always present.
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/opt/google/chrome/chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium'
].filter(Boolean).find((c) => (c.startsWith('/') ? existsSync(c) : false))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function launch() {
  // Node 20 has no global WebSocket — it landed unflagged in Node 22 — and CDP is
  // only reachable over one. Without this the driver hangs rather than failing,
  // which is the worst of both. The browser suite therefore runs in its own CI job
  // on a current Node, not across the version matrix: it tests the BROWSER, and
  // running it three times proves nothing extra about Node.
  if (typeof WebSocket !== 'function') {
    throw new Error(
      `This Node (${process.version}) has no global WebSocket, so Chrome DevTools ` +
      'Protocol is unreachable. Run the browser suite on Node 22 or newer: npm run test:browser'
    )
  }

  // A throwaway profile, or Chrome reuses a running instance and the debugging
  // port never opens.
  const profile = mkdtempSync(join(tmpdir(), 'plimsoll-cdp-'))
  const proc = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--disable-dev-shm-usage', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let out = ''
  proc.stdout.on('data', (d) => { out += d })
  proc.stderr.on('data', (d) => { out += d })

  let wsUrl = null
  const deadline = Date.now() + 30000
  while (Date.now() < deadline && !wsUrl) {
    const m = out.match(/ws:\/\/[^\s]+/)
    if (m) wsUrl = m[0]
    else await sleep(100)
  }
  if (!wsUrl) {
    proc.kill('SIGKILL')
    throw new Error(`Chrome never printed a debugging URL:\n${out.slice(-1500)}`)
  }

  // The URL Chrome prints is the BROWSER endpoint, which has no Runtime or Page
  // domain — evaluate() against it silently returns undefined, which looks like a
  // passing test. The page target has to be fetched from /json/list.
  const port = new URL(wsUrl).port
  let pageWs = null
  const tDeadline = Date.now() + 15000
  while (Date.now() < tDeadline && !pageWs) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) pageWs = page.webSocketDebuggerUrl
    } catch { /* not listening yet */ }
    if (!pageWs) await sleep(150)
  }
  if (!pageWs) {
    proc.kill('SIGKILL')
    throw new Error('Chrome exposed no page target to attach to')
  }

  const ws = new WebSocket(pageWs)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = () => rej(new Error('could not connect to Chrome'))
  })

  let id = 0
  const pending = new Map()
  const errors = []

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id)
      pending.delete(msg.id)
      resolve(msg.result)
      return
    }
    // The payload this whole file exists to capture.
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails
      errors.push(d?.exception?.description || d?.text || 'unknown exception')
    }
    if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
      errors.push(msg.params.entry.text)
    }
  }

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id
    pending.set(mid, { resolve, reject })
    ws.send(JSON.stringify({ id: mid, method, params }))
    setTimeout(() => {
      if (pending.has(mid)) { pending.delete(mid); reject(new Error(`${method} timed out`)) }
    }, 30000)
  })

  await send('Runtime.enable')
  await send('Log.enable')
  await send('Page.enable')

  const api = {
    errors,
    async goto(url, settleMs = 2500) {
      await send('Page.navigate', { url })
      await sleep(settleMs)
    },
    // Returns whatever the expression evaluates to, as a plain value.
    async evaluate(expression) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (r?.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || 'evaluate threw')
      }
      return r?.result?.value
    },
    // Clicks the first element whose visible text matches, and says whether it
    // found one — a click that silently hits nothing is how this kind of test
    // passes while testing nothing.
    async clickText(text, settleMs = 1200) {
      const hit = await api.evaluate(`
        (() => {
          const els = [...document.querySelectorAll('button, a, [role=button]')]
          const el = els.find(e => (e.textContent || '').trim().includes(${JSON.stringify(text)}))
          if (!el) return false
          el.click()
          return true
        })()`)
      await sleep(settleMs)
      return hit
    },
    async close() {
      try { ws.close() } catch { /* already gone */ }
      proc.kill('SIGKILL')
      // Chrome writes to the profile as it dies, so an immediate rmSync races it
      // and throws ENOTEMPTY. A temp directory left behind is not worth failing a
      // test over either way.
      await sleep(300)
      try { rmSync(profile, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
  return api
}
