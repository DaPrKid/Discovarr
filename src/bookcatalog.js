import { noteCacheHit, noteCacheMiss, registerCache } from './caches.js'
import { config } from './config.js'
import { getMediaByTmdb, getSetting, upsertTmdbMedia } from './db.js'
import { MediaType } from './constants.js'
import { hashId } from './services.js'
import { isIsbnIdentifier, isbn13From, parseBookIdentifier } from './bookident.js'

const TIMEOUT_MS = 8000

// Google Books fills the shelf when Readarr is not there. The key is read from
// the settings page, or from the environment for a container that keeps every
// secret in one place.
export function googleBooksKey() {
  return getSetting('books.googleApiKey') || config.googleBooksApiKeyEnv || ''
}

/** True when the Google Books catalogue can answer a search. */
export function bookCatalogConfigured() {
  return Boolean(googleBooksKey())
}

/** Google sends a googleleapis.com volume id; it is not a number. */
function catalogTmdbId(value) {
  // A stable negative id keeps books out of the positive Readarr id space and
  // fits a 32-bit integer on the television.
  return hashId(value)
}

/**
 * Puts one catalogue item on the shelf unless the row is already current. A
 * row linked to Readarr or Shelfarr belongs to that library now, so a page
 * view must not overwrite edits made there or write the same row again.
 */
