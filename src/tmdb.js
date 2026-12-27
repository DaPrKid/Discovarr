import { readBrandCache, writeBrandCache } from './brand-cache.js'
import { noteCacheHit, noteCacheMiss, registerCache } from './caches.js'
import { config } from './config.js'
import { getSetting } from './db.js'
import { MediaType } from './constants.js'
import { HttpError } from './http.js'

const IMAGE_BASE = 'https://image.tmdb.org/t/p'
const TIMEOUT_MS = 8000

export const IMAGE_SIZES = new Set(['w92', 'w154', 'w185', 'w200', 'w300', 'w342', 'w500', 'w780', 'h632', 'original'])

export function tmdbApiKey() {
  return getSetting('tmdb.apiKey') || config.tmdbApiKeyEnv || ''
}

export function tmdbConfigured() {
  return Boolean(tmdbApiKey())
}

export async function tmdbGet(path, params = {}) {
  const key = tmdbApiKey()
  if (!key) throw new HttpError(503, 'TMDB is not configured. Add an API key in settings.')

  // The chosen display language goes on every TMDB call unless the call names
  // one itself. English stays en-US, the locale TMDB documents.
  const locale = displayLocale()
  const requestParams = params.language === undefined && locale ? { language: locale, ...params } : params

  // config.tmdbBaseUrl is overridable so tests (and TMDB mirrors) can point the
  // client at another host without touching the call sites.
  const url = new URL(`${config.tmdbBaseUrl}${path}`)
  for (const [name, value] of Object.entries(requestParams)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value))
  }

  // v4 read tokens are JWTs; v3 keys go in the query string.
  const headers = { accept: 'application/json' }
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`
  else url.searchParams.set('api_key', key)

  let response
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    throw new HttpError(502, `TMDB request failed: ${error.message}`)
  }

  if (!response.ok) throw new HttpError(502, `TMDB responded with HTTP ${response.status}`)

  return response.json()
}

/** Maps the saved display language code to the locale TMDB expects. */
function displayLocale() {
  const code = String(getSetting('discover.displayLanguage') ?? 'en').trim().toLowerCase()
  const locales = {
    en: 'en-US',
    es: 'es-ES',
    fr: 'fr-FR',
    de: 'de-DE',
    it: 'it-IT',
    ja: 'ja-JP',
    ko: 'ko-KR',
    hi: 'hi-IN',
    pt: 'pt-PT',
    zh: 'zh-CN',
    sv: 'sv-SE',
    da: 'da-DK',
    no: 'nb-NO',
  }
  return locales[code] ?? 'en-US'
}

export function imageUrl(path, size = 'w342') {
  if (!path) return null
  return `${IMAGE_BASE}/${size}${path.startsWith('/') ? path : `/${path}`}`
}

/** Maps a TMDB payload onto our media shape. */
export function normalizeTmdbItem(raw, fallbackType = null) {
  const mediaType =
    raw.media_type === MediaType.TV || raw.media_type === MediaType.MOVIE ? raw.media_type : fallbackType
  if (mediaType !== MediaType.MOVIE && mediaType !== MediaType.TV) return null

  const isTv = mediaType === MediaType.TV

  return {
    tmdbId: raw.id,
    mediaType,
    title: isTv ? raw.name ?? raw.original_name ?? 'Untitled' : raw.title ?? raw.original_title ?? 'Untitled',
    overview: raw.overview ?? '',
    originalLanguage: String(raw.original_language ?? '').toLowerCase(),
    releaseDate: (isTv ? raw.first_air_date : raw.release_date) ?? null,
    genres: (raw.genres ?? []).map((genre) => genre.name ?? genre).filter(Boolean),
    runtime: isTv ? raw.episode_run_time?.[0] ?? null : raw.runtime ?? null,
    seasonsCount: isTv ? raw.number_of_seasons ?? null : null,
    posterPath: raw.poster_path ?? null,
    backdropPath: raw.backdrop_path ?? null,
    seasons: isTv
      ? (raw.seasons ?? [])
          .filter((season) => season.season_number > 0)
          .map((season) => ({
            seasonNumber: season.season_number,
            name: season.name ?? `Season ${season.season_number}`,
            episodes: season.episode_count ?? 0,
          }))
      : [],
  }
}

function normalizePage(data, fallbackPage) {
  return {
    items: [],
    page: Number(data.page) || Number(fallbackPage) || 1,
    totalPages: Math.min(Math.max(Number(data.total_pages) || 1, 1), 500),
    totalResults: Math.max(Number(data.total_results) || 0, 0),
  }
}

/** One page of TMDB search results, used by the Discover grid and suggestions. */
export async function searchPage(query, type = 'all', page = 1) {
  const path = type === MediaType.MOVIE || type === MediaType.TV ? `/search/${type}` : '/search/multi'
  const data = await tmdbGet(path, { query, include_adult: 'false', page })

  return {
    ...normalizePage(data, page),
    items: (data.results ?? [])
      .map((item) => normalizeTmdbItem(item, type === 'all' ? null : type))
      .filter(Boolean),
  }
}

export async function searchTmdb(query, type = 'all') {
  const { items } = await searchPage(query, type, 1)
  return items.slice(0, 30)
}

/** People (actors, directors and writers) that match a search word. */
export async function searchPeople(query) {
  const data = await tmdbGet('/search/person', { query, include_adult: 'false', page: 1 })
  return (data.results ?? [])
    .map((raw) => {
      const name = String(raw?.name ?? '').trim()
      if (!raw?.id || !name) return null
      const knownFor = (Array.isArray(raw.known_for) ? raw.known_for : [])
        .map((item) => item?.title ?? item?.name ?? '')
        .filter(Boolean)
        .slice(0, 2)
        .join(', ')
      return {
        id: Number(raw.id),
        name,
        profilePath: raw.profile_path ?? null,
        department: String(raw.known_for_department ?? ''),
        knownFor,
      }
    })
    .filter(Boolean)
    .slice(0, 6)
}

/** One page of trending titles. */
export async function trendingPage(type = 'all', page = 1) {
  const path =
    type === MediaType.MOVIE || type === MediaType.TV ? `/trending/${type}/week` : '/trending/all/week'
  const data = await tmdbGet(path, { page })

  return {
    ...normalizePage(data, page),
    items: (data.results ?? [])
      .map((item) => normalizeTmdbItem(item, type === 'all' ? null : type))
      .filter(Boolean),
  }
}

export async function trendingTmdb(type = 'all') {
  const { items } = await trendingPage(type, 1)
  return items.slice(0, 24)
}

export async function tmdbDetails(mediaType, tmdbId) {
  const raw = await tmdbGet(`/${mediaType}/${tmdbId}`)
  return normalizeTmdbItem(raw, mediaType)
}

// ---------------------------------------------------------------------------
// Browsing: networks, studios and genres
// ---------------------------------------------------------------------------

// TMDB ids for the networks and studios worth a shelf. A wrong id simply yields
// no titles on that shelf, which is why the shelf list is filtered below.
const NETWORKS = Object.freeze([
  // Premium and cable drama
  { id: 49, name: 'HBO' },
  { id: 67, name: 'Showtime' },
  { id: 318, name: 'Starz' },
  { id: 174, name: 'AMC' },
  { id: 88, name: 'FX' },
  { id: 2076, name: 'Paramount Network' },
  { id: 30, name: 'USA Network' },
  { id: 41, name: 'TNT' },
  { id: 68, name: 'TBS' },
  { id: 77, name: 'Syfy' },
  { id: 164, name: 'G4' },
  { id: 2101, name: 'TechTV' },
  { id: 1267, name: 'Freeform' },
  // Broadcast
  { id: 6, name: 'NBC' },
  { id: 16, name: 'CBS' },
  { id: 2, name: 'ABC' },
  { id: 19, name: 'Fox' },
  { id: 71, name: 'The CW' },
  { id: 14, name: 'PBS' },
  { id: 4, name: 'BBC One' },
  { id: 26, name: 'Channel 4' },
  // Comedy
  { id: 47, name: 'Comedy Central' },
  // Animation and kids, including the sister channels
  { id: 56, name: 'Cartoon Network' },
  { id: 80, name: 'Adult Swim' },
  { id: 523, name: 'Boomerang' },
  { id: 142, name: 'Toon Disney' },
  { id: 13, name: 'Nickelodeon' },
  { id: 259, name: 'Nick at Nite' },
  { id: 4734, name: 'TeenNick' },
  { id: 224, name: 'Nicktoons' },
  { id: 54, name: 'Disney Channel' },
  { id: 44, name: 'Disney XD' },
  { id: 281, name: 'Disney Junior' },
  // Music, youth and entertainment
  { id: 33, name: 'MTV' },
  { id: 17, name: 'MTV2' },
  { id: 158, name: 'VH1' },
  { id: 664, name: 'VH1 Classic' },
  { id: 62, name: 'Logo' },
  { id: 85, name: 'CMT' },
  { id: 24, name: 'BET' },
  { id: 397, name: 'TV Land' },
  { id: 76, name: 'E!' },
  // Factual
  { id: 43, name: 'National Geographic' },
  { id: 64, name: 'Discovery' },
  { id: 65, name: 'History' },
])

const STUDIOS = Object.freeze([
  { id: 420, name: 'Marvel Studios' },
  { id: 3, name: 'Pixar' },
  { id: 2, name: 'Walt Disney Pictures' },
  { id: 174, name: 'Warner Bros. Pictures' },
  { id: 33, name: 'Universal Pictures' },
  { id: 4, name: 'Paramount Pictures' },
  { id: 5, name: 'Columbia Pictures' },
  { id: 127928, name: '20th Century Studios' },
  { id: 41077, name: 'A24' },
  { id: 1632, name: 'Lionsgate' },
  { id: 10342, name: 'Studio Ghibli' },
  { id: 521, name: 'DreamWorks Pictures' },
  { id: 12, name: 'New Line Cinema' },
  { id: 8411, name: 'Metro-Goldwyn-Mayer' },
  { id: 10146, name: 'Focus Features' },
  { id: 559, name: 'TriStar Pictures' },
  { id: 14, name: 'Miramax' },
  { id: 1, name: 'Lucasfilm' },
])

/**
 * Content types that TMDB has no single genre for. Anime is a keyword, not a
 * genre, which is why it gets its own switch instead of being folded into
 * Animation. The rest are genres that read better as "type of show" than as a
 * genre, so they move into their own group in the rail.
 */
const CONTENT_TYPES = Object.freeze([
  { id: 'anime', name: 'Anime', keyword: 210024 },
  { id: 'animation', name: 'Animation', genre: 16 },
  { id: 'documentary', name: 'Documentary', genre: 99 },
  { id: 'reality', name: 'Reality', genre: 10764, tvOnly: true },
  { id: 'kids', name: 'Kids', genre: 10762, tvOnly: true },
  { id: 'talk', name: 'Talk show', genre: 10767, tvOnly: true },
])

/** Genre ids owned by the content-type switches, hidden from the genre list. */
export const TYPE_GENRE_IDS = new Set(CONTENT_TYPES.filter((type) => type.genre).map((type) => type.genre))

/** Names of every content switch, used to validate the query string. */
export const CONTENT_TYPE_IDS = new Set(CONTENT_TYPES.map((type) => type.id))

/** The content-type switches that make sense for one media type. */
export function contentTypeOptions(mediaType) {
  return CONTENT_TYPES.filter((type) => !type.tvOnly || mediaType === MediaType.TV).map((type) => ({
    id: type.id,
    name: type.name,
  }))
}

const browseCache = new Map()
const BROWSE_TTL_MS = 10 * 60 * 1000

registerCache('tmdb', 'The Movie Database API', {
  clear: () => browseCache.clear(),
  entries: () => [...browseCache.entries()].map(([key, entry]) => [key, entry.value]),
})

/** Browsing shelves change slowly; caching them keeps page loads quick. */
async function cachedJson(key, loader) {
  // The display language is added inside tmdbGet, so it belongs in the cache
  // key too; otherwise a language change would keep serving the old text.
  const cacheKey = `${displayLocale()}:${key}`
  const hit = browseCache.get(cacheKey)
  if (hit && Date.now() - hit.at < BROWSE_TTL_MS) {
    noteCacheHit('tmdb')
    return hit.value
  }

  noteCacheMiss('tmdb')
  const value = await loader()
  browseCache.set(cacheKey, { at: Date.now(), value })
  return value
}

/**
 * TMDB discover parameters for the three filters offered on browse pages.
 * "Recently released" only looks backwards and skips obscure entries, while
 * "Upcoming" only looks forwards.
 */
export function browseSort(mediaType, sort = 'popular') {
  const dateField = mediaType === MediaType.TV ? 'first_air_date' : 'primary_release_date'
  const today = new Date().toISOString().slice(0, 10)

  if (sort === 'new') {
    return { sort_by: `${dateField}.desc`, [`${dateField}.lte`]: today, 'vote_count.gte': '10' }
  }

  if (sort === 'upcoming') {
    return { sort_by: `${dateField}.asc`, [`${dateField}.gte`]: today }
  }

  if (sort === 'rating') {
    return { sort_by: 'vote_average.desc', 'vote_count.gte': '200' }
  }

  return { sort_by: 'popularity.desc' }
}

/**
 * TMDB discover parameters for the filter panel. Genres, networks and studios
 * combine with OR (a comma for genres, a pipe for the others), and the year
 * bounds override the date window implied by the chosen sort.
 */
export function discoverQuery(mediaType, filters = {}, sort = 'popular') {
  const isTv = mediaType === MediaType.TV
  const dateField = isTv ? 'first_air_date' : 'primary_release_date'
  const query = { ...browseSort(mediaType, sort) }
  const ids = (list) => (Array.isArray(list) ? list.map(String).filter((id) => /^\d+$/.test(id)) : [])

  // Content switches feed the same genre field, plus a keyword for anime.
  const genres = new Set(ids(filters.genres))
  const keywords = []
  for (const type of CONTENT_TYPES) {
    if (!(filters.kinds ?? []).includes(type.id)) continue
    if (type.tvOnly && !isTv) continue
    if (type.genre) genres.add(String(type.genre))
    if (type.keyword) keywords.push(String(type.keyword))
  }

  if (genres.size) query.with_genres = [...genres].join(',')
  if (keywords.length) query.with_keywords = keywords.join(',')

  // TMDB only accepts networks on television and companies on films, so a
  // stray filter for the wrong media type is dropped instead of sent.
  const networks = isTv ? ids(filters.networks) : []
  if (networks.length) query.with_networks = networks.join('|')

  const studios = isTv ? [] : ids(filters.studios)
  if (studios.length) query.with_companies = studios.join('|')

  // Streaming services are watch providers, not networks, and TMDB answers
  // "what is on Netflix here" from the provider ids plus the region.
  const providers = ids(filters.providers)
  if (providers.length) {
    query.with_watch_providers = providers.join('|')
    query.watch_region = watchRegion()
  }

  if (filters.from) query[`${dateField}.gte`] = `${filters.from}-01-01`
  if (filters.to) query[`${dateField}.lte`] = `${filters.to}-12-31`
  if (filters.rating) query['vote_average.gte'] = String(filters.rating)
  if (filters.votes) query['vote_count.gte'] = String(filters.votes)
  if (filters.language) query.with_original_language = filters.language

  // The saved discover region narrows films to releases in that region.
  const region = String(getSetting('discover.region') ?? '').trim().toUpperCase()
  if (!isTv && region && !query.region) query.region = region

  return query
}

/** The networks offered as toggles in the filter panel. */
export function networkOptions() {
  return NETWORKS.map((network) => ({ ...network }))
}

/** The studios offered as toggles in the filter panel. */
export function studioOptions() {
  return STUDIOS.map((studio) => ({ ...studio }))
}

/**
 * Streaming services, which TMDB keeps as watch providers rather than networks:
 * Netflix is provider 8 while ABC is network 2. A provider filter searches what
 * is actually available to stream in the configured region, where the network
 * row would only find the shows that service produced.
 *
 * This is the printed shortlist; the rest of the region's services are found by
 * searching TMDB's full provider list. The list itself is kept under
 * `/data/brands`, so a restart while TMDB is down still names services from the
 * region's own list instead of these ids.
 */
const WATCH_PROVIDERS = Object.freeze([
  { id: 8, name: 'Netflix' },
  { id: 9, name: 'Amazon Prime Video' },
  { id: 337, name: 'Disney Plus' },
  { id: 1899, name: 'Max' },
  { id: 15, name: 'Hulu' },
  { id: 350, name: 'Apple TV Plus' },
  { id: 531, name: 'Paramount Plus' },
  { id: 386, name: 'Peacock Premium' },
  { id: 283, name: 'Crunchyroll' },
  { id: 73, name: 'Tubi TV' },
  { id: 300, name: 'Pluto TV' },
  { id: 99, name: 'Shudder' },
  { id: 613, name: 'Freevee' },
  { id: 11, name: 'MUBI' },
  { id: 151, name: 'BritBox' },
  { id: 526, name: 'AMC Plus' },
  { id: 258, name: 'The Criterion Channel' },
  { id: 87, name: 'Acorn TV' },
])

/**
 * The services printed in the panel. TMDB has an order of its own for the
 * region, with the household names first, so the shortlist follows that list
 * instead of ids baked into the app that only cover the ones somebody thought
 * of. The built-in list above is only the answer when TMDB cannot be reached.
 */
export async function providerChoices(limit = 24) {
  return (await streamingProviders()).slice(0, limit)
}

/**
 * The region's services as they are known right now, without waiting for TMDB:
 * the settings page prints its checkboxes from this, so opening it never blocks
 * on the provider catalogue. Falls back to the built-in shortlist on a fresh
 * install, before the first browse page has filled the cache.
 */
export function cachedProviderChoices(limit = 40) {
  const items =
    providerCache?.items ??
    readBrandCache(providerCacheName(watchRegion()))?.items ??
    providerOptions()

  return items.slice(0, limit).map((service) => ({ ...service }))
}

// Refreshed daily, on disk as well as in memory: TMDB adds services by the day,
// and a list that is a day old is still worth far more than built-in ids when
// the next start cannot reach TMDB at all.
const PROVIDER_TTL_MS = 24 * 60 * 60 * 1000
let providerCache = null
/** The last failed lookup, so an outage is not two requests per page load. */
let providerAttempt = 0

/** One file per region, so changing the region does not read another's list. */
function providerCacheName(region) {
  return `providers-${region}`
}

/** The streaming services printed before anyone searches. */
export function providerOptions() {
  return WATCH_PROVIDERS.map((provider) => ({ ...provider }))
}

/**
 * Every streaming service TMDB lists for the region, in its own display order.
 * The film and series lists are merged because a service that only carries one
 * of them is still a service worth filtering by.
 */
export async function streamingProviders() {
  if (providerCache && Date.now() - providerCache.at < PROVIDER_TTL_MS) return providerCache.items

  const region = watchRegion()
  const stored = readBrandCache(providerCacheName(region))
  if (stored && Date.now() - Date.parse(stored.fetchedAt) < PROVIDER_TTL_MS) {
    providerCache = { at: Date.now(), items: stored.items }
    return providerCache.items
  }

  // A restart with TMDB down answers from yesterday's list rather than
  // relabelling every service with a built-in id, so the file is used even when
  // it is past its refresh window.
  const useStored = () => {
    if (!stored) return null
    providerCache = { at: Date.now(), items: stored.items }
    return stored.items
  }

  if (Date.now() - providerAttempt < BROWSE_TTL_MS) return useStored() ?? providerCache?.items ?? providerOptions()
  providerAttempt = Date.now()

  try {
    const [films, series] = await Promise.all([
      tmdbGet('/watch/providers/movie', { watch_region: region, language: 'en-US' }),
      tmdbGet('/watch/providers/tv', { watch_region: region, language: 'en-US' }),
    ])

    const byId = new Map()
    for (const row of [...(films.results ?? []), ...(series.results ?? [])]) {
      const id = Number(row.provider_id)
      const name = String(row.provider_name ?? '').trim()
      if (!Number.isFinite(id) || !name) continue

      const priority = Number(row.display_priorities?.[region] ?? row.display_priority ?? 999)
      const known = byId.get(id)
      byId.set(id, { id, name, priority: known ? Math.min(priority, known.priority) : priority })
    }

    const items = [...byId.values()]
      .sort((left, right) => left.priority - right.priority || left.name.localeCompare(right.name))
      .map(({ id, name }) => ({ id, name }))

    if (!items.length) return useStored() ?? providerCache?.items ?? providerOptions()

    writeBrandCache(providerCacheName(region), items, { region })
    providerCache = { at: Date.now(), items }
    return items
  } catch {
    return useStored() ?? providerCache?.items ?? providerOptions()
  }
}

/** One paged slice of /discover for a network, studio or genre. */
export async function discoverPage(mediaType, params = {}, { page = 1, sort = 'popular' } = {}) {
  const query = {
    include_adult: 'false',
    page: Math.max(1, Number(page) || 1),
    ...browseSort(mediaType, sort),
    ...params,
  }
  const data = await cachedJson(`discover:${mediaType}:${JSON.stringify(query)}`, () =>
    tmdbGet(`/discover/${mediaType}`, query)
  )

  return {
    ...normalizePage(data, query.page),
    items: (data.results ?? []).map((item) => normalizeTmdbItem(item, mediaType)).filter(Boolean),
  }
}

/** Titles for one network, studio or genre through the discover endpoint. */
export async function discoverTitles(mediaType, params = {}, limit = 24) {
  const { items } = await discoverPage(mediaType, params, { page: 1 })
  return items.slice(0, limit)
}

async function logoPathFor(kind, id) {
  return cachedJson(`${kind}-logo:${id}`, async () => {
    try {
      const data = await tmdbGet(`/${kind}/${id}`)
      return data.logo_path ?? null
    } catch {
      return null
    }
  })
}

export async function networkWithLogo(network) {
  return { ...network, logoPath: await logoPathFor('network', network.id) }
}

export async function studioWithLogo(studio) {
  return { ...studio, logoPath: await logoPathFor('company', studio.id) }
}

export async function genreList(mediaType) {
  const data = await cachedJson(`genres:${mediaType}`, () => tmdbGet(`/genre/${mediaType}/list`))
  return (data.genres ?? []).map((genre) => ({ id: genre.id, name: genre.name })).filter((genre) => genre.id)
}

/**
 * Recommendations seeded by the titles a user already asked for. Falls back to
 * popular titles for a brand new account, so the page is never empty.
 */
/**
 * Films and series with a release date in the next `days`, oldest first, so a
 * calendar can show what is actually coming rather than TMDB's popularity.
 */
export async function upcomingTitles({ days = 45, limit = 30, from: fromDate = null, until: untilDate = null } = {}) {
  const iso = (date) => date.toISOString().slice(0, 10)
  // An explicit window (a calendar month) wins over the rolling `days` default.
  const from = fromDate ?? iso(new Date())
  const until = untilDate ?? iso(new Date(Date.now() + days * 24 * 60 * 60 * 1000))

  const [movies, shows] = await Promise.all([
    tmdbGet('/discover/movie', {
      'primary_release_date.gte': from,
      'primary_release_date.lte': until,
      sort_by: 'primary_release_date.asc',
      include_adult: 'false',
    }),
    tmdbGet('/discover/tv', {
      'first_air_date.gte': from,
      'first_air_date.lte': until,
      sort_by: 'first_air_date.asc',
      include_adult: 'false',
    }),
  ])

  const items = [
    ...(movies.results ?? []).filter((raw) => raw.release_date).map((raw) => normalizeTmdbItem(raw, MediaType.MOVIE)),
    ...(shows.results ?? []).filter((raw) => raw.first_air_date).map((raw) => normalizeTmdbItem(raw, MediaType.TV)),
  ].filter(Boolean)

  return items
    .sort((a, b) => String(a.releaseDate ?? '').localeCompare(String(b.releaseDate ?? '')))
    .slice(0, limit)
}

export async function recommendedTitles(seeds = [], limit = 30) {
  const lists = await Promise.all(
    seeds.slice(0, 3).map(async (seed) => {
      const data = await cachedJson(`recommendations:${seed.mediaType}:${seed.tmdbId}`, () =>
        tmdbGet(`/${seed.mediaType}/${seed.tmdbId}/recommendations`)
      )
      return (data.results ?? []).map((item) => normalizeTmdbItem(item, seed.mediaType)).filter(Boolean)
    })
  )

  const seen = new Set()
  const merged = []

  for (const item of lists.flat()) {
    const key = `${item.mediaType}:${item.tmdbId}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }

  if (merged.length > 0) return merged.slice(0, limit)

  const [movies, series] = await Promise.all([
    discoverTitles(MediaType.MOVIE, {}, Math.ceil(limit / 2)),
    discoverTitles(MediaType.TV, {}, Math.ceil(limit / 2)),
  ])

  const mixed = []
  for (let index = 0; index < Math.max(movies.length, series.length); index += 1) {
    if (movies[index]) mixed.push(movies[index])
    if (series[index]) mixed.push(series[index])
  }

  return mixed.slice(0, limit)
}

