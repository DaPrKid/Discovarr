import { noteCacheHit, noteCacheMiss, registerCache } from './caches.js'
import { config } from './config.js'
import { MediaType } from './constants.js'
import { getSetting, listMedia } from './db.js'
import { providerOptions, streamingProviders, watchRegion } from './tmdb.js'

/**
 * Playing a title on a service the household already pays for.
 *
 * TMDB says which services carry a title in the region, but it answers with one
 * JustWatch page for all of them, so it cannot say what that title's Netflix or
 * Disney+ URL is. JustWatch's own catalogue can: every offer carries the
 * provider's link to that exact title, which is the same data TMDB's
 * "where to watch" panel is built from. Those links are what the play buttons
 * open, so a click lands on the title itself rather than a search box.
 *
 * The lookup is per title and remembered, because a browse grid of twenty
 * posters would otherwise be twenty requests.
 */

// JustWatch adds services and drops them through the day; a day-old answer is
// still the same link for a title that has not moved.
const OFFER_TTL_MS = 24 * 60 * 60 * 1000
// A title JustWatch could not answer for is not retried on every page load.
const ERROR_TTL_MS = 10 * 60 * 1000
const CACHE_LIMIT = 500
// A title page waits for this and no longer. The dependency is a convenience:
// when it is slow or down the page still renders, just without the buttons.
const TIMEOUT_MS = 2000
// How long a grid waits in total for its card badges, and how many lookups run
// at once. Cards are a preview, so the budget is shorter than a title page's.
const CARD_BUDGET_MS = 1500
const CARD_CONCURRENCY = 5

const OFFERS_QUERY = `query ($country: Country!, $language: Language!, $search: String!) {
  popularTitles(country: $country, filter: { searchQuery: $search }, first: 5, sortBy: POPULAR) {
    edges {
      node {
        ... on MovieOrShow {
          content(country: $country, language: $language) {
            externalIds { tmdbId }
          }
          offers(country: $country, platform: WEB) {
            monetizationType
            standardWebURL
            package { clearName }
          }
        }
      }
    }
  }
}`

// A subscription, not a rental: the household already pays for these, so the
// button is "play" rather than "go and buy it".
const SUBSCRIPTION_TYPES = new Set(['FLATRATE', 'FREE', 'ADS'])

