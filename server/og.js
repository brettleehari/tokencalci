import { Resvg } from '@resvg/resvg-js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { calculateEstimate } from '../client/src/estimate.js'
import { servingPrecisionFor, pricedGpus, pricedModels } from '../client/src/hwdata.js'
import { WORKLOAD_SHAPES } from '../client/src/hwcalc.js'
import { money } from '../client/src/calc.js'
import { decodeEstimateSearch, encodeEstimateSearch } from '../client/src/urlState.js'
import { servingPrecisionMap } from './openrouter.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FONT_FILE = join(__dirname, 'fonts', 'Inter-Variable.ttf')
const WIDTH = 1200
const HEIGHT = 630
export const OG_CACHE_TTL_SECONDS = 6 * 60 * 60 // Matches the model and GPU feed caches.
export const OG_STALE_SECONDS = 24 * 60 * 60 // A dated card remains useful during a brief refresh.
const CACHE_TTL_MS = OG_CACHE_TTL_SECONDS * 1000
const CACHE_LIMIT = 128 // Assumed memory bound for per-query cards on the free tier.
const RESPONSE_TIMEOUT_MS = 1500 // Assumed crawler budget; slower generation uses the static card.

const escapeText = (value) => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&apos;')

export function buildEstimateCard(search, { feed, gpuFeed, orSnap }) {
  if (!feed?.asOf) throw new Error('model price feed has no as-of date')

  const state = decodeEstimateSearch(search)
  const models = pricedModels(feed)
  const model = models.find((entry) => entry.id === state.modelId) || models[0]
  const gpu = pricedGpus(gpuFeed).find((entry) => entry.id === 'h100')
  const shape = WORKLOAD_SHAPES.find((entry) => entry.id === state.shapeId) || WORKLOAD_SHAPES[0]
  const native = servingPrecisionFor(model, servingPrecisionMap(orSnap)[model.id])
  const precision = state.precisionOverride || native.id
  const calculation = calculateEstimate({
    model, gpu, precision, shape, ...state
  })
  const verdict = state.sovereign
    ? 'Self-host — it’s required'
    : calculation.economicWinner === 'api'
      ? 'Use a neocloud API'
      : `Self-host it — ${calculation.mode} the GPUs`
  const selfHostMonthly = calculation.e.selfHostMonthly
  const apiMonthly = calculation.e.apiMonthly
  const description =
    `${model.label}: ${verdict}. Self-host: ${money(selfHostMonthly)}/month; ` +
    `neocloud API: ${money(apiMonthly)}/month. Model prices as of ${feed.asOf}.`

  return {
    query: encodeEstimateSearch(state),
    model: model.label,
    verdict,
    selfHostMonthly,
    apiMonthly,
    asOf: feed.asOf,
    title: `${model.label}: ${verdict}`,
    description,
    imageAlt: description
  }
}