/** Region used for the "where to watch" block, set on the settings page. */
export function watchRegion() {
  return String(getSetting('tmdb.region') ?? 'US').trim().toUpperCase() || 'US'
}

function providerGroup(list) {
  return (list ?? []).slice(0, 8).map((provider) => ({
    id: provider.provider_id,
    name: provider.provider_name,
    logoPath: provider.logo_path ?? null,
  }))
}

/** Credits, ratings and streaming availability for the title page. */
export function normalizeTmdbDetails(raw, mediaType) {
  const base = normalizeTmdbItem(raw, mediaType)
  if (!base) return null

  const region = watchRegion()
  const availability = raw['watch/providers']?.results?.[region] ?? null
  const creators = (raw.created_by ?? []).map((person) => person.name).filter(Boolean)
  const directors = (raw.credits?.crew ?? [])
    .filter((member) => member.job === 'Director')
    .map((member) => member.name)
    .filter(Boolean)

  return {
    ...base,
    tagline: raw.tagline ?? '',
    rating: raw.vote_average ? Math.round(raw.vote_average * 10) / 10 : null,
    votes: raw.vote_count ?? 0,
    releaseStatus: raw.status ?? null,
    originalTitle: raw.original_title ?? raw.original_name ?? null,
    totalSeasons: mediaType === MediaType.TV ? raw.number_of_seasons ?? null : null,
    totalEpisodes: mediaType === MediaType.TV ? raw.number_of_episodes ?? null : null,
    lastAirDate: raw.last_air_date ?? null,
    // Movies that belong to a series of films carry the collection id, which the
    // title page turns into a "rest of the collection" panel.
    collection:
      mediaType === MediaType.MOVIE && raw.belongs_to_collection
        ? {
            id: raw.belongs_to_collection.id,
            name: raw.belongs_to_collection.name ?? 'Collection',
            posterPath: raw.belongs_to_collection.poster_path ?? null,
          }
        : null,
    networks: (raw.networks ?? []).map((network) => network.name).filter(Boolean),
    creators: mediaType === MediaType.TV ? creators : [],
    directors: mediaType === MediaType.MOVIE ? directors : [],
    cast: (raw.credits?.cast ?? []).slice(0, 12).map((member) => ({
      id: member.id,
      name: member.name,
      character: member.character ?? '',
      profilePath: member.profile_path ?? null,
    })),
    watch: {
      region,
      link: availability?.link ?? null,
      flatrate: providerGroup(availability?.flatrate),
      free: providerGroup(availability?.free),
      rent: providerGroup(availability?.rent),
      buy: providerGroup(availability?.buy),
    },
  }
}

