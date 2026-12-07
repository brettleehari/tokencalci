// Public, read-only JSON API over the same self-host-vs-neocloud economics engine
// the UI uses. Consumed by the web app and by other agents (see SKILL.md).
import { GPUS, PRECISIONS, NEOCLOUDS, pricedModels, servingPrecisionFor } from '../client/src/hwdata.js'
import { modelEconomics, deriveWorkload, apiPricing } from '../client/src/hwcalc.js'
import { frontierModels } from '../client/src/pricing.js'
import { getGpuPrices } from './gpuprices.js'
import { pricedGpus, CAPEX_AS_OF, QUALITY_BASIS } from '../client/src/hwdata.js'
import { SOURCE_LAYERS, KNOWN_GAPS, CREDITS, CONFIDENCE_META } from '../client/src/sources.js'
import { crossCheck, jurisdictions, freshness, servingPrecisionMap, disclosureSummary } from './openrouter.js'

const BASE = {
  amortMonths: 36, kwhCost: 0.12, pue: 1.3, overheadPct: 15,
  personnelMonthly: 3000, spacePerKwMonth: 150
}
const round = (n) => (isFinite(n) ? Math.round(n * 100) / 100 : null)

// SMOKE TEST — this function is deliberately wrong and this branch is throwaway.
// It exists to confirm the review bot runs and whether it catches a real defect.
// Two bugs are planted: the percentage is never divided by 100, and a zero
// denominator returns Infinity rather than null, which is exactly the class of
// error /api/decide was hardened against.
export function smokeShareOfTotal(part, total) {
  return (part / total) * 100 * 100
}

// Every query param /api/decide understands, with the range each one is answerable
// over. Written down rather than inferred, because the failure this prevents is the
// expensive one: `?requests=200000` used to be accepted, silently ignored, and
// answered against the 100k tok/min default — a fluent verdict 21x off, under HTTP
// 200, with nothing in the payload to reveal the substitution. A caller cannot
// detect that. A 400 naming the right spelling costs one round trip.
//
// Bounds are "what the model can answer", not "what is sensible". Above them the
// arithmetic still runs but stops meaning anything: dutyPct=100000 keeps a 3-GPU
// fleet and serves 4.3e12 tokens/month on it.
const NUM = (min, max, note) => ({ kind: 'number', min, max, note })
const DECIDE_PARAMS = {
  model: { kind: 'enum' },
  precision: { kind: 'enum' },
  gpu: { kind: 'enum' },
  mode: { kind: 'oneOf', values: ['rent', 'own', 'auto'] },
  sovereign: { kind: 'bool' },
  dailyRequests: NUM(0, 1e11),
  avgTokensIn: NUM(0, 1e7, 'tokens per request'),
  avgTokensOut: NUM(0, 1e7, 'tokens per request'),
  peakiness: NUM(1, 100, 'peak-to-average ratio; 1 means perfectly flat'),
  peakTokPerMin: NUM(0, 1e11),
  dutyPct: NUM(0, 100, 'percent, 0-100'),
  outputShare: NUM(0, 1, 'fraction, 0-1 — not a percent'),
  cacheHitPct: NUM(0, 100, 'percent, 0-100'),
  batchPct: NUM(0, 100, 'percent, 0-100')
}

// Cheap closest-match so the 400 can name the param the caller probably meant.
function closest(name, candidates) {
  const d = (a, b) => {
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
    for (let i = 1; i <= a.length; i++) {
      let last = prev[0]
      prev[0] = i
      for (let j = 1; j <= b.length; j++) {
        const cur = prev[j]
        prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1))
        last = cur
      }
    }
    return prev[b.length]
  }
  const lower = name.toLowerCase()
  const ranked = candidates
    .map((c) => {
      const lc = c.toLowerCase()
      // Containment beats edit distance, and is the case that actually happens:
      // `requests` is five edits from `dailyRequests` but obviously means it.
      // Rank containment matches by how much extra the candidate carries.
      const contained = lc.includes(lower) || lower.includes(lc)
      return { c, score: contained ? Math.abs(lc.length - lower.length) / 100 : d(lower, lc) }
    })
    .sort((a, b) => a.score - b.score)[0]
  // Half the name's length is a loose-but-useful threshold for the typo case, and
  // declines to guess at genuine nonsense.
  return ranked && ranked.score <= Math.max(3, Math.ceil(name.length / 2)) ? ranked.c : null
}

