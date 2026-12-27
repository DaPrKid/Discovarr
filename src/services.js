import { noteCacheHit, noteCacheMiss, registerCache } from './caches.js'
import { MediaStatus, MediaType } from './constants.js'
import { getSetting, saveSettings } from './db.js'

const LABELS = { sonarr: 'Sonarr', radarr: 'Radarr', readarr: 'Readarr' }
const TIMEOUT_MS = 8000

/** \"1|HD-1080p\" lines from older installs turned back into profiles. */
function parseLegacyProfiles(value) {
  return String(value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, name = ''] = line.split('|')
      return { id: Number(id), name }
    })
    .filter((profile) => Number.isInteger(profile.id))
}

/** A stored profile: a label, the *arr quality profile and a root folder. */
function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return null

  const profileId = Number(raw.profileId)
  if (!Number.isInteger(profileId) || profileId <= 0) return null

  const profileName = String(raw.profileName ?? raw.profile_name ?? raw.name ?? '').trim()
  const name = String(raw.name ?? profileName).trim() || `Profile ${profileId}`

  return {
    name,
    profileId,
    profileName: profileName || name,
    rootFolder: String(raw.rootFolder ?? raw.root_folder ?? '').trim(),
    isDefault: raw.isDefault === true || raw.is_default === true,
    enabled: raw.enabled !== false,
  }
}

function parseStoredProfiles(value) {
  try {
    const parsed = JSON.parse(String(value ?? '[]'))
    if (!Array.isArray(parsed)) return []
    return parsed.map(normalizeProfile).filter(Boolean)
  } catch {
    return []
  }
}

/** Exactly one profile is the default; the first wins if none was marked. */
function withSingleDefault(profiles) {
  let seen = false
  return profiles.map((profile) => {
    if (profile.isDefault && !seen) {
      seen = true
      return profile
    }
    return { ...profile, isDefault: false }
  })
}

function listProfiles(kind, summary) {
  const stored = withSingleDefault(parseStoredProfiles(getSetting(`services.${kind}.profiles`)))
  if (stored.length > 0) {
    if (!stored.some((profile) => profile.isDefault)) stored[0] = { ...stored[0], isDefault: true }
    return stored
  }

  // Databases from before named profiles: the single default plus the extra
  // profiles the administrator ticked.
  const profiles = []
  if (summary.qualityProfileId) {
    const id = Number(summary.qualityProfileId)
    profiles.push({
      name: summary.qualityProfileName || `Profile ${id}`,
      profileId: id,
      profileName: summary.qualityProfileName || `Profile ${id}`,
      rootFolder: summary.rootFolder || '',
      isDefault: true,
      enabled: true,
    })
  }

  for (const extra of summary.extraProfiles) {
    profiles.push({
      name: extra.name || `Profile ${extra.id}`,
      profileId: extra.id,
      profileName: extra.name || `Profile ${extra.id}`,
      rootFolder: summary.rootFolder || '',
      isDefault: false,
      enabled: true,
    })
  }

  return withSingleDefault(profiles)
}

export function serviceSummary(kind) {
  const enabled = getSetting(`services.${kind}.enabled`) === 'true'
  const url = getSetting(`services.${kind}.url`)
  const apiKey = getSetting(`services.${kind}.apiKey`)

  const summary = {
    enabled,
    url,
    configured: Boolean(url && apiKey),
    rootFolder: getSetting(`services.${kind}.rootFolder`),
    qualityProfileId: getSetting(`services.${kind}.qualityProfileId`),
    qualityProfileName: getSetting(`services.${kind}.qualityProfileName`),
    extraProfiles: parseLegacyProfiles(getSetting(`services.${kind}.qualityProfiles`)),
  }

  summary.profiles = listProfiles(kind, summary)
  return summary
}

/** The named profiles, the default first. */
export function serviceProfiles(kind) {
  return serviceSummary(kind).profiles
}

/** Only the profiles whose toggle is on, for request forms and dispatch. */
export function activeServiceProfiles(kind) {
  return serviceProfiles(kind).filter((profile) => profile.enabled !== false)
}

/**
 * Writes the profile list and mirrors the default into the older
 * single-profile settings, so the API and any older page keep agreeing.
 */
export function saveServiceProfiles(kind, profiles) {
  const list = withSingleDefault(profiles.map(normalizeProfile).filter(Boolean))
  if (list.length > 0 && !list.some((profile) => profile.isDefault)) list[0] = { ...list[0], isDefault: true }

  const fallback = list.find((profile) => profile.isDefault) ?? list[0] ?? null
  const entries = {
    [`services.${kind}.profiles`]: JSON.stringify(list),
    [`services.${kind}.qualityProfiles`]: list
      .filter((profile) => !profile.isDefault)
      .map((profile) => `${profile.profileId}|${profile.profileName}`)
      .join('\n'),
    [`services.${kind}.rootFolder`]: fallback?.rootFolder ?? '',
    [`services.${kind}.qualityProfileId`]: fallback ? String(fallback.profileId) : '',
    [`services.${kind}.qualityProfileName`]: fallback?.profileName ?? '',
  }

  saveSettings(entries)
  return list
}

/** The profile a request should use, falling back to the default. */
export function resolveProfile(kind, { id = null, name = null } = {}) {
  const profiles = activeServiceProfiles(kind)
  if (profiles.length === 0) return null

  const byName = name ? profiles.find((profile) => profile.name === String(name)) : null
  if (byName) return byName

  if (id !== null && id !== undefined && String(id) !== '') {
    const byId = profiles.find((profile) => String(profile.profileId) === String(id))
    if (byId) return byId
  }

  return profiles.find((profile) => profile.isDefault) ?? profiles[0]
}

/** The profile at a position in the list shown on the request form. */
export function profileAt(kind, index) {
  const position = Number(index)
  if (!Number.isInteger(position) || position < 0) return null
  return activeServiceProfiles(kind)[position] ?? null
}

/** Library paths or media types selected for one service's sync. */
function selectedLibraries(kind) {
  return String(getSetting(`services.${kind}.libraries`) ?? '')
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter(Boolean)
}