/** Full detail payload for one title, including cast and availability. */
export async function titleDetails(mediaType, tmdbId) {
  const raw = await tmdbGet(`/${mediaType}/${tmdbId}`, { append_to_response: 'credits,watch/providers' })
  return withCastArtwork(normalizeTmdbDetails(raw, mediaType), Number(tmdbId))
}

// ---------------------------------------------------------------------------
// Title page extras: cast artwork, episodes and film collections
// ---------------------------------------------------------------------------

/**
 * An image from one of a person's titles. Cast tiles fall back to one of these
 * when TMDB has no headshot, so a cast row never shows a wall of initials.
 * The pick is stable for a given title and person but differs between people.
 */
export async function castArtwork(personId, seed = 0) {
  const images = await cachedJson(`person-art:${personId}`, async () => {
    const data = await tmdbGet(`/person/${personId}/combined_credits`)
    return (data.cast ?? []).map((credit) => credit.backdrop_path ?? credit.poster_path).filter(Boolean)
  }).catch(() => [])

  if (images.length === 0) return null
  return images[Math.abs(Number(seed) || 0) % images.length]
}

/** Fills in artwork for cast members TMDB has no headshot for. */
async function withCastArtwork(details, seed = 0) {
  if (!details?.cast?.length) return details

  let lookups = 0
  const cast = await Promise.all(
    details.cast.map(async (member, index) => {
      if (member.profilePath || lookups >= 6) return member
      lookups += 1
      const artworkPath = await castArtwork(member.id, seed * 7 + index)
      return artworkPath ? { ...member, artworkPath } : member
    })
  )

  return { ...details, cast }
}