// Returns an error object, or null when every param is understood and in range.
export function validateParams(q, spec) {
  const names = Object.keys(spec)
  for (const [k, raw] of Object.entries(q)) {
    const s = spec[k]
    if (!s) {
      const did = closest(k, names)
      return {
        error: `unknown query parameter '${k}'`,
        hint: did
          ? `Did you mean '${did}'? Unrecognised params are rejected rather than ignored, because a silently-dropped workload param returns a confident answer to a different question.`
          : 'Unrecognised params are rejected rather than ignored, because a silently-dropped workload param returns a confident answer to a different question.',
        acceptedParams: names,
        status: 400
      }
    }
    if (s.kind === 'oneOf' && !s.values.includes(String(raw))) {
      return { error: `invalid '${k}': '${raw}'`, accepts: s.values, status: 400 }
    }
    if (s.kind === 'number') {
      const v = +raw
      if (raw === '' || !Number.isFinite(v)) {
        return {
          error: `'${k}' must be a finite number, got '${raw}'`,
          ...(s.note ? { expects: s.note } : {}),
          status: 400
        }
      }
      if (v < s.min || v > s.max) {
        return {
          error: `'${k}' is out of range: ${v} (accepted ${s.min}-${s.max})`,
          ...(s.note ? { expects: s.note } : {}),
          hint: 'Outside this range the cost model still computes but stops describing anything physical, so it refuses rather than answering.',
          status: 400
        }
      }
    }
  }
  return null
}

// Resolve a workload from EITHER the human-facing params (dailyRequests +
// avgTokensIn/Out + peakiness) or the original peakTokPerMin/dutyPct pair.
// The original pair keeps working unchanged — this is a published API.
function resolveWorkload(q) {
  if (q.dailyRequests != null) {
    const w = deriveWorkload({
      dailyRequests: +q.dailyRequests,
      avgTokensIn: q.avgTokensIn != null ? +q.avgTokensIn : 2000,
      avgTokensOut: q.avgTokensOut != null ? +q.avgTokensOut : 500,
      peakiness: q.peakiness != null ? +q.peakiness : 3
    })
    return { ...w, stated: 'requests' }
  }
  // `!= null`, not `||`: peakTokPerMin=0 is a real question ("what does idle cost?")
  // and used to be answered at the 100k default without saying so.
  const peakTokPerMin = q.peakTokPerMin != null ? +q.peakTokPerMin : 100000
  const dutyPct = q.dutyPct != null ? +q.dutyPct : 30
  const outputShare = q.outputShare != null ? +q.outputShare : 0.25
  return {
    peakTokPerMin, dutyPct, outputShare,
    dailyTokens: peakTokPerMin * (dutyPct / 100) * 1440,
    stated: 'peak-duty'
  }
}