/** Any *arr API call; throws a readable error instead of a raw fetch failure. */
async function arrRequest(kind, path, { method = 'GET', body } = {}) {
  const { url } = serviceSummary(kind)
  const label = LABELS[kind]
  // The key is deliberately absent from serviceSummary, which the API also
  // returns, so it is read straight from settings here.
  const apiKey = getSetting(`services.${kind}.apiKey`)

  if (!url || !apiKey) throw new Error(`${label} URL and API key are required`)

  let baseUrl
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported protocol')
    baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    throw new Error(`${label} URL must be a valid http(s) address`)
  }

  // Radarr and Sonarr speak /api/v3; Readarr kept /api/v1.
  const apiBase = kind === 'readarr' ? '/api/v1' : '/api/v3'

  let response
  try {
    response = await fetch(`${baseUrl}${apiBase}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        'x-api-key': apiKey,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(`${label} is unreachable: ${error.message}`)
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`${label} responded with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
  }

  return response.json().catch(() => ({}))
}

export async function testServiceConnection(kind) {
  const label = LABELS[kind]
  if (!label) return { ok: false, error: 'Unknown service' }

  const { configured } = serviceSummary(kind)
  if (!configured) return { ok: false, error: `${label} needs both a URL and an API key` }

  try {
    const status = await arrRequest(kind, '/system/status')
    return { ok: true, detail: `${label} ${status.version ?? 'unknown version'} is reachable` }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

const optionsCache = new Map()
const OPTIONS_TTL_MS = 60_000

/**
 * Root folders and profiles, cached for a minute. The settings page fills its
 * dropdowns from this on every view, so an offline or slow *arr must not make
 * the page hang: failures are cached too and the page falls back to free text.
 */
export async function loadServiceOptions(kind, { fresh = false } = {}) {
  const cacheId = `${kind}-api`
  const cached = optionsCache.get(kind)
  if (!fresh && cached && Date.now() - cached.at < OPTIONS_TTL_MS) {
    noteCacheHit(cacheId)
    if (cached.error) throw cached.error
    return cached.value
  }

  noteCacheMiss(cacheId)
  try {
    const value = await serviceOptions(kind)
    optionsCache.set(kind, { at: Date.now(), value })
    return value
  } catch (error) {
    optionsCache.set(kind, { at: Date.now(), error })
    throw error
  }
}

/** Drops the cache, so a changed URL or key is picked up immediately. */
export function forgetServiceOptions(kind) {
  optionsCache.delete(kind)
}

export async function serviceOptions(kind) {
  const [folders, profiles] = await Promise.all([
    arrRequest(kind, '/rootfolder'),
    arrRequest(kind, '/qualityprofile'),
  ])

  return {
    rootFolders: (Array.isArray(folders) ? folders : []).map((folder) => ({
      path: folder.path,
      freeSpace: folder.freeSpace,
    })),
    qualityProfiles: (Array.isArray(profiles) ? profiles : []).map((profile) => ({
      id: profile.id,
      name: profile.name,
    })),
  }
}

/**
 * The record Radarr/Sonarr already holds for a TMDB id. The lookup endpoint
 * answers with the library entry (an id above zero) when the service has the
 * title, whether it was added here or straight in the *arr.
 */
async function existingEntry(kind, tmdbId) {
  const path = kind === 'radarr' ? '/movie/lookup' : '/series/lookup'
  const results = await arrRequest(kind, `${path}?term=${encodeURIComponent(`tmdb:${Number(tmdbId)}`)}`)
  const match = (Array.isArray(results) ? results : []).find(
    (entry) => Number(entry.tmdbId) === Number(tmdbId)
  )
  return match && Number(match.id) > 0 ? match : null
}

/** The book Readarr's lookup calls the same title, allowing for a subtitle. */
function pickBook(results, title) {
  const list = Array.isArray(results) ? results : []
  const wanted = String(title ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

  return (
    list.find(
      (entry) =>
        String(entry.title ?? '')
          .toLowerCase()
          .replace(/\s+/g, ' ')
          .trim() === wanted
    ) ??
    list.find((entry) => {
      const found = String(entry.title ?? '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
      return found && (found.includes(wanted) || wanted.includes(found))
    }) ??
    list[0] ??
    null
  )
}

/** A name or title reduced to the words a lookup compares. */
export function matchKey(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** A title key that ignores a leading article: "The Wild Robot" matches "Wild Robot". */
export function titleMatchKey(value) {
  const key = matchKey(value)
  const withoutArticle = key.replace(/^(?:the|a|an)\s+/, '')
  return withoutArticle || key
}

/** A stable negative id for a row that has no TMDB or *arr id of its own. */
export function hashId(value) {
  let hash = 0x811c9dc5
  for (const char of String(value)) {
    hash ^= char.codePointAt(0)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return -(hash % 1_000_000_000) - 1
}

/** The author row Readarr already holds, matched on its name. */
async function libraryAuthor(authorName) {
  const authors = await arrRequest('readarr', '/author').catch(() => [])
  const wanted = matchKey(authorName)
  return (Array.isArray(authors) ? authors : []).find((entry) => matchKey(entry.authorName) === wanted) ?? null
}

/** A book Readarr already holds, matched on its title and author. */
async function libraryBook(title, authorName) {
  const books = await arrRequest('readarr', '/book').catch(() => [])
  const wanted = matchKey(title)
  const author = matchKey(authorName)
  const list = (Array.isArray(books) ? books : []).filter((entry) => matchKey(entry.title) === wanted)
  return list.find((entry) => matchKey(entry.authorTitle ?? entry.author?.authorName) === author) ?? list[0] ?? null
}

/** True when the service answered that it does not implement the call. */
function notImplemented(error) {
  return /HTTP (501|405)\b/.test(String(error?.message ?? ''))
}

/**
 * Marks a book Readarr holds as wanted, then asks Readarr to search for it.
 *
 * Shelfarr's Readarr shim serves the shelf over GET only and answers HTTP 501
 * to every write. The book is in the library there, so a refused write must
 * not fail the request; it only means that no search starts.
 */
async function monitorHeldBook(bookId, detail) {
  const book = await arrRequest('readarr', `/book/${bookId}`)

  try {
    await arrRequest('readarr', `/book/${bookId}`, { method: 'PUT', body: { ...book, monitored: true } })
  } catch (error) {
    if (!notImplemented(error)) throw error
    return {
      dispatched: true,
      externalId: bookId,
      detail: `${detail}. This Readarr does not accept changes, so the book is not monitored.`,
    }
  }

  try {
    await arrRequest('readarr', '/command', { method: 'POST', body: { name: 'BookSearch', bookIds: [bookId] } })
  } catch (error) {
    if (!notImplemented(error)) throw error
    return {
      dispatched: true,
      externalId: bookId,
      detail: `${detail}. This Readarr does not accept a search command.`,
    }
  }

  return { dispatched: true, externalId: bookId, detail }
}

/**
 * The author Readarr knows, added first when it has never seen them. A book
 * cannot be added without an author row, and Readarr needs a metadata profile
 * for the author even when the request never mentions one.
 *
 * An author already in the library is taken from there: Readarr's metadata
 * server misses many authors and answers /author/lookup with HTTP 404, which
 * used to fail the whole request.
 */
async function findOrAddAuthor(authorName, profile, rootFolder, known = null) {
  const held = await libraryAuthor(authorName)
  if (held) return held

  let candidate =
    known && (known.authorName || known.foreignAuthorId) ? known : null

  if (!candidate) {
    try {
      const results = await arrRequest('readarr', `/author/lookup?term=${encodeURIComponent(authorName)}`)
      const list = Array.isArray(results) ? results : []
      candidate =
        list.find((entry) => String(entry.authorName ?? '').toLowerCase() === authorName.toLowerCase()) ??
        list[0] ??
        null
    } catch {
      candidate = null
    }
  }

  if (!candidate) {
    throw new Error(
      `Readarr did not find the author “${authorName}”. Add the author in Readarr, then press Retry.`
    )
  }

  if (Number(candidate.id) > 0) return candidate

  const metadata = await arrRequest('readarr', '/metadataprofile').catch(() => [])
  const metadataProfileId = Array.isArray(metadata) ? Number(metadata[0]?.id) : 0
  if (!metadataProfileId) throw new Error('Readarr needs a metadata profile to add an author')

  return arrRequest('readarr', '/author', {
    method: 'POST',
    body: {
      foreignAuthorId: candidate.foreignAuthorId,
      authorName: candidate.authorName,
      titleSlug: candidate.titleSlug,
      images: candidate.images ?? [],
      qualityProfileId: profile.profileId,
      metadataProfileId,
      rootFolderPath: rootFolder,
      monitored: true,
      monitorNewItems: 'none',
      addOptions: { monitor: 'none', searchForMissingBooks: false },
    },
  })
}

/**
 * A Google Books row has no Readarr id, so Readarr looks the book up by title
 * and author and adds it. The request's profile and root folder apply.
 */
async function addCatalogueBook(media) {
  const authorName = String(media.author ?? '').split(',')[0].trim()
  if (!authorName) throw new Error('Readarr needs an author name to add this book')

  // The shelf comes first: a book Readarr already holds is monitored without
  // an author row, a profile or any metadata lookup.
  const held = await libraryBook(media.title, authorName)
  if (held) return monitorHeldBook(Number(held.id), `Already in Readarr (book id ${held.id})`)

  // A catalogue title often carries its series in brackets, which confuses
  // Readarr's metadata search, so the brackets are dropped from the term.
  const searchTitle = bareTitle(media.title)
  const answer = await arrRequest(
    'readarr',
    `/book/lookup?term=${encodeURIComponent(`${searchTitle} ${authorName}`)}`
  ).catch(() => [])
  const match = pickBook(answer, searchTitle) ?? pickBook(answer, media.title)

  // A lookup answer with an id is a book Readarr holds: monitor it instead of
  // adding a second copy.
  if (match && Number(match.id) > 0) {
    return monitorHeldBook(Number(match.id), `Already in Readarr (book id ${match.id})`)
  }

  const profile = resolveProfile('readarr')
  if (!profile) throw new Error('Readarr needs a quality profile in settings')
  const rootFolder = profile.rootFolder || serviceSummary('readarr').rootFolder
  if (!rootFolder) throw new Error(`Readarr profile "${profile.name}" has no root folder`)

  // The book lookup carries the author, so an author lookup is only the last
  // resort for a book Readarr does not know yet.
  const author = await findOrAddAuthor(authorName, profile, rootFolder, match?.author)
  if (!match) throw new Error(`Readarr could not find “${media.title}”`)

  let created
  try {
    created = await arrRequest('readarr', '/book', {
      method: 'POST',
      body: {
        foreignBookId: match.foreignBookId,
        title: match.title,
        titleSlug: match.titleSlug,
        authorId: author.id,
        images: match.images ?? [],
        monitored: true,
        addOptions: { searchForNewBook: true },
      },
    })
  } catch (error) {
    if (notImplemented(error)) {
      throw new Error(
        `This Readarr does not accept new books. Add “${media.title}” in Readarr, then press Retry.`
      )
    }
    throw error
  }

  return {
    dispatched: true,
    externalId: created.id ?? null,
    detail: `Added to Readarr with "${profile.name}" (id ${created.id ?? '?'})`,
  }
}

const SHELFARR_LABEL = 'Shelfarr'

/** The Shelfarr base URL: its web address, with any /api suffix removed. */
function shelfarrBase() {
  const url = String(serviceSummary('shelfarr').url ?? '').trim()
  if (!url) throw new Error(`${SHELFARR_LABEL} URL is required`)

  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported protocol')
    const basePath = parsed.pathname.replace(/\/+$/, '').replace(/\/api(\/v1)?$/i, '')
    return `${parsed.origin}${basePath}`
  } catch {
    throw new Error(`${SHELFARR_LABEL} URL must be a valid http(s) address`)
  }
}

/**
 * A call to Shelfarr's own API under /api. Its token is a Bearer token, not a
 * Readarr API key. `/api/v1` is Shelfarr's read-only Readarr shim, so the book
 * routes live one level up: /api/books/lookup and /api/books.
 */
async function shelfarrRequest(path, { method = 'GET', body } = {}) {
  const token = String(getSetting('services.shelfarr.apiKey') ?? '').trim()
  if (!token) throw new Error(`${SHELFARR_LABEL} API token is required`)
  const base = shelfarrBase()

  let response
  try {
    response = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(`${SHELFARR_LABEL} is unreachable: ${error.message}`)
  }

  const text = await response.text().catch(() => '')
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }

  if (!response.ok) {
    const detail = String(data?.error ?? data?.message ?? text ?? '').slice(0, 200)
    const error = new Error(
      `${SHELFARR_LABEL} responded with HTTP ${response.status}${detail ? `: ${detail}` : ''}`
    )
    error.status = response.status
    error.data = data
    throw error
  }

  return data ?? {}
}

export async function testShelfarrConnection() {
  if (!serviceSummary('shelfarr').configured) {
    return { ok: false, error: `${SHELFARR_LABEL} needs both a URL and an API token` }
  }

  try {
    // The book list is behind the token, so a wrong token shows up here.
    await shelfarrRequest('/books?limit=1')
    return { ok: true, detail: `${SHELFARR_LABEL} accepted the token` }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/**
 * The books Shelfarr has filed. The `available` filter returns the books with a
 * file on disk, so the library sync can mark each Discovarr row available and
 * close its request.
 */
/** A public cover host that serves the same picture over https. */
const HTTPS_COVER_HOST = /(^|\.)(books\.google\.com|googleusercontent\.com|covers\.openlibrary\.org|media-amazon\.com|ssl-images-amazon\.com|mzstatic\.com|hardcover\.app)$/i

function absoluteCoverUrl(candidate, base) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null
  try {
    const url = new URL(candidate.trim(), base ? `${String(base).replace(/\/+$/, '')}/` : undefined)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url
  } catch {
    return null
  }
}

/**
 * The value stored in media.poster_path for a book cover. A public https cover
 * loads directly. A plain-http cover goes through /img/cover, so the page stays
 * https and the image still loads. A cover on the service's own host uses its
 * source, so the proxy can add the service's API key or token.
 */
export function coverReference(candidate, { base = null, source = null } = {}) {
  const url = absoluteCoverUrl(candidate, base)
  if (!url) return null
  if (url.protocol === 'https:') return url.href

  let baseOrigin = null
  try {
    baseOrigin = base ? new URL(base).origin : null
  } catch {
    baseOrigin = null
  }
  if (source && baseOrigin && url.origin === baseOrigin) {
    return `/img/cover?source=${source}&url=${encodeURIComponent(url.href)}`
  }
  if (HTTPS_COVER_HOST.test(url.hostname)) {
    url.protocol = 'https:'
    return url.href
  }
  return `/img/cover?source=url&url=${encodeURIComponent(url.href)}`
}

function coverCandidate(value) {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return null
  for (const key of ['url', 'remoteUrl', 'cover_url', 'coverUrl', 'src', 'path']) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim()
  }
  return null
}

/** The cover Shelfarr sent for a book, under any of the names its API uses. */
function shelfarrCover(book) {
  if (!book || typeof book !== 'object') return null

  let base = null
  try {
    base = shelfarrBase()
  } catch {
    base = null
  }

  const candidates = []
  for (const key of [
    'cover_url',
    'coverUrl',
    'cover',
    'image_url',
    'imageUrl',
    'poster_url',
    'posterUrl',
    'thumbnail',
    'posterPath',
    'cached_image',
    'cachedImage',
    'image',
    'coverImage',
  ]) {
    candidates.push(book[key])
  }
  if (Array.isArray(book.images)) candidates.push(...book.images)

  for (const entry of candidates) {
    const candidate = coverCandidate(entry)
    if (!candidate) continue
    const cover = coverReference(candidate, { base, source: 'shelfarr' })
    if (cover) return cover
  }
  return null
}

export async function fetchShelfarrLibrary() {
  const books = await shelfarrRequest('/books?filter=available')
  if (!Array.isArray(books)) return []

  const chosen = selectedLibraries('shelfarr')
  return books
    .map((book) => ({
      shelfarrId: Number(book.id) || null,
      mediaType: book.media_type === 'audiobook' ? MediaType.AUDIOBOOK : MediaType.BOOK,
      title: String(book.title ?? '').trim(),
      author: String(book.author_name ?? '').trim(),
      overview: String(book.overview ?? ''),
      releaseDate: book.release_date ?? null,
      posterPath: shelfarrCover(book),
      status: MediaStatus.AVAILABLE,
    }))
    .filter((book) => book.title)
    .filter((book) => !chosen.length || chosen.includes(book.mediaType))
}

const EDITION_WORD =
  /\b(?:revised|updated|expanded|anniversary|deluxe|special|collector'?s?|illustrated|unabridged|abridged|reissue|reprint|edition|editions|tie[-\s]?in)\b/i

/**
 * A title without edition notes, series brackets or a long subtitle, the way
 * lookups need it. "Fierce Conversations (Revised and Updated): A Long
 * Subtitle" becomes "Fierce Conversations".
 */
function bareTitle(title) {
  const raw = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''

  const hadNote = /\([^)]*\)|\[[^\]]*\]/.test(raw)
  let text = raw
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([:–—])/g, '$1')
    .trim()

  // A series volume prefix keeps the volume title after the colon.
  const volume = text.match(/^([^:]+?#\s*\d+)\s*:\s*(.+)$/)
  if (volume) {
    text = EDITION_WORD.test(volume[2])
      ? volume[1].replace(/\s*#\s*\d+\s*$/, '').trim()
      : volume[2].trim()
  } else {
    const sep = text.match(/^(.+?)(?:\s*[:–—]\s*|\s+-\s+)(.+)$/)
    if (sep) {
      const subtitle = sep[2].trim()
      const words = subtitle.split(/\s+/).filter(Boolean).length
      if (EDITION_WORD.test(subtitle) || hadNote || words > 4) text = sep[1].trim()
    }
  }

  return text || raw
}

/** The author of one Shelfarr lookup row, as a comparable key. */
function shelfarrAuthorKey(entry) {
  const raw = entry.authorName ?? entry.author ?? entry.authors
  const first = Array.isArray(raw) ? raw[0] : raw
  const name = first && typeof first === 'object' ? first.authorName ?? first.name : first
  return matchKey(name)
}

/** The Shelfarr search row that names this book and, when it says so, author. */
function pickShelfarrWork(answer, media) {
  const list = Array.isArray(answer)
    ? answer
    : Array.isArray(answer?.results)
      ? answer.results
      : Array.isArray(answer?.works)
        ? answer.works
        : []

  const wanted = titleMatchKey(bareTitle(media.title))
  const full = titleMatchKey(media.title)
  const author = matchKey(String(media.author ?? '').split(',')[0])
  const withId = list.filter((entry) => entry.foreignId ?? entry.foreign_id ?? entry.work_id)

  const withAuthor = (matches) => {
    if (!matches.length) return null
    if (!author) return matches[0]
    const right = matches.find((entry) => shelfarrAuthorKey(entry) === author)
    if (right) return right
    // A row without an author can still be used; a wrong author cannot win.
    return matches.find((entry) => !shelfarrAuthorKey(entry)) ?? null
  }

  const exact = withId.filter((entry) => titleMatchKey(entry.title) === full)
  const base = withId.filter((entry) => {
    const title = titleMatchKey(entry.title)
    return title === wanted || titleMatchKey(bareTitle(entry.title)) === wanted
  })

  return withAuthor(exact) ?? withAuthor(base) ?? null
}

/**
 * The Shelfarr book row for a Discovarr book, with its files. A row that was
 * dispatched to Shelfarr carries Shelfarr's id in externalId; a row that came
 * from the catalogue or another shelf is matched on title and author against
 * the available list instead.
 */
export async function findShelfarrBook(media) {
  if (!serviceSummary('shelfarr').configured) return null

  const full = titleMatchKey(media?.title)
  const wanted = titleMatchKey(bareTitle(media?.title))
  const titleMatches = (title) => {
    const key = titleMatchKey(title)
    return key === full || key === wanted || titleMatchKey(bareTitle(title)) === wanted
  }

  const id = Number(media?.externalId)
  if (serviceSummary('shelfarr').enabled && Number.isInteger(id) && id > 0) {
    try {
      const book = await shelfarrRequest(`/books/${id}`)
      // Only trust the id when the title agrees, so a Readarr id left on an
      // older row cannot fetch a different Shelfarr book.
      if (book && typeof book === 'object' && (!media.title || !book.title || titleMatches(book.title))) {
        return book
      }
    } catch (error) {
      if (error.status !== 404) throw error
    }
  }

  const list = await shelfarrRequest('/books?filter=available')
  if (!Array.isArray(list)) return null
  if (!full && !wanted) return null

  const wantedType = media?.mediaType === MediaType.AUDIOBOOK ? 'audiobook' : 'ebook'
  const matches = list.filter((entry) => {
    const type = String(entry?.media_type ?? entry?.mediaType ?? 'ebook').toLowerCase()
    return (type !== 'audiobook') === (wantedType !== 'audiobook') && titleMatches(entry?.title)
  })
  if (!matches.length) return null

  const author = matchKey(String(media?.author ?? '').split(',')[0])
  if (author) {
    const withAuthor = matches.find((entry) =>
      matchKey(String(entry.author_name ?? entry.authorName ?? entry.author ?? '')).includes(author)
    )
    if (withAuthor) return withAuthor
  }
  return matches[0]
}

/**
 * The Readarr book row for a Discovarr book, with the files Readarr holds for
 * it. The book id is tried first, then the title and author, so a catalogue row
 * linked to a Readarr book and a plain Readarr row both find their file.
 */
export async function findReadarrBook(media) {
  const { enabled, configured } = serviceSummary('readarr')
  if (!enabled || !configured) return null

  const books = await arrRequest('readarr', '/book')
  if (!Array.isArray(books)) return null

  const id = Number(media?.externalId)
  let book = Number.isInteger(id) && id > 0 ? books.find((entry) => Number(entry.id) === id) ?? null : null
  if (!book) {
    const wanted = matchKey(media?.title)
    const wantedBase = titleMatchKey(bareTitle(media?.title))
    const titleMatches = (title) => {
      const key = matchKey(title)
      return key === wanted || titleMatchKey(title) === wantedBase || titleMatchKey(bareTitle(title)) === wantedBase
    }
    const matches = books.filter((entry) => titleMatches(entry?.title))
    if (!matches.length) return null
    const author = matchKey(String(media?.author ?? '').split(',')[0])
    book =
      (author
        ? matches.find((entry) => matchKey(entry.authorTitle ?? entry.author?.authorName) === author)
        : null) ??
      matches[0]
  }

  let files = Array.isArray(book.bookFiles) ? book.bookFiles : Array.isArray(book.files) ? book.files : []
  // Some Readarr builds leave the file list out of the collection response.
  if (!files.length && book.id) {
    try {
      const detail = await arrRequest('readarr', `/book/${book.id}`)
      if (detail && typeof detail === 'object') {
        book = detail
        files = Array.isArray(detail.bookFiles) ? detail.bookFiles : Array.isArray(detail.files) ? detail.files : []
      }
    } catch {
      // The list row stays usable; the send reports that no file was found.
    }
  }
  return { book, files }
}

/**
 * Downloads one ebook file from Shelfarr's API with the saved token. The file
 * is capped at 50 MB, which is the size Kindle's mail gateway accepts.
 */
export async function downloadShelfarrBookFile(bookId, fileId = null) {
  const token = String(getSetting('services.shelfarr.apiKey') ?? '').trim()
  if (!token) throw new Error(`${SHELFARR_LABEL} API token is required`)
  const base = shelfarrBase()
  const numericBook = Number(bookId)
  if (!Number.isInteger(numericBook) || numericBook <= 0) {
    throw new Error(`${SHELFARR_LABEL} did not provide a book id for the file`)
  }
  const numericFile = Number(fileId)
  const query = Number.isInteger(numericFile) && numericFile > 0 ? `?fileId=${numericFile}` : ''

  let response
  try {
    response = await fetch(`${base}/api/books/${numericBook}/file${query}`, {
      headers: { accept: '*/*', authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60_000),
    })
  } catch (error) {
    throw new Error(`${SHELFARR_LABEL} file download failed: ${error.message}`)
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const detail = String(text || '').slice(0, 200)
    throw new Error(`${SHELFARR_LABEL} responded with HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
  }

  const maxBytes = 50 * 1024 * 1024
  const declared = Number(response.headers.get('content-length') || 0)
  if (declared > maxBytes) throw new Error('The ebook file is larger than 50 MB, which is Kindle\'s mail limit')

  const buffer = Buffer.from(await response.arrayBuffer())
  if (!buffer.length) throw new Error(`${SHELFARR_LABEL} returned an empty ebook file`)
  if (buffer.length > maxBytes) throw new Error('The ebook file is larger than 50 MB, which is Kindle\'s mail limit')

  const disposition = String(response.headers.get('content-disposition') ?? '')
  const match = /filename\*?=(?:UTF-8''|"?)([^";\r\n]+)/i.exec(disposition)
  let filename = ''
  if (match) {
    try {
      filename = decodeURIComponent(match[1].replace(/"$/, ''))
    } catch {
      filename = match[1]
    }
  }

  return {
    buffer,
    filename,
    contentType: String(response.headers.get('content-type') ?? 'application/octet-stream'),
  }
}

/**
 * Adds the book to Shelfarr and asks it to search at once. Shelfarr then picks
 * a release, downloads it and imports it into its library. A book already in
 * the library answers HTTP 409 with its id; that book is only made monitored.
 */
async function dispatchToShelfarr(media, bookType) {
  const title = bareTitle(media.title)
  const author = String(media.author ?? '').split(',')[0].trim()
  const query = [title, author].filter(Boolean).join(' ')

  const answer = await shelfarrRequest(`/books/lookup?q=${encodeURIComponent(query)}`)
  const work = pickShelfarrWork(answer, media)
  const foreignId = work?.foreignId ?? work?.foreign_id ?? work?.work_id ?? null
  if (!foreignId) throw new Error(`${SHELFARR_LABEL} could not find “${media.title}”`)

  let created
  try {
    created = await shelfarrRequest('/books', {
      method: 'POST',
      body: {
        foreignId: String(foreignId),
        title: work.title || title,
        authorName: work.authorName || author,
        ...(work.authorKey ? { authorKey: work.authorKey } : {}),
        mediaType: bookType,
        searchNow: true,
      },
    })
  } catch (error) {
    if (error.status !== 409) throw error
    const bookId = Number(error.data?.bookId) || null
    if (bookId) {
      await shelfarrRequest('/books/monitor', {
        method: 'POST',
        body: { ids: [bookId], monitored: true },
      }).catch(() => {})
    }
    return {
      dispatched: true,
      // The Shelfarr book id lets the library sync find this row again.
      externalId: bookId,
      detail: `${SHELFARR_LABEL} already has “${work.title || title}” in its library`,
    }
  }

  const id = created?.id ?? null
  let detail = id ? `Sent to Shelfarr (${bookType} request ${id})` : `Sent to Shelfarr (${bookType})`
  if (created?.queued) detail += ' — it found a release and started the download'
  else if (created?.warning) detail += ` — ${created.warning}`
  else if (created?.pending) detail += ' — it is still searching for a release'

  return {
    dispatched: true,
    // The Shelfarr book id is kept on the media row, so the library sync can
    // mark the book available as soon as Shelfarr imports the file.
    externalId: id,
    detail,
  }
}

/** Adds a title to Radarr/Sonarr on approval, using the request's profile. */
export async function dispatchToService(media, request) {
  // Shelfarr runs the whole book flow itself: it searches its indexers,
  // downloads the file and imports it. It takes ebooks and audiobooks alike,
  // and it comes first because it does not need Readarr at all.
  if (media.mediaType === MediaType.BOOK || media.mediaType === MediaType.AUDIOBOOK) {
    const shelfarr = serviceSummary('shelfarr')
    if (shelfarr.enabled && shelfarr.configured) {
      return dispatchToShelfarr(media, media.mediaType === MediaType.AUDIOBOOK ? 'audiobook' : 'ebook')
    }
  }

  const kind =
    media.mediaType === MediaType.MOVIE ? 'radarr' : media.mediaType === MediaType.TV ? 'sonarr' : 'readarr'
  const { enabled, configured } = serviceSummary(kind)

  if (!configured) return { dispatched: false, reason: `${LABELS[kind]} is not configured` }
  if (!enabled) return { dispatched: false, reason: `${LABELS[kind]} is disabled` }

  // Readarr holds ebooks only, so an audiobook request has nowhere to go; it
  // stays in the request list for a librarian to fill by hand.
  if (media.mediaType === MediaType.AUDIOBOOK) {
    return {
      dispatched: false,
      reason: 'No audiobook download service is configured; the request waits for review',
    }
  }

  // A book Readarr already holds needs no root folder or quality profile: those
  // were decided when the book was added.
  if (media.mediaType === MediaType.BOOK) {
    const bookId = Number(media.tmdbId)

    if (Number.isInteger(bookId) && bookId > 0) {
      return monitorHeldBook(bookId, `Monitored in Readarr (book id ${bookId})`)
    }

    // A catalogue row carries a negative id; Readarr finds it by title.
    return addCatalogueBook(media)
  }

  const profile = resolveProfile(kind, {
    id: request?.qualityProfileId,
    name: request?.qualityProfileName,
  })

  if (!profile) {
    throw new Error(`${LABELS[kind]} needs a quality profile in settings`)
  }

  const rootFolder = profile.rootFolder || serviceSummary(kind).rootFolder
  if (!rootFolder) throw new Error(`${LABELS[kind]} profile "${profile.name}" has no root folder`)

  if (media.mediaType === MediaType.MOVIE) {
    try {
      const created = await arrRequest(kind, '/movie', {
        method: 'POST',
        body: {
          tmdbId: media.tmdbId,
          title: media.title,
          year: media.releaseDate ? Number(media.releaseDate.slice(0, 4)) : undefined,
          qualityProfileId: profile.profileId,
          rootFolderPath: rootFolder,
          monitored: true,
          minimumAvailability: 'released',
          addOptions: { searchForMovie: true },
        },
      })

      return {
        dispatched: true,
        externalId: created.id ?? null,
        detail: `Added to Radarr with "${profile.name}" (id ${created.id ?? '?'})`,
      }
    } catch (error) {
      // Radarr refuses a film it already holds ("This movie has already been
      // added"). That is the outcome the request wanted, so its record is
      // adopted rather than the request being marked failed and retried.
      const existing = await existingEntry(kind, media.tmdbId).catch(() => null)
      if (!existing) throw error

      return {
        dispatched: true,
        externalId: existing.id ?? null,
        detail: `Already in Radarr (id ${existing.id})`,
      }
    }
  }

  const lookup = await arrRequest(kind, `/series/lookup?term=${encodeURIComponent(`tmdb:${media.tmdbId}`)}`)
  const candidate = Array.isArray(lookup) ? lookup[0] : null
  if (!candidate) throw new Error(`Sonarr could not find TMDB id ${media.tmdbId}`)

  // A series Sonarr already monitors answers its own lookup with an id, so the
  // request settles on that record instead of trying to add it twice.
  if (Number(candidate.id) > 0) {
    return {
      dispatched: true,
      externalId: candidate.id,
      detail: `Already in Sonarr (id ${candidate.id})`,
    }
  }

  const requestedSeasons = (request?.seasons ?? []).map(Number)
  // A request without a season list (the card dialog) asks for the whole show,
  // so every season is monitored; specials stay out unless they were picked.
  const wholeShow = requestedSeasons.length === 0
  const seasons = (candidate.seasons ?? []).map((season) => ({
    seasonNumber: season.seasonNumber,
    monitored: wholeShow ? season.seasonNumber > 0 : requestedSeasons.includes(season.seasonNumber),
  }))

  const created = await arrRequest(kind, '/series', {
    method: 'POST',
    body: {
      tvdbId: candidate.tvdbId,
      title: candidate.title,
      titleSlug: candidate.titleSlug,
      images: candidate.images ?? [],
      seasons,
      rootFolderPath: rootFolder,
      qualityProfileId: profile.profileId,
      seasonFolder: true,
      monitored: true,
      // "none" tells Sonarr to unmonitor the show and every episode it just
      // imported, which left series added from here stuck at 0/0 with nothing
      // downloading. "skip" leaves the season flags above exactly as sent.
      addOptions: { monitor: 'skip', searchForMissingEpisodes: true },
    },
  })

  return {
    dispatched: true,
    externalId: created.id ?? null,
    detail: `Added to Sonarr with "${profile.name}" (id ${created.id ?? '?'})`,
  }
}

const lookupCache = new Map()
const LOOKUP_TTL_MS = 60_000

for (const kind of ['radarr', 'sonarr', 'readarr']) {
  registerCache(`${kind}-api`, `${LABELS[kind]} API`, {
    clear: () => {
      optionsCache.delete(kind)
      for (const key of [...lookupCache.keys()]) {
        if (key.startsWith(`${kind}:`)) lookupCache.delete(key)
      }
    },
    entries: () => {
      const pairs = []
      const options = optionsCache.get(kind)
      if (options?.value !== undefined) pairs.push([`options:${kind}`, options.value])
      for (const [key, entry] of lookupCache.entries()) {
        if (key.startsWith(`${kind}:`)) pairs.push([key, entry.value])
      }
      return pairs
    },
  })
}

/**
 * Asks Radarr/Sonarr whether they already hold this TMDB id. A title added
 * straight in the *arr never reaches our media table, so the request form asks
 * the service too and blocks a duplicate. Anything other than a clear answer is
 * reported as "not checked", which leaves the form usable.
 */
export async function serviceLookup(kind, tmdbId) {
  const { enabled, configured } = serviceSummary(kind)
  if (!enabled || !configured || !LABELS[kind]) return { checked: false, found: false, seasons: [] }

  const key = `${kind}:${Number(tmdbId)}`
  const hit = lookupCache.get(key)
  if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) {
    noteCacheHit(`${kind}-api`)
    return hit.value
  }

  noteCacheMiss(`${kind}-api`)
  let value = { checked: false, found: false, seasons: [] }

  try {
    const path = kind === 'radarr' ? '/movie/lookup' : '/series/lookup'
    const results = await arrRequest(kind, `${path}?term=${encodeURIComponent(`tmdb:${Number(tmdbId)}`)}`)
    const match = (Array.isArray(results) ? results : []).find(
      (entry) => Number(entry.tmdbId) === Number(tmdbId)
    )

    value = {
      checked: true,
      // A lookup answer for an id the service has never seen has id 0.
      found: Boolean(match && Number(match.id) > 0),
      seasons: (match?.seasons ?? []).map((season) => ({
        seasonNumber: season.seasonNumber,
        monitored: season.monitored !== false,
      })),
    }
  } catch {
    value = { checked: false, found: false, seasons: [] }
  }

  lookupCache.set(key, { at: Date.now(), value })
  return value
}

/** True when a Readarr book record already has a file on disk. */
function bookHasFile(entry) {
  return (
    Number(entry?.statistics?.bookFileCount ?? entry?.bookFileCount ?? 0) > 0 ||
    entry?.hasFile === true
  )
}

/**
 * The service that already holds this title, or null. Movies and series are
 * checked fresh so a stale cache cannot let a duplicate through. Books in
 * Readarr or Shelfarr only count when a file is already there: a held book
 * with no file is monitored by the normal request flow instead.
 */
export async function heldInService(media) {
  if (!media) return null

  if (media.mediaType === MediaType.MOVIE || media.mediaType === MediaType.TV) {
    const kind = media.mediaType === MediaType.MOVIE ? 'radarr' : 'sonarr'
    const { enabled, configured } = serviceSummary(kind)
    if (!enabled || !configured) return null
    try {
      const held = await existingEntry(kind, media.tmdbId)
      return held ? LABELS[kind] : null
    } catch {
      return null
    }
  }

  if (media.mediaType !== MediaType.BOOK && media.mediaType !== MediaType.AUDIOBOOK) return null

  const title = bareTitle(media.title)
  const author = String(media.author ?? '').split(',')[0].trim()

  const shelfarr = serviceSummary('shelfarr')
  if (shelfarr.enabled && shelfarr.configured) {
    try {
      const books = await fetchShelfarrLibrary()
      const wanted = titleMatchKey(title)
      const writer = matchKey(author)
      const found = books.some(
        (book) =>
          titleMatchKey(bareTitle(book.title)) === wanted &&
          (!writer || !book.author || matchKey(book.author) === writer)
      )
      if (found) return SHELFARR_LABEL
    } catch {
      // A lookup that fails leaves the request usable; the *arr check below
      // still runs, and dispatch reports a real failure later if needed.
    }
  }

  if (media.mediaType === MediaType.BOOK) {
    const readarr = serviceSummary('readarr')
    if (readarr.enabled && readarr.configured) {
      try {
        const held = await libraryBook(title, author)
        if (held && bookHasFile(held)) return LABELS.readarr
      } catch {
        // Same as above: an unreachable Readarr must not block the request.
      }
    }
  }

  return null
}

/**
 * What Radarr or Sonarr is doing right now: queued, downloading, importing or
 * stuck. Read-only, and capped, because the queue endpoint is unbounded.
 */
export async function serviceQueue(kind, limit = 20) {
  const { enabled, configured } = serviceSummary(kind)
  if (!enabled || !configured) return []

  const path =
    kind === 'readarr'
      ? `/queue?page=1&pageSize=${Number(limit)}&includeUnknownBookItems=false`
      : `/queue?page=1&pageSize=${Number(limit)}&includeUnknownMovieItems=false`
  const data = await arrRequest(kind, path)
  const records = Array.isArray(data.records) ? data.records : []

  return records.slice(0, limit).map((record) => {
    const size = Number(record.size ?? 0)
    const left = Number(record.sizeleft ?? 0)

    return {
      id: record.id,
      title: record.title ?? record.movie?.title ?? record.series?.title ?? record.book?.title ?? 'Unknown',
      status: record.trackedDownloadStatus ?? record.status ?? 'queued',
      progress: size > 0 ? Math.min(100, Math.max(0, Math.round(((size - left) / size) * 100))) : null,
      eta: record.estimatedCompletionTime ?? null,
    }
  })
}

/** Both download clients' queues, with a per-service error instead of a throw. */
export async function downloadQueue({ limit = 15 } = {}) {
  const kinds = ['radarr', 'sonarr', 'readarr'].filter((kind) => {
    const { enabled, configured } = serviceSummary(kind)
    return enabled && configured
  })

  const results = await Promise.allSettled(
    kinds.map(async (kind) => ({ kind, label: LABELS[kind], items: await serviceQueue(kind, limit) }))
  )

  return results.map((result, index) =>
    result.status === 'fulfilled'
      ? { ...result.value, error: null }
      : { kind: kinds[index], label: LABELS[kinds[index]], items: [], error: result.reason?.message ?? 'unreachable' }
  )
}

/**
 * A Readarr cover the browser can load: an https URL, or a local /img/cover
 * address for a cover on the Readarr host or a plain-http cover. The proxy adds
 * the API key for Readarr's own path and keeps the page on https.
 */
function readarrCover(images) {
  const covers = (Array.isArray(images) ? images : []).filter((image) => image?.coverType === 'cover')
  let base = null
  try {
    base = new URL(serviceSummary('readarr').url).origin
  } catch {
    base = null
  }

  for (const image of covers) {
    for (const candidate of [image.remoteUrl, image.url]) {
      const cover = coverReference(candidate, { base, source: 'readarr' })
      if (cover) return cover
    }
  }

  return null
}

/** Pulls the current library so statuses can be reconciled. */
export async function fetchLibrary(kind) {
  const { enabled, configured } = serviceSummary(kind)
  if (!enabled || !configured) return []

  if (kind === 'readarr') {
    const books = await arrRequest(kind, '/book')
    if (!Array.isArray(books)) return []

    // Only the root folders ticked in Settings are mirrored. A book whose
    // folder Readarr does not name is kept, so older servers do not shrink the
    // shelf to nothing.
    const chosen = selectedLibraries('readarr')
    const visible = chosen.length
      ? books.filter((book) => {
          const root = String(book.rootFolderPath ?? book.author?.rootFolderPath ?? '')
          if (root) return chosen.includes(root)
          const path = String(book.path ?? '')
          return path ? chosen.some((folder) => path.startsWith(folder)) : true
        })
      : books

    return visible.slice(0, 500).map((book) => {
      const cover = readarrCover(book.images)
      const files = Number(book.statistics?.bookFileCount ?? 0)
      // Readarr sends genres as names; an older build sends objects with a name.
      const genres = (Array.isArray(book.genres) ? book.genres : [])
        .map((genre) => (typeof genre === 'string' ? genre : genre?.name))
        .filter(Boolean)

      return {
        // Readarr's own book id is the key here: the book is already on its
        // shelf, so monitoring it later needs no second lookup.
        tmdbId: book.id,
        mediaType: MediaType.BOOK,
        title: book.title,
        overview: book.overview ?? book.description ?? '',
        author: book.authorTitle ?? book.author?.authorName ?? '',
        releaseDate: book.releaseDate ?? null,
        genres,
        posterPath: cover,
        // A monitored book with no file is the one Readarr is already
        // hunting, so it reads as in progress rather than unknown.
        status:
          files > 0
            ? MediaStatus.AVAILABLE
            : book.monitored
              ? MediaStatus.PROCESSING
              : MediaStatus.UNKNOWN,
        seasons: [],
      }
    })
  }

  const items = await arrRequest(kind, kind === 'radarr' ? '/movie' : '/series')
  if (!Array.isArray(items)) return []

  return items.slice(0, 500).map((item) => {
    if (kind === 'radarr') {
      return {
        tmdbId: item.tmdbId,
        mediaType: MediaType.MOVIE,
        title: item.title,
        releaseDate: item.releaseDate ?? item.inCinemas ?? null,
        status: item.hasFile ? MediaStatus.AVAILABLE : MediaStatus.PROCESSING,
        seasons: [],
      }
    }

    const seasons = (item.seasons ?? []).map((season) => {
      const stats = season.statistics ?? {}
      const total = stats.totalEpisodeCount ?? 0
      const have = stats.episodeFileCount ?? 0

      return {
        seasonNumber: season.seasonNumber,
        status:
          total > 0 && have >= total
            ? MediaStatus.AVAILABLE
            : have > 0
              ? MediaStatus.PARTIALLY_AVAILABLE
              : MediaStatus.PROCESSING,
      }
    })

    const available = seasons.filter((season) => season.status === MediaStatus.AVAILABLE).length
    const status =
      seasons.length > 0 && available === seasons.length
        ? MediaStatus.AVAILABLE
        : available > 0
          ? MediaStatus.PARTIALLY_AVAILABLE
          : MediaStatus.PROCESSING

    return {
      tmdbId: item.tmdbId,
      mediaType: MediaType.TV,
      title: item.title,
      releaseDate: item.firstAired ?? null,
      status,
      seasons,
    }
  })
}