/** One season of episodes, for the lazy-loaded season lists on a series page. */
export async function seasonDetails(tmdbId, seasonNumber) {
  const season = Number(seasonNumber)
  return cachedJson(`season:${Number(tmdbId)}:${season}`, async () => {
    const raw = await tmdbGet(`/tv/${Number(tmdbId)}/season/${season}`)
    return {
      name: raw.name ?? `Season ${season}`,
      overview: raw.overview ?? '',
      airDate: raw.air_date ?? null,
      episodes: (raw.episodes ?? []).map((episode) => ({
        number: episode.episode_number,
        name: episode.name ?? `Episode ${episode.episode_number}`,
        overview: episode.overview ?? '',
        airDate: episode.air_date ?? null,
        runtime: episode.runtime ?? null,
      })),
    }
  })
}

/** Every film in a TMDB collection, oldest first. */
export async function collectionDetails(id) {
  return cachedJson(`collection:${Number(id)}`, async () => {
    const raw = await tmdbGet(`/collection/${Number(id)}`)
    return {
      id: raw.id,
      name: raw.name ?? 'Collection',
      overview: raw.overview ?? '',
      posterPath: raw.poster_path ?? null,
      backdropPath: raw.backdrop_path ?? null,
      parts: (raw.parts ?? [])
        .filter((part) => part.id)
        .map((part) => ({
          tmdbId: part.id,
          title: part.title ?? 'Untitled',
          releaseDate: part.release_date ?? null,
          posterPath: part.poster_path ?? null,
          rating: part.vote_average ? Math.round(part.vote_average * 10) / 10 : null,
        }))
        .sort((left, right) => String(left.releaseDate ?? '').localeCompare(String(right.releaseDate ?? ''))),
    }
  })
}

