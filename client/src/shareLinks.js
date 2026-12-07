function intentUrl(base, params) {
  return `${base}?${new URLSearchParams(params).toString()}`
}

export function buildShareLinks({
  estimateUrl,
  model,
  verdict,
  selfHostMonthly,
  apiMonthly,
  apiLabel = 'neocloud',
  workload,
  asOf
}) {
  const result = `${model}: ${verdict}; self-host ${selfHostMonthly}/mo vs ${apiLabel} ${apiMonthly}/mo; ${workload}; prices as of ${asOf || 'unknown'}.`

  return {
    result,
    x: intentUrl('https://twitter.com/intent/tweet', { text: result, url: estimateUrl }),
    linkedin: intentUrl('https://www.linkedin.com/sharing/share-offsite/', { url: estimateUrl }),
    reddit: intentUrl('https://www.reddit.com/submit', { url: estimateUrl, title: result }),
    hackerNews: intentUrl('https://news.ycombinator.com/submitlink', { u: estimateUrl, t: result })
  }
}