function saveCatalogItem(item) {
  const existing = getMediaByTmdb(item.tmdbId, item.mediaType)
  if (existing?.externalId) return item
  if (
    existing &&
    existing.title === item.title &&
    (existing.overview ?? '') === (item.overview ?? '') &&
    (existing.author ?? '') === (item.author ?? '') &&
    (existing.releaseDate ?? null) === (item.releaseDate ?? null) &&
    JSON.stringify(existing.genres ?? []) === JSON.stringify(item.genres ?? []) &&
    (existing.posterPath ?? null) === (item.posterPath ?? null) &&
    (existing.catalogId ?? '') === (item.catalogId ?? '') &&
    (existing.pageCount ?? null) === (item.pageCount ?? null) &&
    (existing.publisher ?? '') === (item.publisher ?? '')
  ) {
    return item
  }
  return upsertTmdbMedia(item)
}
/** Google's thumbnail links are http; the page is served over https. */
function httpsLink(value) {
  return value ? String(value).replace(/^http:\/\//i, 'https://') : null
}

function plainText(value) {
  return String(value ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/p\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+\n/g, '\n')
    .trim()
}

/**
 * The official front cover of a Google volume. The API thumbnail is capped at
 * about 128 pixels and carries the page curl; its content link serves the same
 * cover at full size, and a volume with no imageLinks still has one there.
 */
function googleCover(id, images) {
  const link = images.extraLarge ?? images.large ?? images.medium ?? images.thumbnail ?? images.smallThumbnail
  if (!link) {
    return `https://books.google.com/books/content?id=${encodeURIComponent(id)}&printsec=frontcover&img=1&zoom=1`
  }

  const value = httpsLink(link)
  try {
    const url = new URL(value)
    if (/(^|\.)books\.google\.com$/.test(url.hostname) && url.searchParams.has('id')) {
      url.searchParams.delete('edge')
      url.searchParams.set('img', '1')
      url.searchParams.set('zoom', '1')
      return url.toString()
    }
  } catch {
    // A link the parser rejects is used as the catalogue sent it.
  }

  return value
}

/** Apple serves one artwork at several sizes; the 600 pixel one fills a page. */
function appleArtwork(result) {
  const value = result.artworkUrl600 ?? result.artworkUrl100 ?? result.artworkUrl60 ?? null
  if (!value) return null
  return httpsLink(String(value).replace(/\/\d+x\d+bb\./, '/600x600bb.'))
}

/** One Google Books volume in the same shape as the rest of the catalogue. */
export function normalizeGoogleVolume(volume) {
  const info = volume?.volumeInfo ?? {}
  const id = String(volume?.id ?? '').trim()
  const title = String(info.title ?? '').trim()
  if (!id || !title) return null

  const cover = googleCover(id, info.imageLinks ?? {})
  const authors = (Array.isArray(info.authors) ? info.authors : []).map((name) => String(name).trim()).filter(Boolean)

  return {
    tmdbId: catalogTmdbId(id),
    mediaType: MediaType.BOOK,
    catalogId: id,
    title: info.subtitle ? `${title}: ${info.subtitle}` : title,
    author: authors.join(', ').slice(0, 200),
    overview: String(info.description ?? '').slice(0, 4000),
    releaseDate: info.publishedDate ? String(info.publishedDate) : null,
    genres: (Array.isArray(info.categories) ? info.categories : []).slice(0, 6).map(String),
    posterPath: cover,
    pageCount: Number(info.pageCount) || null,
    publisher: String(info.publisher ?? ''),
  }
}

/** One Apple Books audiobook in the same shape. */
export function normalizeAudiobook(result) {
  const id = String(result?.collectionId ?? '').trim()
  const title = String(result?.collectionName ?? result?.trackName ?? '').trim()
  if (!id || !title) return null

  const art = appleArtwork(result)
  return {
    tmdbId: catalogTmdbId(`audiobook:${id}`),
    mediaType: MediaType.AUDIOBOOK,
    catalogId: id,
    title,
    author: String(result.artistName ?? '').slice(0, 200),
    overview: plainText(result.description).slice(0, 4000),
    releaseDate: result.releaseDate ? String(result.releaseDate).slice(0, 10) : null,
    genres: [result.primaryGenreName].filter(Boolean).map(String),
    posterPath: art,
    pageCount: null,
    publisher: '',
  }
}

/** One Open Library search result in the same shape as the rest of the shelf. */
export function normalizeOpenLibraryDoc(doc) {
  const key = String(doc?.key ?? '').trim()
  const title = String(doc?.title ?? '').trim()
  if (!key || !title) return null

  const id = `ol-${key}`
  const authors = (Array.isArray(doc.author_name) ? doc.author_name : []).map((name) => String(name).trim()).filter(Boolean)
  const subjects = (Array.isArray(doc.subject) ? doc.subject : []).map(String).filter(Boolean)
  const sentence = Array.isArray(doc.first_sentence) ? doc.first_sentence[0] : doc.first_sentence
  const coverId = doc.cover_i ? String(doc.cover_i) : ''
  const publisher = Array.isArray(doc.publisher) ? doc.publisher[0] : doc.publisher

  return {
    tmdbId: catalogTmdbId(id),
    mediaType: MediaType.BOOK,
    catalogId: id,
    title: doc.subtitle ? `${title}: ${doc.subtitle}` : title,
    author: authors.join(', ').slice(0, 200),
    overview: String(sentence ?? '').slice(0, 4000),
    releaseDate: doc.first_publish_year ? `${doc.first_publish_year}-01-01` : null,
    genres: subjects.slice(0, 6),
    posterPath: coverId ? `https://covers.openlibrary.org/b/id/${encodeURIComponent(coverId)}-L.jpg` : null,
    pageCount: Number(doc.number_of_pages_median) || null,
    publisher: String(publisher ?? ''),
  }
}

/** Looks up one ISBN or ASIN on Open Library, which needs no API key. */
export async function searchOpenLibrary(identifier) {
  if (!identifier) return { items: [], totalItems: 0 }

  const url = new URL(`${config.openLibraryBaseUrl}/search.json`)
  url.searchParams.set(
    'q',
    identifier.kind === 'asin' ? `id_amazon:${identifier.value}` : `isbn:${identifier.value}`
  )
  url.searchParams.set('limit', '20')
  url.searchParams.set(
    'fields',
    'key,title,subtitle,author_name,first_publish_year,cover_i,subject,publisher,number_of_pages_median,first_sentence'
  )

  let response
  try {
    response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    throw new Error(`Open Library is unreachable: ${error.message}`)
  }

  if (!response.ok) throw new Error(`Open Library responded with HTTP ${response.status}`)
  const data = await response.json().catch(() => ({}))
  const items = (Array.isArray(data.docs) ? data.docs : []).map(normalizeOpenLibraryDoc).filter(Boolean)
  return { items, totalItems: Number(data.numFound) || items.length }
}

async function googleRequest(params) {
  const key = googleBooksKey()
  if (!key) throw new Error('Google Books needs an API key')

  const url = new URL(`${config.googleBooksBaseUrl}/volumes`)
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value))
  }
  url.searchParams.set('key', key)

  let response
  try {
    response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    throw new Error(`Google Books is unreachable: ${error.message}`)
  }

  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const detail = data?.error?.message ?? `HTTP ${response.status}`
    throw new Error(`Google Books: ${detail}`)
  }

  return data
}