/**
 * Whether one film belongs to a collection, for the "collections only" filter.
 * The answer is cached with the rest of the browse payloads, so a page of
 * results costs one round of lookups and nothing after that.
 */
export async function movieCollectionId(tmdbId) {
  try {
    return await cachedJson(`movie-collection:${Number(tmdbId)}`, async () => {
      const raw = await tmdbGet(`/movie/${Number(tmdbId)}`, {})
      return raw.belongs_to_collection?.id ? Number(raw.belongs_to_collection.id) : null
    })
  } catch {
    return null
  }
}

/**
 * The collections a page of films belongs to, in the order the films appear.
 * The filter shows the collections themselves, so a page of franchises reads as
 * a wall of sets rather than one card per film.
 */
export async function collectionsFor(items) {
  const ids = []

  // Small batches keep the request burst under TMDB's rate limit on a cold cache.
  for (let index = 0; index < items.length; index += 6) {
    const slice = items.slice(index, index + 6)
    const found = await Promise.all(slice.map((item) => movieCollectionId(item.tmdbId)))
    for (const id of found) if (id && !ids.includes(id)) ids.push(id)
  }

  const collections = []
  for (const id of ids) {
    try {
      collections.push(await collectionDetails(id))
    } catch {
      // A collection TMDB will not describe is left out rather than failing the page.
    }
  }

  return collections
}

