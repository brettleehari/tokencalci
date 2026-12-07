import { deriveConcurrency, deriveWorkload, modelEconomics } from './hwcalc.js'

const BASE = {
  amortMonths: 36, kwhCost: 0.12, pue: 1.3, overheadPct: 15,
  personnelMonthly: 3000, spacePerKwMonth: 150
}

// Keep every surface that publishes an estimate on the same workload and
// economics inputs, including the server-rendered social card.
export function calculateEstimate({
  model, gpu, precision, shape, inputMode, dailyRequests, avgIn, avgOut,
  peakiness, rawPeak, rawDuty, cacheHitPct, batchPct, sovereign
}) {
  const derived = deriveWorkload({
    dailyRequests, avgTokensIn: avgIn, avgTokensOut: avgOut, peakiness
  })
  const byRequests = inputMode === 'requests'
  const peakTokPerMin = byRequests ? derived.peakTokPerMin : rawPeak
  const dutyPct = byRequests ? derived.dutyPct : rawDuty
  const outputShare = derived.outputShare
  const concurrency = deriveConcurrency({
    peakTokPerMin, avgTokensIn: avgIn, avgTokensOut: avgOut
  })
  const baseOpts = {
    ...BASE, peakTokPerMin, dutyPct, outputShare, cacheHitPct, batchPct,
    ctxTokens: shape.ctxTokens, concurrency, prefixReuse: shape.prefixReuse,
    haFactor: sovereign ? 2 : 1
  }
  const rent = modelEconomics(model, gpu, precision, { ...baseOpts, mode: 'rent' })
  const own = modelEconomics(model, gpu, precision, { ...baseOpts, mode: 'own' })
  const mode = own.selfHostMonthly < rent.selfHostMonthly ? 'own' : 'rent'
  const e = mode === 'own' ? own : rent

  return {
    derived, peakTokPerMin, dutyPct, outputShare, concurrency, baseOpts,
    mode, e, ratio: e.ratio, economicWinner: e.winsSelfHost ? 'self' : 'api',
    monthlyTokens: peakTokPerMin * (dutyPct / 100) * 43200
  }
}
