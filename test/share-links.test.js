import test from 'node:test'
import assert from 'node:assert/strict'
import { buildShareLinks } from '../client/src/shareLinks.js'
import { ESTIMATE_DEFAULTS, encodeEstimateSearch } from '../client/src/urlState.js'

const estimateUrl = `https://tokencalci.onrender.com/${encodeEstimateSearch({
  ...ESTIMATE_DEFAULTS,
  dailyRequests: 250000
})}`

test('share links prefill the expected GET composers with the current estimate', () => {
  const links = buildShareLinks({
    estimateUrl,
    model: 'Llama 3.3 70B',
    verdict: 'Neocloud wins',
    selfHostMonthly: '$12,345',
    apiMonthly: '$678',
    workload: '200K req/day',
    asOf: '2026-12-07'
  })

  const x = new URL(links.x)
  const linkedin = new URL(links.linkedin)
  const reddit = new URL(links.reddit)
  const hackerNews = new URL(links.hackerNews)

  assert.equal(x.origin + x.pathname, 'https://twitter.com/intent/tweet')
  assert.equal(x.searchParams.get('text'), links.result)
  assert.equal(x.searchParams.get('url'), estimateUrl)
  assert.equal(linkedin.searchParams.get('url'), estimateUrl)
  assert.equal(reddit.searchParams.get('url'), estimateUrl)
  assert.equal(reddit.searchParams.get('title'), links.result)
  assert.equal(hackerNews.searchParams.get('u'), estimateUrl)
  assert.equal(hackerNews.searchParams.get('t'), links.result)
  assert.deepEqual([...linkedin.searchParams.keys()], ['url'])
  assert.deepEqual([...hackerNews.searchParams.keys()], ['u', 't'])
  assert.match(links.result, /Llama 3\.3 70B: Neocloud wins/)
  assert.match(links.result, /\$12,345\/mo vs neocloud \$678\/mo/)
  assert.match(links.result, /200K req\/day/)
  assert.match(links.result, /prices as of 2026-12-07/)
  assert.ok(!links.result.includes('\n'))
  assert.ok(links.result.length + 23 <= 280, 'X text plus its counted URL stays within 280 characters')
})

test('data-residency shares identify the neocloud number as excluded and retain a date', () => {
  const links = buildShareLinks({
    estimateUrl,
    model: 'Model',
    verdict: 'Self-host required by data residency',
    selfHostMonthly: '$500',
    apiMonthly: '$100',
    apiLabel: 'neocloud estimate (excluded)',
    workload: '1M tokens/month',
    asOf: null
  })

  assert.match(links.result, /Self-host required by data residency/)
  assert.match(links.result, /neocloud estimate \(excluded\) \$100\/mo/)
  assert.match(links.result, /prices as of unknown/)
})