export function renderEstimateCardSvg(card) {
  const model = escapeText(card.model)
  const verdict = escapeText(card.verdict)
  const selfHost = escapeText(`${money(card.selfHostMonthly)}/mo`)
  const api = escapeText(`${money(card.apiMonthly)}/mo`)
  const asOf = escapeText(card.asOf)

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <rect width="${WIDTH}" height="${HEIGHT}" fill="#16180f"/>
  <rect width="${WIDTH}" height="6" fill="#b9d194"/>
  <text x="72" y="78" fill="#a8c08a" font-family="Inter" font-size="19" font-weight="600" letter-spacing="3">OPEN WEIGHTS ARE NOT OPEN INFERENCE</text>
  <text x="72" y="160" fill="#f2f0e6" font-family="Inter" font-size="58" font-weight="700">${model}</text>
  <text x="72" y="224" fill="#b9d194" font-family="Inter" font-size="42" font-weight="600">${verdict}</text>
  <text x="72" y="274" fill="#cfcdc0" font-family="Inter" font-size="23">Estimated monthly cost for this shared workload</text>
  <rect x="72" y="318" width="510" height="155" rx="18" fill="#202318" stroke="#4a5a35" stroke-width="2"/>
  <rect x="618" y="318" width="510" height="155" rx="18" fill="#202318" stroke="#4a5a35" stroke-width="2"/>
  <text x="104" y="363" fill="#a8c08a" font-family="Inter" font-size="17" font-weight="600" letter-spacing="2">SELF-HOST</text>
  <text x="104" y="435" fill="#f2f0e6" font-family="Inter" font-size="50" font-weight="700">${selfHost}</text>
  <text x="650" y="363" fill="#a8c08a" font-family="Inter" font-size="17" font-weight="600" letter-spacing="2">NEOCLOUD API</text>
  <text x="650" y="435" fill="#f2f0e6" font-family="Inter" font-size="50" font-weight="700">${api}</text>
  <text x="72" y="535" fill="#cfcdc0" font-family="Inter" font-size="21">Model prices as of ${asOf}</text>
  <text x="1128" y="535" fill="#8f8d81" font-family="Inter" font-size="18" text-anchor="end">Based on your shared estimate</text>
  <line x1="72" y1="568" x2="1128" y2="568" stroke="#35382c" stroke-width="2"/>
  <text x="72" y="605" fill="#f2f0e6" font-family="Inter" font-size="20" font-weight="600">tokencalci</text>
  <text x="205" y="605" fill="#8f8d81" font-family="Inter" font-size="18">self-host vs neocloud, with every number graded</text>
</svg>`
}

export function renderEstimateCard(card) {
  const svg = renderEstimateCardSvg(card)
  const renderer = new Resvg(svg, {
    fitTo: { mode: 'original' },
    font: {
      fontFiles: [FONT_FILE],
      loadSystemFonts: false,
      defaultFontFamily: 'Inter'
    }
  })
  const rendered = renderer.render()
  if (rendered.width !== WIDTH || rendered.height !== HEIGHT) {
    throw new Error(`unexpected OG image dimensions: ${rendered.width}x${rendered.height}`)
  }
  return rendered.asPng()
}

export function renderOgHtml(template, card, origin) {
  const pageUrl = new URL(`/${card.query}`, `${origin}/`).href
  const imageUrl = new URL(`/og.png${card.query}`, `${origin}/`).href
  let html = template

  const updateMeta = (attribute, name, value) => {
    const pattern = new RegExp(`(<meta\\s+${attribute}="${name}"\\s+content=")[^"]*(")`, 'i')
    let replaced = false
    html = html.replace(pattern, (_match, before, after) => {
      replaced = true
      return `${before}${escapeText(value)}${after}`
    })
    if (!replaced) throw new Error(`missing ${name} metadata in the built index`)
  }

  updateMeta('property', 'og:url', pageUrl)
  updateMeta('property', 'og:title', card.title)
  updateMeta('property', 'og:description', card.description)
  updateMeta('property', 'og:image', imageUrl)
  updateMeta('property', 'og:image:alt', card.imageAlt)
  updateMeta('name', 'twitter:title', card.title)
  updateMeta('name', 'twitter:description', card.description)
  updateMeta('name', 'twitter:image', imageUrl)
  return html
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      resolve(null)
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export function createOgService({
  build,
  ttlMs = CACHE_TTL_MS,
  timeoutMs = RESPONSE_TIMEOUT_MS,
  maxEntries = CACHE_LIMIT
}) {
  if (typeof build !== 'function') throw new TypeError('OG service requires a build function')
  const cache = new Map()

  return {
    async get(search) {
      const key = encodeEstimateSearch(decodeEstimateSearch(search))
      let entry = cache.get(key)
      if (entry && entry.expiresAt <= Date.now()) {
        cache.delete(key)
        entry = null
      }
      if (entry) {
        cache.delete(key)
        cache.set(key, entry)
        return withTimeout(entry.promise, timeoutMs)
      }

      const promise = Promise.resolve().then(() => build(key))
      entry = { promise, expiresAt: Date.now() + ttlMs }
      cache.set(key, entry)
      promise.catch(() => {
        if (cache.get(key) === entry) cache.delete(key)
      })
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value)
      return withTimeout(promise, timeoutMs)
    }
  }
}

export function queryStringFromUrl(url) {
  const separator = url.indexOf('?')
  return separator < 0 ? '' : url.slice(separator)
}

export function requestOrigin(req) {
  const configured = process.env.PUBLIC_URL
  if (configured) {
    const url = new URL(configured)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) {
      throw new Error('PUBLIC_URL must be an HTTP(S) origin without credentials, path, query, or fragment')
    }
    return url.origin
  }

  const forwardedProto = req.get('x-forwarded-proto')
  const protocol = (forwardedProto || req.protocol).split(',')[0].trim()
  const host = req.get('host')
  if (!host) throw new Error('request did not include a Host header')
  const url = new URL(`${protocol}://${host}`)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('request host did not produce a valid HTTP(S) origin')
  }
  return url.origin
}