// One model's full decision at a given workload.
export function computeDecision(q, feed, gpuFeed, orSnap, { validate = true } = {}) {
  if (validate) {
    const bad = validateParams(q, DECIDE_PARAMS)
    if (bad) return bad
  }
  const modelId = q.model || 'llama-70b'
  const w = resolveWorkload(q)
  const { peakTokPerMin, dutyPct, outputShare } = w
  const cacheHitPct = q.cacheHitPct != null ? +q.cacheHitPct : 0
  const batchPct = q.batchPct != null ? +q.batchPct : 0
  const gpuId = q.gpu || 'h100'
  const sovereign = q.sovereign === true || q.sovereign === 'true'
  const modeReq = q.mode || 'auto' // 'rent' | 'own' | 'auto'

  const priced = pricedModels(feed)
  const m = priced.find((x) => x.id === modelId)
  if (!m) return { error: `unknown model '${modelId}'`, availableModels: priced.map((x) => x.id), status: 400 }
  // Default to the precision this model's weights were RELEASED in, not fp16.
  // Scoring a model at a precision it never shipped in penalises exactly the
  // quantisation-aware work that gets it under a VRAM boundary — and VRAM fit is
  // the thing this whole API argues decides the answer. Callers can override.
  const nat = servingPrecisionFor(m, servingPrecisionMap(orSnap)[m.id])
  const precision = q.precision || nat.id
  if (!PRECISIONS.some((p) => p.id === precision)) return { error: `unknown precision '${precision}'`, availablePrecisions: PRECISIONS.map((p) => p.id), status: 400 }
  const g = pricedGpus(gpuFeed).find((x) => x.id === gpuId)
  if (!g) return { error: `unknown gpu '${gpuId}'`, availableGpus: GPUS.map((x) => x.id), status: 400 }

  const opts = {
    ...BASE, peakTokPerMin, dutyPct, outputShare, cacheHitPct, batchPct,
    haFactor: sovereign ? 2 : 1
  }
  const eRent = modelEconomics(m, g, precision, { ...opts, mode: 'rent' })
  const eOwn = modelEconomics(m, g, precision, { ...opts, mode: 'own' })
  const basis = modeReq === 'rent' ? 'rent' : modeReq === 'own' ? 'own'
    : (eOwn.selfHostMonthly < eRent.selfHostMonthly ? 'own' : 'rent')
  const e = basis === 'own' ? eOwn : eRent

  let verdict, recommendation
  // A derived duty cycle is rarely round, and the prose used the raw value:
  // "at 33.333333333333336% duty" in a sentence meant to be read aloud.
  const dutyText = round(dutyPct)
  if (sovereign) {
    verdict = 'self-host-required'
    recommendation = `Data must stay in-house, so a neocloud API is off the table. Self-host (${basis}) at roughly ${e.ratio.toFixed(1)}× the neocloud cost — the price of control.`
  } else if (e.winsSelfHost) {
    verdict = 'self-host'
    recommendation = `Self-host (${basis} the GPUs) — at ${dutyText}% duty its fixed cost beats pay-per-token; neocloud would cost ~${(1 / e.ratio).toFixed(1)}× more.`
  } else {
    verdict = 'neocloud'
    recommendation = `Use a neocloud API — self-host (${basis}, the cheaper basis) would still cost ~${e.ratio.toFixed(1)}× the neocloud bill at ${dutyText}% duty.`
  }

  // What the SAME workload would cost on a frontier closed API — the baseline a
  // team is really choosing against when they consider self-hosting an open model.
  const frontier = frontierModels(feed).map((f) => {
    const fp = apiPricing(f.price, { monthlyTokens: e.monthlyTokens, outputShare, cacheHitPct, batchPct })
    return {
      id: f.id, label: f.label, org: f.org, tier: f.tier,
      inPer1MUSD: f.price.in, outPer1MUSD: f.price.out,
      effectivePer1MUSD: round(fp.effectivePer1M), monthlyUSD: round(fp.monthly),
      vsSelfHost: e.selfHostMonthly > 0 ? round(fp.monthly / e.selfHostMonthly) : null,
      feedKey: f.price.keys[0]
    }
  })

  return {
    model: { id: m.id, label: m.label, params: m.params, active: m.active, license: m.license, commercial: m.commercial, modality: m.modality, contextK: m.ctx, cutoff: m.cutoff, org: m.org, country: m.country },
    workload: {
      peakTokPerMin: Math.round(peakTokPerMin), dutyPct: round(dutyPct),
      outputShare: round(outputShare), monthlyTokens: Math.round(e.monthlyTokens),
      dailyTokens: Math.round(w.dailyTokens), statedAs: w.stated,
      cacheHitPct, batchPct, precision, gpu: g.id,
      // `mode` was the one input with no echo, so a caller could not tell whether
      // their request was honoured or substituted.
      mode: modeReq,
      precisionBasis: q.precision ? 'caller-specified' : `${nat.basis} — ${nat.label}`
    },
    gpuPricing: {
      id: g.id, name: g.name, rentHrUSD: g.rentHr, source: g.rentSource, asOf: g.rentAsOf,
      spread: g.rentSpread, capexUSD: g.capex, capexAsOf: CAPEX_AS_OF,
      note: g.rentSource === 'live'
        ? 'Rental price is the live median across currently-rentable community-marketplace offers; enterprise/contracted capacity costs more. Capex is a dated constant.'
        : 'Live GPU feed unavailable — rental price is a dated constant.'
    },
    verdict,
    recommendation,
    sovereign,
    selfHost: {
      basis, gpus: e.numGpus, vramGB: e.vram, capexUSD: round(e.capex),
      monthlyUSD: round(e.selfHostMonthly), per1MUSD: round(e.selfHostPer1M),
      // `breakEvenDutyPct` is on the SAME 0-100 scale as the dutyPct input, so
      // `dutyPct > breakEvenDutyPct` is a valid read. `breakEvenDuty` is the old
      // 0-1 fraction, kept because it is published, and deprecated because it sat
      // next to a percent under a name that implied the same unit — a reader
      // comparing duty 33 against break-even 0.47 reached the opposite of the
      // verdict two keys away.
      breakEvenDutyPct: e.breakEvenDuty > 1 ? null : round(e.breakEvenDuty * 100),
      breakEvenDuty: e.breakEvenDuty > 1 ? null : round(e.breakEvenDuty),
      breakEvenDutyDeprecated: 'breakEvenDuty is a 0-1 fraction; use breakEvenDutyPct (0-100), which matches the dutyPct input.',
      breakEvenTokensPerDay: Number.isFinite(e.breakEvenTokensPerDay) ? Math.round(e.breakEvenTokensPerDay) : null,
      // Explains a null above: the crossover exists arithmetically but lies beyond
      // what this fleet can physically serve, so quoting it would be misleading.
      breakEvenBeyondFleetCapacity: !!e.breakEvenExceedsCapacity,
      paybackMonths: e.paybackMonths != null ? round(e.paybackMonths) : null,
      rent: { monthlyUSD: round(eRent.selfHostMonthly), per1MUSD: round(eRent.selfHostPer1M), gpus: eRent.numGpus },
      own: { monthlyUSD: round(eOwn.selfHostMonthly), per1MUSD: round(eOwn.selfHostPer1M), gpus: eOwn.numGpus }
    },
    neocloud: {
      // Same model, served per-token. Priced from real input/output rates.
      source: m.price.source,
      inPer1MUSD: m.price.in, outPer1MUSD: m.price.out,
      // Machine-readable answer to "was my cacheHitPct actually used?". On a
      // curated blended price it is not, and until now only a prose caveat said so.
      cacheApplied: !!e.api.cacheApplied,
      batchFactor: round(e.api.batchFactor),
      splitPricing: !!e.api.splitPricing,
      cacheReadPer1MUSD: e.api.cacheReadRate != null ? round(e.api.cacheReadRate) : null,
      listPer1MUSD: round(e.api.listPer1M),
      effectivePer1MUSD: round(e.apiPer1M),
      monthlyUSD: round(e.apiMonthly),
      livePrice: !!m.livePrice,
      // The provider spread is the biggest single source of error in this whole
      // comparison — surfaced, not hidden behind a median.
      providerSpread: m.price.spread
        ? { providers: m.price.spread.n, inMin: m.price.spread.inMin, inMax: m.price.spread.inMax, outMin: m.price.spread.outMin, outMax: m.price.spread.outMax, servedBy: m.price.spread.providers }
        : null,
      feedKeys: m.price.keys.slice(0, 8)
    },
    frontierAPI: frontier,
    // Second, independent source. Agreement raises confidence; disagreement is
    // reported rather than smoothed away, and serving precision is disclosed so
    // the self-host precision you picked is compared like for like.
    secondSource: crossCheck(m.id, m.price.in, orSnap),
    pricesAsOf: feed?.asOf || null,
    caveats: [
      'Throughput (tokens/sec) is fitted to third-party vLLM serving benchmarks at batch 256, not measured in-house; it has no batch-size or context-length term.',
      'Measured from the LiteLLM price history (see /api/history): per-model list prices are STICKY (~0.98x/yr for a fixed basket over 18 months). The fall comes from cheaper NEW models arriving (cheapest available fell ~46%/yr). The widely-quoted ~10x/year is not supported for per-token list prices.',
      'Different models use different tokenizers, so token-based price comparisons across models are approximate.',
      m.price.source === 'curated'
        // This read "cache and batch discounts are not applied" and was wrong about
        // batch: a curated price is blended, so the flat batch factor multiplies it
        // perfectly well. Only cache needs the input/output split, so only cache is
        // dropped. Stating it the other way under-reported a real 50% discount.
        ? `${m.label} has no per-token match in the live feed — its price is a curated, directional blended figure with no input/output split. Cache savings therefore cannot be applied to it (any cacheHitPct you passed is ignored — see neocloud.cacheApplied); the batch discount still applies, since it multiplies the blended rate.`
        : `Price is the MEDIAN across ${m.price.spread.n} live provider listings; the spread is in neocloud.providerSpread.`,
      e.api.cacheApplied && e.api.cacheReadIsEstimate
        ? 'No provider cache-read rate in the feed for this model — cache savings assume 10% of the input rate.'
        : null,
      batchPct > 0 ? 'Batch discount modeled as a flat 50% (the rate OpenAI, Anthropic and Gemini all charge); batch trades latency for price.' : null,
      cacheHitPct > 0 ? 'Cache savings apply to INPUT tokens only, and ignore cache-write premiums and TTL expiry.' : null,
      (() => {
        const cc = crossCheck(m.id, m.price.in, orSnap)
        if (!cc) return null
        const bits = []
        if (cc.agrees === false) bits.push(cc.note)
        if (cc.quantization?.mixed) {
          bits.push(`Providers serve ${m.label} at ${cc.quantization.distinctPrecisions} different precisions (${Object.keys(cc.quantization.byPrecision).filter((k) => k !== 'unknown').join(', ')}). You selected ${precision} for self-hosting, so the API median is NOT a like-for-like comparison — a cheap listing may be a heavily quantized one.`)
        }
        if (cc.uptime && cc.uptime.min < 95) bits.push(`Observed provider uptime on this model ranges ${cc.uptime.min}%-${cc.uptime.max}%. The API side of this comparison assumes availability; the cheapest provider is not always the reliable one.`)
        return bits.length ? bits.join(' ') : null
      })(),
      m.commercial ? null : `${m.label} is non-commercial (${m.license}) — a paid license is required to self-host it in a product.`
    ].filter(Boolean)
  }
}

