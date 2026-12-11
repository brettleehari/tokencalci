import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { estimateSummary, estimateMarkdown } from '../client/src/estimateExport.js'

const BASE_CTX = {
  model: { id: 'llama-70b', label: 'Llama 3.3 70B' },
  e: {
    selfHostMonthly: 12400,
    selfHostPer1M: 2.07,
    numGpus: 2,
    apiMonthly: 6420,
    apiPer1M: 1.07,
    breakEvenDuty: 0.38,
    breakEvenTokensPerDay: 410e6,
    breakEvenExceedsCapacity: false
  },
  mode: 'rented',
  monthlyTokens: 6e9,
  dutyPct: 25,
  peakTokPerMin: 550000,
  feed: { asOf: '2026-10-01' },
  precision: 'fp8',
  precisionBasis: 'published',
  sovereign: false,
  url: 'https://plimsoll.example/?model=llama-70b',
  workload: '200.0K req/day'
}

describe('estimate Markdown export', () => {
  test('formats a Markdown table, verdict ratio, provenance line, and link matching summary numbers', () => {
    const summary = estimateSummary(BASE_CTX)
    const md = estimateMarkdown(BASE_CTX)

    assert.match(summary, /\$12,400\/mo/)
    assert.match(summary, /\$6,420\/mo/)
    assert.match(md, /\*\*Llama 3\.3 70B\*\* — self-host vs neocloud, 200\.0K req\/day/)
    assert.match(md, /\| Self-host \(rented\) \| \$12,400 \| \$2\.07 \|/)
    assert.match(md, /\| Neocloud API \| \$6,420 \| \$1\.070 \|/)
    assert.match(md, /\*\*Verdict:\*\* neocloud, 1\.93× cheaper at this volume\./)
    assert.match(md, /Break-even at ~38% duty \(~410\.0M tokens\/day\)\./)
    assert.match(md, /Prices as of 2026-10-01 · fp8 \(published\) · throughput fitted, not measured ·/)
    assert.match(md, /\[open this estimate\]\(https:\/\/plimsoll\.example\/\?model=llama-70b\)/)
  })

  test('respects sovereign data residency and unreachable break-even states', () => {
    const md = estimateMarkdown({
      ...BASE_CTX,
      sovereign: true,
      e: {
        ...BASE_CTX.e,
        breakEvenDuty: 1.25,
        breakEvenTokensPerDay: NaN,
        breakEvenExceedsCapacity: true
      }
    })

    assert.match(md, /\*\*Verdict:\*\* self-host required by data residency \(rented: \$12,400\/mo\)\./)
    assert.match(md, /Break-even: never \(no volume this fleet can serve reaches it\)\./)
  })
})