/**
 * The best YouTube trailer for a title, or null. A missing or broken video list
 * must never break the page, so failures are swallowed.
 */
export async function trailerFor(mediaType, tmdbId) {
  try {
    const data = await cachedJson(`videos:${mediaType}:${tmdbId}`, () =>
      tmdbGet(`/${mediaType}/${tmdbId}/videos`, {})
    )
    const videos = Array.isArray(data.results) ? data.results : []
    const pick =
      videos.find((video) => video.site === 'YouTube' && video.type === 'Trailer') ??
      videos.find((video) => video.site === 'YouTube')

    if (!pick?.key) return null
    return { key: pick.key, name: pick.name ?? 'Trailer', url: `https://www.youtube.com/watch?v=${pick.key}` }
  } catch {
    return null
  }
}

/** Everything one person page needs: biography plus every credited title. */
export async function personDetails(id, { fresh = false } = {}) {
  const load = () => tmdbGet(`/person/${id}`, { append_to_response: 'combined_credits' })
  const raw = fresh ? await load() : await cachedJson(`person:${id}`, load)

  const seen = new Set()
  const credits = []

  for (const credit of raw.combined_credits?.cast ?? []) {
    const mediaType =
      credit.media_type === MediaType.TV || credit.media_type === MediaType.MOVIE ? credit.media_type : null
    if (!mediaType) continue
    const item = normalizeTmdbItem(credit, mediaType)
    if (!item) continue
    const key = `${item.mediaType}:${item.tmdbId}`
    if (seen.has(key)) continue
    seen.add(key)
    credits.push({ ...item, character: credit.character ?? '' })
  }

  credits.sort((left, right) => String(right.releaseDate ?? '').localeCompare(String(left.releaseDate ?? '')))

  return {
    id: raw.id,
    name: raw.name ?? 'Unknown',
    biography: raw.biography ?? '',
    birthday: raw.birthday ?? null,
    deathday: raw.deathday ?? null,
    placeOfBirth: raw.place_of_birth ?? null,
    knownFor: raw.known_for_department ?? null,
    profilePath: raw.profile_path ?? null,
    credits,
  }
}