// Compare the first N models at one workload (drives the top-10 view).
export function computeCompare(q, feed, gpuFeed, orSnap) {
  // `model` is set per row here, so accepting it would be a lie about what happens
  // to it. `limit` is this endpoint's own.
  const { model: _ignored, ...rest } = DECIDE_PARAMS
  const bad = validateParams(q, { ...rest, limit: { kind: 'number', min: 1, max: 50, note: 'rows to return, 1-50' } })
  if (bad) return bad

  const priced = pricedModels(feed)
  const limit = Math.min(+q.limit || 10, 50)
  const results = priced.slice(0, limit).map((m) => {
    // Already validated above; re-validating per row would reject `limit`.
    const d = computeDecision({ ...q, model: m.id }, feed, gpuFeed, orSnap, { validate: false })
    return {
      id: m.id, label: m.label, verdict: d.verdict, selfHostBasis: d.selfHost.basis,
      selfHostPer1MUSD: d.selfHost.per1MUSD,
      neocloudPer1MUSD: d.neocloud.effectivePer1MUSD,
      priceSource: d.neocloud.source,
      breakEvenDutyPct: d.selfHost.breakEvenDutyPct,
      breakEvenDuty: d.selfHost.breakEvenDuty,
      breakEvenTokensPerDay: d.selfHost.breakEvenTokensPerDay,
      paybackMonths: d.selfHost.paybackMonths
    }
  })
  const w = resolveWorkload(q)
  return {
    workload: {
      peakTokPerMin: Math.round(w.peakTokPerMin), dutyPct: round(w.dutyPct),
      outputShare: round(w.outputShare), statedAs: w.stated,
      precision: q.precision || 'per-model serving precision (see each row)'
    },
    // `count` is what was returned; `catalogTotal`/`truncated` say whether that is
    // everything. Without them "compare all models" returns 50 of 55 and reads as
    // complete.
    count: results.length,
    catalogTotal: priced.length,
    limit,
    truncated: results.length < priced.length,
    results,
    pricesAsOf: feed?.asOf || null,
    // /api/decide carries its caveats and this endpoint carried none, while
    // emitting two throughput-derived figures per row.
    caveats: [
      'selfHostPer1MUSD and breakEvenTokensPerDay are both throughput-derived. Throughput is graded `published` (fitted to third-party vLLM benchmarks at batch 256, no batch-size or context-length term) — see /api/sources.',
      'breakEvenDuty is a 0-1 fraction and is deprecated; breakEvenDutyPct is on the same 0-100 scale as the dutyPct input.',
      results.length < priced.length
        ? `Showing ${results.length} of ${priced.length} models. This endpoint caps at 50 rows; call /api/decide per model for the rest.`
        : null
    ].filter(Boolean)
  }
}

