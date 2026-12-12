import express from 'express'
import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { isIP } from 'node:net'
import { dirname, join, resolve, sep } from 'node:path'
import { getPrices, loadSnapshot } from './prices.js'
import { pricedModels } from '../client/src/hwdata.js'
import { historyPayload } from './history.js'
import { getGpuPrices } from './gpuprices.js'
import { getSnapshot } from './openrouter.js'
import { computeDecision, computeCompare, catalog, frontier, sources, openrouter, gpus, providers, precisions, API_INDEX } from './api.js'
import { analytics, snapshot, startAnalyticsLog } from './analytics.js'
import { statsPage } from './stats-page.js'
import { priceFeed } from './feed.js'
import { subscribe, subscribeConfigured } from './subscribe.js'
import {
  OG_CACHE_TTL_SECONDS, OG_STALE_SECONDS, buildEstimateCard, createOgService,
  queryStringFromUrl, renderEstimateCard, renderOgHtml, requestOrigin
} from './og.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const app = express()
const PORT = process.env.PORT || 3001
const benchmarkDir = resolve(__dirname, '..', 'data', 'benchmarks')

// A deployment that exists only to forward traffic off an old hostname.
//
// Renaming a Render service frees the old subdomain and nothing answers there any
// more, so every link already shared — and link previews, and the DOI'd paper's own
// URLs — would break silently. Instead: two Render services run this same repo, and
// the legacy one sets REDIRECT_TO. Only that service redirects; the real one sets
// nothing and is unaffected, so there is no hostname hardcoded anywhere and the next
// rename costs one environment variable.
//
// 301, not 302, because the move is permanent and crawlers should update.
//
// THE QUERY STRING IS THE WHOLE POINT. A shared estimate is a query string (#43) —
// drop it and a forwarded link lands on the default workload rather than the one
// somebody meant to send, which is worse than a dead link because it looks like it
// worked. req.originalUrl carries path and query together; req.path does not.
//
// /api/health is exempt. Render health-checks it, and a legacy service that 301s its
// own health check can be marked unhealthy and taken down — which would remove the
// very redirect this exists to serve.
const REDIRECT_TO = (process.env.REDIRECT_TO || '').trim().replace(/^https?:\/\//, '').replace(/\/$/, '')
if (REDIRECT_TO) {
  app.use((req, res, next) => {
    if (req.path === '/api/health') return next()
    if (req.hostname === REDIRECT_TO) return next()   // never redirect to ourselves
    res.set('Cache-Control', 'public, max-age=3600')
    return res.redirect(301, `https://${REDIRECT_TO}${req.originalUrl}`)
  })
  console.log(`[redirect] forwarding all traffic to https://${REDIRECT_TO} (301)`)
}

// Public read-only API — allow any origin so other agents/services can call it.
// Count every surface, including the markdown and API ones no script tag can see.
app.use(analytics)
app.use(express.json({ limit: '4kb' }))

// The read API is deliberately unauthenticated with open CORS: it serves public
// figures from committed snapshots, and an agent or another site being able to ask
// it a question without an account is the point.
//
// What it did NOT have was any ceiling. The write path (subscribe) has been rate
// limited since it existed; these endpoints had nothing, and /api/decide computes
// rather than just reading a file. On a free tier that shares CPU with the site
// itself, one scraper in a loop degrades the thing for everyone.
//
// Generous on purpose. A person clicking around sends a handful of requests per
// minute; a crawler indexing every model sends a few hundred. This stops neither.
// It stops an unattended loop, which is the only case that has ever caused harm
// here. Same in-memory approach as subscribe.js, and the same caveat: it is
// per-instance and resets when Render puts the dyno to sleep, which is often.
const API_WINDOW_MS = 60 * 1000
const API_MAX_PER_WINDOW = 240
const apiHits = new Map()

function apiRateLimited(ip) {
  const now = Date.now()
  const hits = (apiHits.get(ip) || []).filter((t) => now - t < API_WINDOW_MS)
  hits.push(now)
  apiHits.set(ip, hits)
  if (apiHits.size > 5000) apiHits.clear()
  return hits.length > API_MAX_PER_WINDOW
}

app.use('/api', (req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS')
  if (req.method === 'OPTIONS') return res.sendStatus(204)

  // Behind Render's proxy, req.ip is the proxy without trust proxy set, so prefer
  // the forwarded header and fall back rather than limiting every caller as one.
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown'
  if (apiRateLimited(ip)) {
    res.set('Retry-After', '60')
    return res.status(429).json({
      error: 'Too many requests. This is a free-tier research tool; the limit is ' +
        `${API_MAX_PER_WINDOW} requests a minute.`,
      hint: 'Everything here is also a committed file — clone the repo and read it directly: https://github.com/openplimsoll/plimsoll'
    })
  }
  next()
})

const withFeed = (handler) => async (req, res) => {
  try {
    const feed = await getPrices()
    res.set('Cache-Control', 'public, max-age=300')
    res.json(handler(req.query, feed))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// Endpoints whose economics depend on GPU rental prices need both feeds.
//
// A rejected input answers with the status that says so. These handlers used to
// return their (good, enumerating) error bodies under HTTP 200, so any client
// gated on `res.ok` read the error as a success and then read `undefined` off
// `.verdict`. The router already 404s an unknown path correctly; only the
// handlers were lying.
const withFeeds = (handler) => async (req, res) => {
  try {
    const [feed, gpuFeed, orSnap] = await Promise.all([getPrices(), getGpuPrices(), getSnapshot()])
    const out = handler(req.query, feed, gpuFeed, orSnap || null)
    if (out && out.error) {
      const { status = 400, ...body } = out
      return res.status(status).json(body)
    }
    res.set('Cache-Control', 'public, max-age=300')
    res.json(out)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

app.get('/api', (_req, res) => res.json(API_INDEX))
app.get('/api/health', (_req, res) => res.json({ ok: true }))
// Published openly on purpose. A project arguing that every number should carry its
// provenance should not measure its own readers behind a login.
app.get('/api/stats', (_req, res) => res.json(snapshot()))
// Human-readable view of the same counters.
app.get('/stats', statsPage)
app.get('/api/decide', withFeeds((q, feed, gpuFeed, orSnap) => computeDecision(q, feed, gpuFeed, orSnap)))
app.get('/api/compare', withFeeds((q, feed, gpuFeed, orSnap) => computeCompare(q, feed, gpuFeed, orSnap)))
app.get('/api/models', withFeed((_q, feed) => catalog(feed)))
app.get('/api/frontier', withFeed((_q, feed) => frontier(feed)))
app.get('/api/history', async (_req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=3600')
    res.json(await historyPayload())
  } catch (err) { res.status(500).json({ error: err.message }) }
})
app.get('/api/sources', (_req, res) => res.json(sources()))
const benchmarkRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false
})
app.get('/api/benchmarks', benchmarkRateLimit, async (_req, res) => {
  try {
    const files = (await readdir(benchmarkDir))
      .filter((file) => file.endsWith('.json'))
      .sort()

    const runs = await Promise.all(files.map(async (filename) => {
      const raw = await readFile(join(benchmarkDir, filename), 'utf8')
      return {
        filename,
        url: `/api/benchmarks/${filename}`,
        ...JSON.parse(raw)
      }
    }))

    res.set('Cache-Control', 'public, max-age=300')
    res.json({ runs })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.get('/api/benchmarks/:filename', benchmarkRateLimit, async (req, res) => {
  const { filename } = req.params

  if (!/^[a-zA-Z0-9._-]+\.json$/.test(filename)) {
    return res.status(400).json({ error: 'Invalid benchmark filename' })
  }

  const filePath = resolve(benchmarkDir, filename)

  if (!filePath.startsWith(`${benchmarkDir}${sep}`)) {
    return res.status(400).json({ error: 'Invalid benchmark path' })
  }

  try {
    const content = await readFile(filePath, 'utf8')
    res.set('Cache-Control', 'public, max-age=3600')
    res.type('json').send(content)
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'Benchmark not found' })
    }
    res.status(500).json({ error: err.message })
  }
})
app.get('/api/openrouter', async (_req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=3600')
    res.json(openrouter(await getSnapshot() || null))
  } catch (err) { res.status(500).json({ error: err.message }) }
})
app.get('/api/providers', (_req, res) => res.json(providers()))
app.get('/api/gpus', async (_req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300')
    res.json(await gpus())
  } catch (err) { res.status(500).json({ error: err.message }) }
})
app.get('/api/precisions', (_req, res) => res.json(precisions()))

