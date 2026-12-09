
import { money, compact } from './calc.js'

export function estimateMarkdown({
  model,
  e,
  mode,
  monthlyTokens,
  dutyPct,
  peakTokPerMin,
  feed,
  precision,
  precisionBasis,
  sovereign,
  url
}) {
  const winner = sovereign
    ? 'Self-host — required by data residency'
    : e.selfHostMonthly < e.apiMonthly
      ? 'Self-host'
      : 'Neocloud API'

  const breakEven =
    e.breakEvenDuty > 1
      ? 'Never'
      : `${(e.breakEvenDuty * 100).toFixed(0)}% duty`

  const breakEvenDetails = Number.isFinite(e.breakEvenTokensPerDay)
    ? ` (~${compact(e.breakEvenTokensPerDay)} tokens/day)`
    : e.breakEvenExceedsCapacity
      ? ' (no volume this fleet can serve reaches it)'
      : ''

  return [
    `# ${model.label} — ${winner}`,
    '',
    '## Workload',
    `- Peak throughput: ${compact(peakTokPerMin)} tokens/min`,
    `- Duty cycle: ${dutyPct.toFixed(0)}%`,
    `- Monthly tokens: ${compact(monthlyTokens)}`,
    '',
    '## Cost comparison',
    '| Option | Monthly cost | Cost per 1M tokens |',
    '|---|---:|---:|',
    `| Self-host (${mode}) — ${e.numGpus}x H100 | ${money(e.selfHostMonthly)}/mo | $${e.selfHostPer1M.toFixed(2)} |`,
    `| Neocloud API | ${money(e.apiMonthly)}/mo | $${e.apiPer1M.toFixed(3)} |`,
    '',
    '## Verdict',
    sovereign
      ? 'Self-host is required because of the data-residency constraint.'
      : `Recommended option: **${winner}**.`,
    '',
    '## Break-even',
    `${breakEven}${breakEvenDetails}`,
    '',
    '## Pricing and assumptions',
    `- Prices as of: ${feed?.asOf || 'unknown'}`,
    `- Serving precision: ${precision}${precisionBasis ? ` (${precisionBasis})` : ''}`,
    '- Throughput is fitted to third-party vLLM benchmarks (see: where every number comes from).',
    '',
    '## Original estimate',
    `[Open this estimate](${url})`,
    '',
    `*plimsoll — ${model.label} self-host vs neocloud*`
  ].join('\n')
}