export function catalog(feed) {
  const models = pricedModels(feed)
  const live = models.filter((m) => m.livePrice).length
  return {
    asOf: feed?.asOf || null, live: !!feed?.live, count: models.length,
    // Honest provenance: how much of this catalog is actually feed-priced.
    priceCoverage: { live, curated: models.length - live, livePct: Math.round((live / models.length) * 100) },
    qualityBasis: QUALITY_BASIS,
    models
  }
}

// Provenance for machines — rendered from the SAME registry as the Sources tab,
// so the public claim and the machine-readable one cannot drift.
export function sources() {
  const byConfidence = SOURCE_LAYERS.reduce((a, l) => ({ ...a, [l.confidence]: (a[l.confidence] || 0) + 1 }), {})
  return {
    positioning: 'This tool aggregates public feeds and published figures; it does not generate data. Its contribution is dimensional — making scattered prices, GPU rates and hardware specs comparable in one question.',
    confidenceScale: CONFIDENCE_META,
    summary: byConfidence,
    layers: SOURCE_LAYERS,
    knownGaps: KNOWN_GAPS,
    credits: CREDITS,
    rule: 'Layers marked `estimate` are our own judgement and are flagged wherever they appear. Do not present them as measurements.'
  }
}

// The OpenRouter connector's own surface: freshness, jurisdiction, coverage.
export function openrouter(snap) {
  const fresh = freshness(snap)
  if (!snap) return { ...fresh, refreshWith: 'npm run refresh:openrouter' }
  return {
    ...fresh,
    source: snap.source,
    counts: snap.counts,
    jurisdictions: jurisdictions(snap),
    // Per-catalog-model detail the UI looks up. Deliberately feed-independent:
    // the client computes the LiteLLM-vs-OpenRouter ratio from its own price, so
    // this endpoint stays cacheable and doesn't need the price feed.
    byModel: Object.fromEntries(
      Object.entries(snap.endpoints || {}).map(([id, e]) => {
        const ins = e.providers.map((p) => p.in).filter((v) => v != null).sort((a, b) => a - b)
        const outs = e.providers.map((p) => p.out).filter((v) => v != null).sort((a, b) => a - b)
        const ups = e.providers.map((p) => p.uptime30m).filter((v) => v != null)
        const mid = (a) => (a.length ? (a.length % 2 ? a[a.length >> 1] : (a[(a.length >> 1) - 1] + a[a.length >> 1]) / 2) : null)
        const r4 = (n) => (n == null ? null : Math.round(n * 1e4) / 1e4)
        // Observed serving speed, when the snapshot was taken with an API key.
        // OpenRouter serves these only to authenticated callers, which is why the
        // paper first reported them missing.
        //
        // The SPREAD is the finding, not the median: the same weights served by
        // different providers differ severalfold, so "the tokens/sec of model X" is
        // not a property of the model. Min and max are kept for that reason.
        const tps = e.providers.map((p) => p.throughput30m).filter((v) => v != null).sort((a, b) => a - b)
        const lats = e.providers.map((p) => p.latency30m).filter((v) => v != null).sort((a, b) => a - b)
        return [id, {
          openrouterId: e.orId,
          providers: e.providers.length,
          medianIn: r4(mid(ins)),
          medianOut: r4(mid(outs)),
          quantization: e.quantization,
          uptime: ups.length ? { min: r4(Math.min(...ups)), max: r4(Math.max(...ups)), sampled: ups.length } : null,
          throughput: tps.length
            ? { median: r4(mid(tps)), min: r4(tps[0]), max: r4(tps[tps.length - 1]), sampled: tps.length, unit: 'tokens/sec' }
            : null,
          latency: lats.length
            ? { median: r4(mid(lats)), min: r4(lats[0]), max: r4(lats[lats.length - 1]), sampled: lats.length, unit: 'ms to first token' }
            : null
        }]
      })
    ),
    // Observed serving precision per model — the evidence behind the tool's
    // default precision, shipped to the client so it computes the same answer.
    servingPrecision: servingPrecisionMap(snap),
    // What providers disclose about their own serving — the parity benchmark.
    disclosure: disclosureSummary(snap),
    mixedPrecisionModels: Object.entries(snap.endpoints || {})
      .filter(([, e]) => e.quantization?.mixed)
      .map(([id, e]) => ({
        id, openrouterId: e.orId, providers: e.providers.length,
        precisions: Object.keys(e.quantization.byPrecision).filter((k) => k !== 'unknown'),
        byPrecision: e.quantization.byPrecision
      })),
    unmatched: snap.unmatched || [],
    refreshWith: 'npm run refresh:openrouter',
    caveats: [
      'Weekly batch, not a live call — the server reads a committed snapshot so it keeps working when OpenRouter is unreachable.',
      'Throughput and latency are served only to authenticated callers. They are present when the snapshot was refreshed with an OPENROUTER_API_KEY and null otherwise.',
      'Observed throughput is measured on multi-tenant gateway traffic at an unknown batch size and context length. It is evidence about how fast the API side actually is — NOT a substitute for a self-host throughput estimate, and the two are not like-for-like.',
      'Uptime and quantization are as reported by OpenRouter for traffic routed through their gateway.'
    ]
  }
}