app.get('/api/prices', async (_req, res) => {
  try {
    const { asOf, source, prices, live } = await getPrices()
    res.set('Cache-Control', 'public, max-age=300')
    res.json({ asOf, source, live, count: Object.keys(prices).length, prices })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Price movements as a JSON Feed. No account, no tracking — the dataset is the
// reason to follow this project, and it should be followable without one.
app.get('/feed.json', async (_req, res) => {
  try {
    res.type('application/feed+json; charset=utf-8')
    res.set('Cache-Control', 'public, max-age=3600')
    res.json(await priceFeed())
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Optional signup. Forwarded to a hosted list, never stored here — this filesystem is
// ephemeral, and an address written to it would be lost on the next deploy.
app.post('/api/subscribe', subscribe)
app.get('/api/subscribe', (_req, res) => res.json({
  configured: subscribeConfigured(),
  method: 'POST',
  body: { email: 'you@example.com' },
  note: 'Optional. Nothing on this site is gated behind it — the calculator, the data and the paper are open to everyone.'
}))

// Serve SKILL.md for agent discovery.
app.get('/SKILL.md', (_req, res) => res.sendFile(join(__dirname, '..', 'SKILL.md')))

// The paper, served from the same file the repository holds — one source of
// truth for a document whose entire argument is "check my numbers".
app.get('/paper.md', (_req, res) => {
  res.type('text/markdown; charset=utf-8')
  res.sendFile(join(__dirname, '..', 'docs', 'from-free-weights-to-reliable-tokens.md'))
})

// The typeset paper, from the PDF the repository holds. A stable link on this
// domain is what gets pasted into a message or a citation; a raw.githubusercontent
// URL is neither readable nor obviously permanent. Inline rather than attachment so
// it opens in the browser.
app.get('/paper.pdf', (_req, res) => {
  res.type('application/pdf')
  res.setHeader('Content-Disposition', 'inline; filename="from-free-weights-to-reliable-tokens.pdf"')
  res.sendFile(join(__dirname, '..', 'docs', 'from-free-weights-to-reliable-tokens.pdf'))
})

// The two-page version, for the person approving the budget rather than building it.
// Sent to subscribers, and served openly: a document that gets forwarded internally
// is worth more than one held back to collect an address.
app.get('/whitepaper.pdf', (_req, res) => {
  res.type('application/pdf')
  res.setHeader('Content-Disposition', 'inline; filename="plimsoll-whitepaper.pdf"')
  res.sendFile(join(__dirname, '..', 'docs', 'whitepaper.pdf'))
})

// The canvas is the paper's decomposition in a form usable without the paper.
// Served as a document so it can be linked, printed and copied.
app.get('/canvas.md', (_req, res) => {
  res.type('text/markdown; charset=utf-8')
  res.sendFile(join(__dirname, '..', 'docs', 'serving-chain-canvas.md'))
})

// Unknown /api paths must 404 as JSON. Without this they fall through to the SPA
// catch-all below and return index.html with a 200 — so a typo'd endpoint looks
// like success to anything consuming this as an API, which is most of the point.
// Mounted rather than matched on '/api/*': Express 5 moved to path-to-regexp v8,
// where a bare '*' is no longer a valid path and throws at startup. A mounted
// middleware placed after every real route does the same job and is valid in both
// versions.
app.use('/api', (req, res) => {
  res.status(404).json({
    error: `unknown endpoint '${req.originalUrl.split('?')[0]}'`,
    hint: 'GET /api lists every available endpoint.',
    endpoints: Object.keys(API_INDEX.endpoints)
  })
})

// Serve the built frontend in production.
//
// DIST_DIR exists so the no-build case below can be tested without touching the
// real dist/. The test used to rename the directory aside, which raced any other
// test reading it and failed outright inside the Docker build with EXDEV —
// /app/dist sits on a different layer, and you cannot rename across devices.
// Pointing the server at an empty directory tests the same branch and mutates
// nothing shared.
// `resolve`, not `join`: join('/app', '/tmp/x') is '/app/tmp/x', so an absolute
// DIST_DIR would be silently rewritten into a path that does not exist. The test
// then "passed" for the wrong reason — it got its 503 from a nonsense path rather
// than from the empty directory it meant to point at.
const dist = process.env.DIST_DIR
  ? resolve(process.cwd(), process.env.DIST_DIR)
  : join(__dirname, '..', 'dist')
const ogService = createOgService({
  build: async (search) => {
    const [feed, gpuFeed, orSnap] = await Promise.all([getPrices(), getGpuPrices(), getSnapshot()])
    const card = buildEstimateCard(search, { feed, gpuFeed, orSnap })
    return { card, png: renderEstimateCard(card) }
  }
})

const dynamicOgRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => {
    const forwardedIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    return ipKeyGenerator(forwardedIp && isIP(forwardedIp) ? forwardedIp : req.ip)
  },
  skip: (req) =>
    req.method !== 'GET' ||
    (req.path !== '/' && req.path !== '/og.png') ||
    !queryStringFromUrl(req.originalUrl),
  handler: (_req, res) => {
    res.set('Retry-After', '60')
    return res.status(429).type('text').send('Too many dynamic estimate previews. Try again in 60 seconds.')
  }
})

app.use(dynamicOgRateLimit)

app.get('/badge/:model.svg', async (req, res, next) => {
  try {
    // Always use the committed snapshot, never the live feed.
    const snapshot = await loadSnapshot()
    const model = pricedModels(snapshot).find(
      (item) => item.id === req.params.model
    )

    // Do not silently use manually curated fallback prices.
    if (!model || !model.livePrice || !Number.isFinite(model.apiPer1M)) {
      return res.status(404).type('text').send(
        'No committed snapshot price available for this model'
      )
    }

    const escapeXml = (value) =>
      String(value).replace(/[<>&'"]/g, (char) => ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;',
        "'": '&apos;'
      })[char])

    const price = `$${model.apiPer1M.toFixed(2)}`
    const date = escapeXml(snapshot.asOf)
    const modelId = escapeXml(model.id)
    const estimateUrl = escapeXml(
      `https://plimsoll.onrender.com/?model=${encodeURIComponent(model.id)}`
    )

    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg"
     width="520" height="64" viewBox="0 0 520 64"
     role="img" aria-labelledby="title desc">
  <title id="title">${modelId}: ${price} per 1M tokens</title>
  <desc id="desc">75% input and 25% output pricing, as of ${date}. Click for the full estimate.</desc>
  <a href="${estimateUrl}">
    <rect width="520" height="64" rx="8" fill="#202938"/>
    <text x="16" y="25" fill="#ffffff"
          font-family="Arial,sans-serif" font-size="14"
          font-weight="bold">Plimsoll · ${modelId}</text>
    <text x="16" y="47" fill="#cbd5e1"
          font-family="Arial,sans-serif" font-size="12">${price} / 1M tokens · 75/25 input/output · as of ${date}</text>
  </a>
</svg>`

    res.type('image/svg+xml')
    res.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
    res.set('X-Price-As-Of', snapshot.asOf)
    return res.send(svg)
  } catch (err) {
    return next(err)
  }
})

app.get('/og.png', async (req, res, next) => {
  const search = queryStringFromUrl(req.originalUrl)
  if (!search) return next()

  try {
    const preview = await ogService.get(search)
    if (!preview) {
      console.warn('[og] preview generation timed out; serving the static card')
      // Recheck soon after a slow feed or cold start has warmed the service.
      res.set('Cache-Control', 'public, max-age=60')
      return res.sendFile(join(dist, 'og.png'))
    }
    res.type('png')
    res.set('Cache-Control', `public, max-age=${OG_CACHE_TTL_SECONDS}, stale-while-revalidate=${OG_STALE_SECONDS}`)
    return res.send(preview.png)
  } catch (err) {
    console.warn(`[og] preview generation failed; serving the static card: ${err.message}`)
    res.set('Cache-Control', 'public, max-age=60')
    return res.sendFile(join(dist, 'og.png'))
  }
})

app.get('/', async (req, res, next) => {
  const search = queryStringFromUrl(req.originalUrl)
  if (!search) return next()

  try {
    const preview = await ogService.get(search)
    if (!preview) {
      console.warn('[og] metadata generation timed out; serving the static page')
      // Recheck soon after a slow feed or cold start has warmed the service.
      res.set('Cache-Control', 'public, max-age=60')
      return res.sendFile(join(dist, 'index.html'))
    }
    const template = await readFile(join(dist, 'index.html'), 'utf8')
    const html = renderOgHtml(template, preview.card, requestOrigin(req))
    res.set('Cache-Control', `public, max-age=${OG_CACHE_TTL_SECONDS}, stale-while-revalidate=${OG_STALE_SECONDS}`)
    return res.type('html').send(html)
  } catch (err) {
    console.warn(`[og] metadata generation failed; serving the static page: ${err.message}`)
    res.set('Cache-Control', 'public, max-age=60')
    return res.sendFile(join(dist, 'index.html'))
  }
})

app.use('/schema', express.static(join(__dirname, '..', 'schema'), { fallthrough: false }))

app.use(express.static(dist))

// Final middleware rather than app.get('*'), for the same path-to-regexp reason.
//
// The explicit existsSync check is here because the implicit version was a silent
// outage. A deploy once ran without `npm run build`, so dist/index.html did not
// exist; sendFile failed into Express's default error handler and the site served
// `404 Not Found` with an `<title>Error</title>` body. Every API route answered 200
// throughout, because the API is code and the page is files — so health checks were
// green, no build had failed, nothing was red, and the only way to find out was to
// request / by hand. A missing frontend is now an explicit 503 that names the cause,
// and it is shouted once at startup where someone reading deploy logs will see it.
const hasDist = existsSync(join(dist, 'index.html'))
app.use((req, res) => {
  if (hasDist) return res.sendFile(join(dist, 'index.html'))
  res.status(503).type('text/plain').send(
    'The frontend is not built on this deployment: dist/index.html is missing.\n' +
    'The API is unaffected — try /api.\n' +
    'Cause is almost always a build command that skipped `npm run build`.\n'
  )
})

// `server.address().port`, not PORT, because PORT=0 asks the OS for any free port
// and then the configured value is a lie. Tests rely on this line to find the
// server they just started: hand-partitioned port ranges collide with orphaned
// processes from interrupted runs, and a test that reaches someone else's server
// fails in ways that look like a product bug — a 301 where a 200 was expected, or
// a 30-second wait for a health check that something else already answered.
const server = app.listen(PORT, () => {
  startAnalyticsLog()
  console.log(`plimsoll listening on :${server.address().port}`)
  if (!hasDist) {
    console.error('[FATAL-ISH] dist/index.html is MISSING. The API works; every page ' +
      'request will return 503. Check this service\'s build command — it must run ' +
      '`npm run build`. See render.yaml.')
  }
})