/** One page of Google Books results. */
export async function searchGoogleBooks({ query, startIndex = 0, maxResults = 40, orderBy = 'relevance' } = {}) {
  const identifier = parseBookIdentifier(query)
  // Google Books looks an ISBN up with its isbn: operator; an ASIN is not a
  // Google field, so it stays a plain word search.
  const term = identifier
    ? identifier.kind === 'asin'
      ? identifier.value
      : `isbn:${identifier.value}`
    : String(query ?? '').trim() || 'subject:fiction'
  const data = await googleRequest({
    q: term,
    printType: 'books',
    startIndex: Math.max(0, Number(startIndex) || 0),
    maxResults: Math.min(40, Math.max(1, Number(maxResults) || 40)),
    orderBy,
  })

  return {
    items: (Array.isArray(data.items) ? data.items : []).map(normalizeGoogleVolume).filter(Boolean),
    totalItems: Number(data.totalItems) || 0,
  }
}

/** One page of audiobooks from Apple's public catalogue. No key is needed. */
export async function searchAudiobooks({ query, limit = 40 } = {}) {
  const identifier = parseBookIdentifier(query)
  // Apple's store lookup prefers the 13 digit ISBN; an ASIN is tried as is.
  const term = identifier
    ? isIsbnIdentifier(identifier)
      ? isbn13From(identifier.value) ?? identifier.value
      : identifier.value
    : String(query ?? '').trim()
  if (!term) return { items: [], totalItems: 0 }

  const url = new URL(config.audiobookBaseUrl)
  url.searchParams.set('media', 'audiobook')
  url.searchParams.set('entity', 'audiobook')
  url.searchParams.set('term', term)
  url.searchParams.set('limit', String(Math.min(200, Math.max(1, Number(limit) || 40))))

  let response
  try {
    response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    throw new Error(`Apple Books is unreachable: ${error.message}`)
  }

  if (!response.ok) throw new Error(`Apple Books responded with HTTP ${response.status}`)

  const data = await response.json().catch(() => ({}))
  return {
    items: (Array.isArray(data.results) ? data.results : []).map(normalizeAudiobook).filter(Boolean),
    totalItems: Number(data.resultCount) || 0,
  }
}

// A page reload should not spend another two API calls, but a search a few
// minutes later should see new releases. Every result page has its own entry,
// so "Load more" only asks Google for the page it does not have yet.
const pageCache = new Map()

registerCache('google-books', 'Book catalogues (Google & Apple)', {
  clear: () => pageCache.clear(),
  entries: () => [...pageCache.entries()].map(([key, entry]) => [key, entry.value]),
})

const IMPORT_TTL_MS = 10 * 60 * 1000
// Every word someone tries makes an entry, so the map keeps a fixed size.
const MAX_CACHED_ANSWERS = 200

/** One Google Books answer holds up to 40 rows. */
const GOOGLE_PAGE_SIZE = 40

/** The most pages one shelf asks for: 20 pages are 800 books. */
export const MAX_CATALOG_PAGES = 20

async function cached(key, load) {
  const hit = pageCache.get(key)
  if (hit && Date.now() - hit.at < IMPORT_TTL_MS) {
    noteCacheHit('google-books')
    return hit.value
  }

  noteCacheMiss('google-books')
  const value = await load()
  if (pageCache.size >= MAX_CACHED_ANSWERS) pageCache.delete(pageCache.keys().next().value)
  pageCache.set(key, { at: Date.now(), value })
  return value
}

/**
 * Puts Google Books and Apple Books into the local catalogue, so the Books
 * page, search, the calendar and the television all read one shelf without
 * Readarr. The import is idempotent: the same volume updates its own row.
 *
 * `pages` is how many Google result pages the shelf wants. Each page is asked
 * for once and then cached, so the next request only fetches what is new.
 */