/** "Netflix", "netflix", "Netflix Standard with Ads" — one service. */
function normalizeName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\+/g, ' plus ')
    .replace(/\bwith ads\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function nameTokens(value) {
  return new Set(normalizeName(value).split(' ').filter(Boolean))
}

/**
 * Whether a JustWatch package is the service the household ticked. The names
 * are close but not identical — TMDB says "Apple TV Plus", JustWatch "Apple
 * TV+", and a cheaper tier appends "with ads" — so one name matching every word
 * of the other counts, while two different names do not.
 */
function sameService(left, right) {
  const a = nameTokens(left)
  const b = nameTokens(right)
  if (!a.size || !b.size) return false

  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  return [...smaller].every((token) => larger.has(token))
}

/** The provider ids ticked on the settings page, in the order they were ticked. */
export function serviceIds() {
  return [
    ...new Set(
      String(getSetting('tmdb.services') ?? '')
        .split(',')
        .map((id) => Number(id.trim()))
        .filter((id) => Number.isInteger(id) && id > 0)
    ),
  ]
}

/**
 * The ticked services with the names TMDB knows them by, so a button says
 * "Disney Plus" rather than an id, and a service that has left the region is
 * dropped instead of shown as a number.
 */
export async function myServices() {
  const ids = serviceIds()
  if (!ids.length) return []

  const known = await streamingProviders().catch(() => providerOptions())
  const names = new Map(known.map((service) => [Number(service.id), service.name]))

  return ids
    .map((id) => ({ id, name: names.get(id) ?? null }))
    .filter((service) => Boolean(service.name))
}

const offersCache = new Map()
// One lookup per title at a time: a grid, a title page and the warmup job can
// ask for the same title without sending the same request twice.
const inFlight = new Map()

registerCache('play-links', 'Play links (JustWatch)', {
  clear: () => offersCache.clear(),
  entries: () => [...offersCache.entries()].map(([key, entry]) => [key, entry.offers]),
})

/** The last lookup, for the diagnostics page: a broken dependency is visible. */
let lastLookup = null

/** One key per title, shared with the pages that ask for its cards. */
export function cardKey(mediaType, tmdbId) {
  return `${mediaType}:${tmdbId}`
}

/** What the Tasks tab reports about the streaming play links. */
export function watchState() {
  const entries = [...offersCache.values()]

  return {
    services: serviceIds().length,
    endpoint: config.justwatchUrl,
    timeoutMs: TIMEOUT_MS,
    cachedTitles: entries.filter((entry) => !entry.failed).length,
    failedTitles: entries.filter((entry) => entry.failed).length,
    lastLookup,
  }
}

function remember(key, entry) {
  offersCache.delete(key)
  offersCache.set(key, entry)
  while (offersCache.size > CACHE_LIMIT) offersCache.delete(offersCache.keys().next().value)
}

/** Subscription offers for one title, keyed by package name. */
async function fetchOffers(tmdbId, title) {
  const response = await fetch(config.justwatchUrl, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'Discovarr (self-hosted media manager)',
    },
    body: JSON.stringify({
      query: OFFERS_QUERY,
      variables: { country: watchRegion(), language: 'en', search: String(title ?? '') },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

  if (!response.ok) throw new Error(`JustWatch responded with HTTP ${response.status}`)

  const payload = await response.json()
  const edges = payload?.data?.popularTitles?.edges ?? []
  // Matched on the TMDB id, not the title: a remake or a same-named film must
  // not hand back another title's link.
  const node = edges
    .map((edge) => edge?.node)
    .find((candidate) => String(candidate?.content?.externalIds?.tmdbId ?? '') === String(tmdbId))

  if (!node) return []

  const offers = []
  const seen = new Set()

  for (const offer of node.offers ?? []) {
    const name = String(offer?.package?.clearName ?? '').trim()
    const url = String(offer?.standardWebURL ?? '').trim()
    const kind = String(offer?.monetizationType ?? '')

    if (!name || !url) continue
    if (!SUBSCRIPTION_TYPES.has(kind)) continue
    // The link is rendered as an href, so anything that is not a web address is
    // dropped rather than trusted to be one.
    if (!/^https?:\/\//i.test(url)) continue

    const key = normalizeName(name)
    if (seen.has(key)) continue
    seen.add(key)
    offers.push({ name, url })
  }

  return offers
}

async function titleOffers(tmdbId, title, { retryFailed = false } = {}) {
  const key = `${watchRegion()}:${tmdbId}`
  const cached = offersCache.get(key)
  const age = cached ? Date.now() - cached.at : Infinity
  const fresh = cached && age < (cached.failed ? ERROR_TTL_MS : OFFER_TTL_MS)
  if (fresh && !(retryFailed && cached.failed)) {
    noteCacheHit('play-links')
    return cached.offers
  }

  if (inFlight.has(key)) return inFlight.get(key)

  const pending = (async () => {
    noteCacheMiss('play-links')
    let offers = null
    let failure = null
    try {
      offers = await fetchOffers(Number(tmdbId), title)
    } catch (error) {
      offers = null
      failure =
        error?.name === 'TimeoutError' || error?.name === 'AbortError'
          ? `no answer within ${TIMEOUT_MS} ms`
          : String(error?.message ?? error)
    }

    lastLookup = { at: new Date().toISOString(), ok: !failure, detail: failure }

    const entry = offers ? { at: Date.now(), offers, failed: false } : { at: Date.now(), offers: [], failed: true }
    remember(key, entry)
    return entry.offers
  })()

  inFlight.set(key, pending)
  try {
    return await pending
  } finally {
    inFlight.delete(key)
  }
}

/**
 * One play link per service the household has that carries this title. Empty
 * when no services are ticked, so an install that has not asked for this pays
 * nothing for it.
 */
export async function serviceLinks({ tmdbId, title, retryFailed = false }) {
  const services = await myServices()
  if (!services.length) return []

  const offers = await titleOffers(Number(tmdbId), title, { retryFailed })
  if (!offers.length) return []

  const links = []
  for (const service of services) {
    const offer = offers.find((candidate) => sameService(candidate.name, service.name))
    if (offer) links.push({ id: service.id, name: service.name, url: offer.url, package: offer.name })
  }

  return links
}

/**
 * The same links for a grid of cards: resolved in parallel, under one short
 * budget, so a slow service never holds up the page. A title that is not
 * answered in time simply has no badge until a later page has it cached, and
 * the per-title cache is what makes the second visit complete.
 */
export async function cardLinks(items, { budgetMs = CARD_BUDGET_MS, concurrency = CARD_CONCURRENCY } = {}) {
  const result = new Map()
  const queue = (items ?? []).filter((item) => item?.tmdbId && item?.mediaType)
  if (!queue.length || !serviceIds().length) return result

  const deadline = Date.now() + budgetMs

  const worker = async () => {
    while (queue.length) {
      const item = queue.shift()
      const remaining = deadline - Date.now()
      if (remaining <= 0) return

      let timer
      try {
        // The race is what keeps a slow lookup inside the budget: the request
        // keeps running and fills the cache for the next page, but the card
        // does not wait for it.
        const links = await Promise.race([
          serviceLinks({ tmdbId: item.tmdbId, title: item.title }),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), remaining)
          }),
        ])
        if (links) result.set(cardKey(item.mediaType, item.tmdbId), links)
      } catch {
        // A card without a badge is the whole failure mode here.
      } finally {
        clearTimeout(timer)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
  return result
}

/**
 * Background job: fetch play links for recent titles that are missing or whose
 * last answer failed, so the next browse page already has them cached. Only a
 * small batch runs at once so a large library does not hammer JustWatch.
 */
export async function warmWatchLinks({ limit = 24, concurrency = 3 } = {}) {
  const services = await myServices()
  if (!services.length) return { ok: true, detail: 'No streaming services are ticked' }

  const titles = listMedia({})
    .filter((item) => (item.mediaType === MediaType.MOVIE || item.mediaType === MediaType.TV) && item.tmdbId)
    .slice(0, Math.max(1, Number(limit) || 24))

  let checked = 0
  const queue = [...titles]
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift()
      const key = `${watchRegion()}:${item.tmdbId}`
      const cached = offersCache.get(key)
      if (cached && !cached.failed && Date.now() - cached.at < OFFER_TTL_MS) continue
      try {
        await serviceLinks({ tmdbId: item.tmdbId, title: item.title, retryFailed: true })
      } catch {
        // titleOffers records the failure in the cache; keep the batch moving.
      }
      checked += 1
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
  const entries = [...offersCache.values()]
  const failed = entries.filter((entry) => entry.failed).length
  const cached = entries.filter((entry) => !entry.failed && entry.offers.length > 0).length

  return {
    ok: failed === 0,
    detail: `Checked ${checked} title(s), ${cached} with play links${failed ? `, ${failed} unanswered` : ''}`,
  }
}
