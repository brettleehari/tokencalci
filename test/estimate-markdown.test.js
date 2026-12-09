
import test from 'node:test'
import assert from 'node:assert/strict'
import { estimateMarkdown } from '../client/src/estimateMarkdown.js'

const estimate = {
  model: { label: 'Llama 3.3 70B' },
  e: {
    selfHostMonthly: 400,
    apiMonthly: 600,
    selfHostPer1M: 0.25,
    apiPer1M: 0.75,
    numGpus: 2,
    breakEvenDuty: 0.5,
    breakEvenTokensPerDay: 200000,
    breakEvenExceedsCapacity: false
  },
  mode: 'rent',
  monthlyTokens: 1000000,
  dutyPct: 50,
  peakTokPerMin: 1200,
  feed: { asOf: '2026-12-07' },
  precision: 'fp8',
  precisionBasis: 'Test precision',
  sovereign: false,
  url: 'https://example.com/estimate'
}

test('creates a Markdown estimate with costs, verdict, and source details', () => {
  const markdown = estimateMarkdown(estimate)

  assert.match(markdown, /^# Llama 3\.3 70B/)
  assert.match(markdown, /## Workload/)
  assert.match(markdown, /## Cost comparison/)
  assert.match(markdown, /\| Option \| Monthly cost \| Cost per 1M tokens \|/)
  assert.match(markdown, /Self-host \(rent\)/)
  assert.match(markdown, /Neocloud API/)
  assert.match(markdown, /Recommended option: \*\*Self-host\*\*/)
  assert.match(markdown, /50% duty/)
  assert.match(markdown, /2026-12-07/)
  assert.match(markdown, /fp8/)
  assert.match(markdown, /^\[Open this estimate\]\(https:\/\/example\.com\/estimate\)$/m)
})

test('data residency makes self-host the required option', () => {
  const markdown = estimateMarkdown({
    ...estimate,
    sovereign: true,
    e: {
      ...estimate.e,
      selfHostMonthly: 600,
      apiMonthly: 400
    }
  })

  assert.match(markdown, /Self-host/)
  assert.match(markdown, /required because of the data-residency constraint/)
})