export async function importBookCatalog({ query = '', pages = 1, audiobooks = true, orderBy: requestedOrderBy = '', fresh = false } = {}) {
  if (!bookCatalogConfigured()) return { imported: 0, errors: [], ids: [], more: false }

  const term = String(query ?? '').trim()
  // Browsing reads as a shelf of new books; a search reads as relevance.
  const orderBy = requestedOrderBy === 'newest' ? 'newest' : term ? 'relevance' : 'newest'
  const wanted = Math.min(MAX_CATALOG_PAGES, Math.max(1, Number(pages) || 1))

  const identifier = parseBookIdentifier(term)
  const errors = []
  const ids = []
  let imported = 0
  let more = false

  // Google Books has no ASIN field: Open Library answers that lookup below.
  if (!(identifier && !isIsbnIdentifier(identifier))) {
    for (let index = 0; index < wanted; index += 1) {
      const offset = index * GOOGLE_PAGE_SIZE
      let books
      try {
        const loadGoogle = () =>
          searchGoogleBooks({
            query: term || 'subject:fiction',
            startIndex: offset,
            maxResults: GOOGLE_PAGE_SIZE,
            orderBy,
          })
        books = await (fresh ? loadGoogle() : cached(`google:${term.toLowerCase()}:${offset}:${orderBy}`, loadGoogle))
      } catch (error) {
        errors.push(error.message)
        break
      }

      for (const item of books.items) {
        saveCatalogItem(item)
        ids.push(item.tmdbId)
        imported += 1
      }

      // Google counts every match, so the button knows where the shelf ends. A
      // catalogue that sends no count falls back to a full page.
      const answered = offset + books.items.length
      more = books.totalItems ? books.totalItems > answered : books.items.length >= GOOGLE_PAGE_SIZE
      if (!more) break
    }
  }

  // The shelf asked for every page it will take, so the button has no work
  // left even when Google has more matches.
  if (wanted >= MAX_CATALOG_PAGES) more = false

  // Apple's catalogue needs a search word and has no browse shelf. Browsing
  // asks for "unabridged", which most audiobooks carry, so Discover opens with
  // both formats instead of an empty audiobook half. Each page imports 40 more.
  if (audiobooks) {
    const audioTerm = term || 'unabridged'
    try {
      const loadAudio = () => searchAudiobooks({ query: audioTerm, limit: 200 })
      const audio = await (fresh ? loadAudio() : cached(`audio:${audioTerm.toLowerCase()}`, loadAudio))
      for (const item of audio.items.slice(0, GOOGLE_PAGE_SIZE * wanted)) {
        saveCatalogItem(item)
        ids.push(item.tmdbId)
        imported += 1
      }
    } catch (error) {
      errors.push(error.message)
    }
  }

  // An ISBN or ASIN that neither catalogue knew still has Open Library, which
  // finds Kindle ASINs through the Amazon id its editions keep.
  if (identifier && imported === 0) {
    try {
      const found = await cached(`openlibrary:${identifier.kind}:${identifier.value}`, () =>
        searchOpenLibrary(identifier)
      )
      for (const item of found.items.slice(0, GOOGLE_PAGE_SIZE)) {
        saveCatalogItem(item)
        ids.push(item.tmdbId)
        imported += 1
      }
    } catch (error) {
      errors.push(error.message)
    }
  }

  return { imported, errors, ids, more, identifier }
}

/** The name of where a catalogue row came from. */
export function bookSourceName(media) {
  const id = String(media?.catalogId ?? '')
  if (id.startsWith('ol-')) return 'Open Library'
  if (!id) return 'Readarr'
  return media.mediaType === MediaType.AUDIOBOOK ? 'Apple Books' : 'Google Books'
}

/** The page that holds the book itself, for a row that Readarr does not have. */
export function externalBookUrl(media) {
  const id = String(media?.catalogId ?? '')
  if (!id) return null
  if (id.startsWith('ol-')) return `https://openlibrary.org${id.slice(3)}`
  return media.mediaType === MediaType.AUDIOBOOK
    ? `https://books.apple.com/audiobook/id${encodeURIComponent(id)}`
    : `https://books.google.com/books?id=${encodeURIComponent(id)}`
}

/** The settings page's "Save and test" button. */
export async function testBookCatalog() {
  try {
    await searchGoogleBooks({ query: 'discovarr', maxResults: 1 })
    return { ok: true, detail: 'Google Books is reachable' }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}