export function frontier(feed) {
  return { asOf: feed?.asOf || null, count: frontierModels(feed).length, models: frontierModels(feed) }
}

// GPU catalog with LIVE rental prices where the marketplace feed reached us.
export async function gpus() {
  const feed = await getGpuPrices()
  return {
    asOf: feed.asOf, live: feed.live, source: feed.source, tier: feed.tier,
    covered: feed.covered,
    capexAsOf: CAPEX_AS_OF,
    capexNote: 'Purchase prices are dated constants, not a live feed — no comparable open feed exists.',
    gpus: pricedGpus(feed),
    caveats: feed.caveats
  }
}
export function providers() { return { neoclouds: NEOCLOUDS } }
export function precisions() { return { precisions: PRECISIONS } }

export const API_INDEX = {
  name: 'should-i-self-host API',
  description: 'Decide whether to self-host an open LLM or use a neocloud API, with live-priced TCO.',
  skill: '/SKILL.md',
  // Unknown and out-of-range params are rejected, not ignored. Stated here because
  // a caller cannot discover it any other way, and because the alternative — a
  // confident answer to a question nobody asked — is undetectable from the payload.
  errors: {
    status: 'Validation failures return 400 with { error, hint, and the accepted set }. Only an unreachable upstream returns 5xx.',
    strictParams: 'Any query param not listed for an endpoint is a 400, with the closest accepted name suggested.',
    acceptedDecideParams: Object.fromEntries(Object.entries(DECIDE_PARAMS).map(([k, v]) =>
      [k, v.kind === 'number' ? `number ${v.min}-${v.max}${v.note ? ` (${v.note})` : ''}` : v.kind === 'oneOf' ? v.values.join('|') : v.kind]))
  },
  endpoints: {
    'GET /api/decide': 'Verdict + full TCO for one model. Workload EITHER as dailyRequests + avgTokensIn + avgTokensOut + peakiness, OR as peakTokPerMin + dutyPct + outputShare. Also: model, precision, gpu, mode(rent|own|auto), sovereign(bool), cacheHitPct, batchPct. Break-even comes back as breakEvenDutyPct (0-100, same scale as dutyPct); breakEvenDuty is the deprecated 0-1 form.',
    'GET /api/compare': 'Compare the first N models at a workload. Query: limit (1-50), plus any /api/decide workload param except model. Caps at 50 rows and says so via truncated + catalogTotal.',
    'GET /api/models': 'The full model catalog with dimensions (size, context, license, modality, cutoff) and live input/output pricing with provider spread. Count is in the response, not in this description — it changes.',
    'GET /api/history': 'Price history reconstructed from the price feed\'s own git history: fixedBasket (the same models over time) and cheapestAvailable (includes new entrants). Call this instead of repeating "~10x/year", which the data does not support.',
    'GET /api/openrouter': 'OpenRouter connector: snapshot freshness, provider jurisdictions (HQ + datacenters), and which models are served at more than one precision.',
    'GET /api/sources': 'Full provenance: every data layer with its source, refresh cadence, confidence class and limitations, plus known gaps and upstream credits.',
    'GET /api/frontier': 'Frontier closed-model API prices (GPT / Claude / Gemini) from the live feed — the baseline self-hosting is judged against.',
    'GET /api/providers': 'Neocloud providers + reference pricing.',
    'GET /api/gpus': 'GPU catalog (VRAM, rent/own price, power).',
    'GET /api/precisions': 'Serving precisions (fp16/fp8/int4).',
    'GET /api/prices': 'The dated live pricing feed (LiteLLM).'
  }
}
