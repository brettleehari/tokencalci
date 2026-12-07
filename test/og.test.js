import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { calculateEstimate } from '../client/src/estimate.js'
import { decodeEstimateSearch } from '../client/src/urlState.js'
import { pricedGpus, pricedModels, servingPrecisionFor } from '../client/src/hwdata.js'
import { WORKLOAD_SHAPES } from '../client/src/hwcalc.js'
import { money } from '../client/src/calc.js'
import {
  buildEstimateCard, createOgService, renderEstimateCard, renderEstimateCardSvg,
  renderOgHtml, requestOrigin
} from '../server/og.js'
import { servingPrecisionMap } from '../server/openrouter.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'))
const feed = readJson('server/paper-prices.json')
const gpuFeed = readJson('server/paper-gpu-prices.json')
const orSnap = readJson('server/openrouter-snapshot.json')
const template = readFileSync(join(root, 'client/index.html'), 'utf8')

describe('estimate OG cards', () => {
  test('uses the URL-restored page estimate, verdict, and dated prices', () => {
    const search = '?model=qwen-72b&mode=peak&peak=250000&duty=65&shape=coding&prec=fp16&cache=25&batch=20'
    const card = buildEstimateCard(search, { feed, gpuFeed, orSnap })
    const state = decodeEstimateSearch(search)
    const model = pricedModels(feed).find((entry) => entry.id === state.modelId)
    const gpu = pricedGpus(gpuFeed).find((entry) => entry.id === 'h100')
    const shape = WORKLOAD_SHAPES.find((entry) => entry.id === state.shapeId)
    const native = servingPrecisionFor(model, servingPrecisionMap(orSnap)[model.id])
    const calculation = calculateEstimate({
      model, gpu, shape, precision: state.precisionOverride || native.id, ...state
    })

    assert.equal(card.model, model.label)
    assert.equal(card.selfHostMonthly, calculation.e.selfHostMonthly)
    assert.equal(card.apiMonthly, calculation.e.apiMonthly)
    assert.equal(card.verdict, calculation.economicWinner === 'self'
      ? `Self-host it — ${calculation.mode} the GPUs`
      : 'Use a neocloud API')
    assert.equal(card.asOf, feed.asOf)
    assert.ok(card.description.includes(`Model prices as of ${feed.asOf}`))
    const svg = renderEstimateCardSvg(card)
    assert.ok(svg.includes(card.verdict))
    assert.ok(svg.includes(`${money(card.selfHostMonthly)}/mo`))
    assert.ok(svg.includes(`${money(card.apiMonthly)}/mo`))
    assert.ok(svg.includes(`Model prices as of ${card.asOf}`))
  })

  test('labels sovereignty as a requirement rather than an economic winner', () => {
    const card = buildEstimateCard('?model=llama-70b&sov=1', { feed, gpuFeed, orSnap })
    assert.equal(card.verdict, 'Self-host — it’s required')
  })

  test('renders a 1200 by 630 PNG with a bundled font', () => {
    const card = buildEstimateCard('?model=qwen-72b', { feed, gpuFeed, orSnap })
    const png = renderEstimateCard(card)
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(png.readUInt32BE(16), 1200)
    assert.equal(png.readUInt32BE(20), 630)
  })

  test('escapes card text and rewrites absolute OG and Twitter metadata', () => {
    const card = buildEstimateCard('?model=qwen-72b&req=500000', { feed, gpuFeed, orSnap })
    const svg = renderEstimateCardSvg({ ...card, model: '<SCRIPT>&' })
    assert.match(svg, /&lt;SCRIPT&gt;&amp;/)
    assert.doesNotMatch(svg, /<script>/i)

    const html = renderOgHtml(template, card, 'https://preview.example')
    assert.match(html, /property="og:url" content="https:\/\/preview\.example\/\?model=qwen-72b&amp;req=500000"/)
    assert.match(html, /property="og:image" content="https:\/\/preview\.example\/og\.png\?model=qwen-72b&amp;req=500000"/)
    assert.match(html, /name="twitter:image" content="https:\/\/preview\.example\/og\.png\?model=qwen-72b&amp;req=500000"/)
  })

  test('uses the forwarded public origin or the configured override', (t) => {
    const previous = process.env.PUBLIC_URL
    t.after(() => {
      if (previous === undefined) delete process.env.PUBLIC_URL
      else process.env.PUBLIC_URL = previous
    })
    delete process.env.PUBLIC_URL

    const req = {
      protocol: 'http',
      get: (name) => ({
        'x-forwarded-proto': 'https, http',
        host: 'preview.example'
      })[name]
    }
    assert.equal(requestOrigin(req), 'https://preview.example')
    process.env.PUBLIC_URL = 'https://canonical.example/'
    assert.equal(requestOrigin(req), 'https://canonical.example')
    process.env.PUBLIC_URL = 'https://canonical.example/path'
    assert.throws(() => requestOrigin(req), /PUBLIC_URL must be an HTTP\(S\) origin/)
  })

  test('a slow first render times out for static fallback and remains cached when complete', async () => {
    let startBuild
    let finishBuild
    let builds = 0
    const started = new Promise((resolve) => { startBuild = resolve })
    const work = new Promise((resolve) => { finishBuild = resolve })
    const expected = { card: { title: 'cached' }, png: Buffer.from('png') }
    const service = createOgService({
      timeoutMs: 5,
      ttlMs: 60000,
      build: async () => {
        builds++
        startBuild()
        return work
      }
    })

    assert.equal(await service.get('?model=qwen-72b&req=500000'), null)
    await started
    finishBuild(expected)
    const cached = await service.get('?req=500000&model=qwen-72b')
    assert.equal(cached.png, expected.png)
    assert.equal(builds, 1)
  })
})
