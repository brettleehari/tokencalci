import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { ESTIMATE_DEFAULTS, decodeEstimateSearch, encodeEstimateSearch, encodeEstimateUrl } from '../client/src/urlState.js'
import { pricedGpus, pricedModels, servingPrecisionFor } from '../client/src/hwdata.js'
import { WORKLOAD_SHAPES, deriveConcurrency, deriveWorkload, modelEconomics } from '../client/src/hwcalc.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'))
const models = pricedModels(readJson('server/paper-prices.json'))
const gpu = pricedGpus(readJson('server/paper-gpu-prices.json')).find((g) => g.id === 'h100')

const BASE = {
  amortMonths: 36, kwhCost: 0.12, pue: 1.3, overheadPct: 15,
  personnelMonthly: 3000, spacePerKwMonth: 150
}

// Compute the Decide view's economic estimate from a URL-restorable state object.
function estimateForState(s) {
  const model = models.find((m) => m.id === s.modelId) || models[0]
  const shape = WORKLOAD_SHAPES.find((w) => w.id === s.shapeId) || WORKLOAD_SHAPES[0]
  const precision = s.precisionOverride || servingPrecisionFor(model).id
  const derived = deriveWorkload({
    dailyRequests: s.dailyRequests,
    avgTokensIn: s.avgIn,
    avgTokensOut: s.avgOut,
    peakiness: s.peakiness
  })
  const byRequests = s.inputMode === 'requests'
  const peakTokPerMin = byRequests ? derived.peakTokPerMin : s.rawPeak
  const dutyPct = byRequests ? derived.dutyPct : s.rawDuty
  const concurrency = deriveConcurrency({
    peakTokPerMin,
    avgTokensIn: s.avgIn,
    avgTokensOut: s.avgOut
  })
  const opts = {
    ...BASE,
    peakTokPerMin,
    dutyPct,
    outputShare: derived.outputShare,
    cacheHitPct: s.cacheHitPct,
    batchPct: s.batchPct,
    ctxTokens: shape.ctxTokens,
    concurrency,
    prefixReuse: shape.prefixReuse,
    haFactor: s.sovereign ? 2 : 1
  }
  const rent = modelEconomics(model, gpu, precision, { ...opts, mode: 'rent' })
  const own = modelEconomics(model, gpu, precision, { ...opts, mode: 'own' })
  return own.selfHostMonthly < rent.selfHostMonthly ? own : rent
}

describe('shareable estimate URL state', () => {
  test('default state encodes to an empty query string and empty search restores defaults', () => {
    assert.equal(encodeEstimateSearch(ESTIMATE_DEFAULTS), '')
    assert.deepEqual(decodeEstimateSearch(''), ESTIMATE_DEFAULTS)
    assert.equal(encodeEstimateUrl(ESTIMATE_DEFAULTS).href, 'https://tokencalci.onrender.com/')
  })

  test('hand-written query string restores model and workload inputs', () => {
    const decoded = decodeEstimateSearch('?model=qwen-72b&req=500000&in=4000&out=800')
    assert.equal(decoded.modelId, 'qwen-72b')
    assert.equal(decoded.dailyRequests, 500000)
    assert.equal(decoded.avgIn, 4000)
    assert.equal(decoded.avgOut, 800)
  })

  test('round-trip in requests mode produces readable params and preserves the estimate', () => {
    const custom = {
      ...ESTIMATE_DEFAULTS,
      modelId: 'deepseek-v3',
      shapeId: 'agentic',
      dailyRequests: 750000,
      avgIn: 12000,
      avgOut: 600,
      peakiness: 4,
      rawPeak: 250000,
      rawDuty: 65,
      cacheHitPct: 45,
      batchPct: 20,
      precisionOverride: 'int4'
    }

    const qs = encodeEstimateSearch(custom)
    assert.ok(qs.startsWith('?'))
    assert.ok(qs.includes('model=deepseek-v3'))
    assert.ok(qs.includes('req=750000'))
    assert.ok(qs.includes('in=12000'))
    assert.ok(qs.includes('out=600'))

    const restored = decodeEstimateSearch(qs)
    assert.deepEqual(restored, custom)

    const before = estimateForState(custom)
    const after = estimateForState(restored)
    assert.equal(after.numGpus, before.numGpus)
    assert.equal(after.selfHostMonthly, before.selfHostMonthly)
    assert.equal(after.apiMonthly, before.apiMonthly)
    assert.equal(after.selfHostPer1M, before.selfHostPer1M)
    assert.equal(after.apiPer1M, before.apiPer1M)
    assert.equal(after.breakEvenDuty, before.breakEvenDuty)
    assert.equal(after.winsSelfHost, before.winsSelfHost)
  })

  test('shareable export URL round-trips the full peak-mode state and estimate', () => {
    const custom = {
      ...ESTIMATE_DEFAULTS,
      modelId: 'qwen-72b',
      shapeId: 'coding',
      inputMode: 'peak',
      dailyRequests: 750000,
      rawPeak: 250000,
      rawDuty: 65,
      avgIn: 8000,
      avgOut: 1500,
      peakiness: 4,
      cacheHitPct: 45,
      batchPct: 20,
      sovereign: true,
      precisionOverride: 'fp16'
    }

    const exportedUrl = encodeEstimateUrl(custom).href
    const url = new URL(exportedUrl)
    assert.equal(url.origin, 'https://tokencalci.onrender.com')
    assert.equal(url.pathname, '/')

    const restored = decodeEstimateSearch(url.search)
    assert.deepEqual(restored, custom)
    assert.deepEqual(estimateForState(restored), estimateForState(custom))
  })

  test('invalid or out-of-range query parameters fall back safely', () => {
    const decoded = decodeEstimateSearch(
      '?model=unknown-model&shape=bogus&mode=invalid&req=-10&in=abc&duty=500&cache=200&peakiness=99&prec=fp4'
    )
    assert.equal(decoded.modelId, ESTIMATE_DEFAULTS.modelId)
    assert.equal(decoded.shapeId, ESTIMATE_DEFAULTS.shapeId)
    assert.equal(decoded.inputMode, ESTIMATE_DEFAULTS.inputMode)
    assert.equal(decoded.dailyRequests, 0)
    assert.equal(decoded.avgIn, ESTIMATE_DEFAULTS.avgIn)
    assert.equal(decoded.rawDuty, 100)
    assert.equal(decoded.cacheHitPct, 95)
    assert.equal(decoded.peakiness, ESTIMATE_DEFAULTS.peakiness)
    assert.equal(decoded.precisionOverride, null)
  })
})
