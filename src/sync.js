import { MediaRequestStatus, MediaStatus, MediaType } from './constants.js'
import * as store from './db.js'
import { autoSendBookToKindle } from './kindle.js'
import { pushLater } from './push.js'
import { fetchLibrary, fetchShelfarrLibrary, hashId, matchKey, serviceSummary, titleMatchKey } from './services.js'

let running = false
let lastRun = null
let lastSummary = null
let lastError = null
let attempts = 0
let nextAttemptAt = null

/** Two minutes, doubling, capped at half an hour: a service that is down is
 * retried soon at first, then left alone instead of being hammered. */
export function backoffDelayMs(failures) {
  const step = Math.max(0, Number(failures) || 0)
  return Math.min(2 * 60_000 * 2 ** Math.max(0, step - 1), 30 * 60_000)
}

export function syncState() {
  return { running, lastRun, lastSummary, lastError, attempts, nextAttemptAt }
}

function applyLibraryItem(item) {
  // A whole item is one unit: media row, seasons, request completions and the
  // notifications that go with them.
  return store.withTransaction(() => applyLibraryItemNow(item))
}

function applyLibraryItemNow(item) {
  // A catalogue book asked for through Readarr stores the Readarr book id as
  // its external id, and Readarr returns that same id as tmdbId on its shelf.
  // Find the requested row first so it is updated instead of duplicated.
  const bookLike = item.mediaType === MediaType.BOOK || item.mediaType === MediaType.AUDIOBOOK
  const native = bookLike ? store.getMediaByTmdb(item.tmdbId, item.mediaType) : null
  let media = bookLike ? store.getMediaByExternalId(item.tmdbId, item.mediaType) : null
  if (!media) media = native
  // A catalogue book Readarr already held can leave its own Readarr row beside
  // the linked catalogue row. The second row keeps the same status and also
  // closes its requests, so the book does not read as missing on the shelf.
  const duplicate = bookLike && native && media && native.id !== media.id ? native : null
  let updated = false

  if (!media) {
    media = store.upsertTmdbMedia({
      tmdbId: item.tmdbId,
      mediaType: item.mediaType,
      title: item.title,
      overview: item.overview,
      author: item.author ?? '',
      releaseDate: item.releaseDate,
      genres: item.genres ?? [],
      posterPath: item.posterPath ?? null,
      seasons: (item.seasons ?? []).map((season) => ({ seasonNumber: season.seasonNumber })),
    })
    updated = true
  } else if (item.mediaType === MediaType.BOOK) {
    // Title, author, genres and the cover all live on the Readarr side, so a
    // later edit there has to reach the shelf the pages read.
    const changed =
      media.title !== item.title ||
      (media.overview ?? '') !== (item.overview ?? '') ||
      (media.author ?? '') !== (item.author ?? '') ||
      (media.releaseDate ?? null) !== (item.releaseDate ?? null) ||
      JSON.stringify(media.genres ?? []) !== JSON.stringify(item.genres ?? []) ||
      Boolean(item.posterPath && media.posterPath !== item.posterPath)

    if (changed) {
      store.upsertTmdbMedia({
        ...item,
        // Keep the row's own catalogue id and Google Books fields when the
        // shelf copy is a Readarr row linked to a catalogue book.
        tmdbId: media.tmdbId,
        mediaType: media.mediaType,
        posterPath: item.posterPath ?? media.posterPath,
        publisher: item.publisher ?? media.publisher ?? '',
        pageCount: item.pageCount ?? media.pageCount ?? null,
        catalogId: item.catalogId ?? media.catalogId ?? '',
        seasons: [],
      })
      updated = true
    }
  } else if (item.posterPath && media.posterPath !== item.posterPath) {
    // A seeded or imported row can gain artwork later; fill it without
    // touching the rest of the row.
    store.setMediaArtwork(media.id, item.posterPath, item.backdropPath ?? null)
    updated = true
  }

  if (media.status !== item.status) {
    store.setMediaStatus(media.id, item.status)
    updated = true
  }

  const seasons = store.listSeasons(media.id)
  for (const season of item.seasons ?? []) {
    const existing = seasons.find((candidate) => candidate.seasonNumber === season.seasonNumber)
    if (existing && existing.status !== season.status) {
      store.setSeasonStatus(media.id, season.seasonNumber, season.status)
      updated = true
    }
  }

  const wasAvailable = media.status === MediaStatus.AVAILABLE

  store.setMediaSyncedAt(media.id, new Date().toISOString())

  let { completed, watched } = completeRequests(media, item, wasAvailable)

  if (duplicate) {
    const duplicateWasAvailable = duplicate.status === MediaStatus.AVAILABLE
    if (duplicate.status !== item.status) store.setMediaStatus(duplicate.id, item.status)
    store.setMediaSyncedAt(duplicate.id, new Date().toISOString())
    const extra = completeRequests(duplicate, item, duplicateWasAvailable)
    completed += extra.completed
    watched += extra.watched
  }

  return { updated, completed, watched }
}

/**
 * Closes the requests and tells the watchers when a title reaches the library.
 * The *arr sync and the Shelfarr sync both end here, so a book that arrives
 * either way is reported the same.
 */
function completeRequests(media, item, wasAvailable) {
  // Complete active requests whose content is now in the library.
  let completed = 0
  for (const request of store.listRequestsForMedia(media.id)) {
    if (request.status !== MediaRequestStatus.PENDING && request.status !== MediaRequestStatus.APPROVED) continue

    const ready =
      item.mediaType === 'tv'
        ? (request.seasons ?? []).every((number) =>
            (item.seasons ?? []).some(
              (season) => season.seasonNumber === number && season.status === MediaStatus.AVAILABLE
            )
          )
        : item.status === MediaStatus.AVAILABLE

    if (ready) {
      store.setRequestStatus(request.id, MediaRequestStatus.COMPLETED, 'Available in the library (sync)')
      store.createNotification({
        userId: request.userId,
        kind: 'available',
        title: `${item.title} is now available`,
        body: 'The library sync found it on disk.',
        href: `/media/${media.id}`,
      })

      pushLater(request.userId, 'available', {
        title: `${item.title} is now available`,
        body: 'The library sync found it on disk.',
        href: `/media/${media.id}`,
      })
      // A requested ebook goes to the requester's default Kindle address when
      // the auto-send option is on. Audiobooks stay on the shelf.
      if (media.mediaType === MediaType.BOOK) autoSendBookToKindle(media.id, request.userId)
      completed += 1
    }
  }

  // Watching a title is a promise to be told, so the first sync that finds it in
  // the library notifies everybody who saved it.
  let watched = 0
  if (item.status === MediaStatus.AVAILABLE && !wasAvailable) {
    for (const watcher of store.listWatchers(media.tmdbId, media.mediaType)) {
      store.createNotification({
        userId: watcher.userId,
        kind: 'available',
        title: `${item.title} is now available`,
        body: 'It is on your watchlist and the library sync found it.',
        href: `/media/${media.id}`,
      })

      pushLater(watcher.userId, 'available', {
        title: `${item.title} is now available`,
        body: 'It is on your watchlist and the library sync found it.',
        href: `/media/${media.id}`,
      })
      watched += 1
    }
  }

  return { completed, watched }
}

/** A stable negative id for a Shelfarr book Discovarr has never seen. */
function shelfarrMediaId(item) {
  return hashId(`shelfarr:${item.shelfarrId ?? item.title}`)
}

/**
 * The Discovarr row for a Shelfarr book: the row the request was sent from,
 * then a row with the same title and author, and otherwise nothing.
 */
function findShelfarrMedia(item) {
  const byId = store.getMediaByExternalId(item.shelfarrId, item.mediaType)
  if (byId) return byId

  const wanted = titleMatchKey(item.title)
  if (!wanted) return null

  const author = matchKey(String(item.author ?? '').split(',')[0])
  const candidates = store
    .listMedia({ type: item.mediaType })
    .filter((media) => titleMatchKey(media.title) === wanted)

  if (candidates.length === 0) return null
  if (!author) return candidates[0]
  return candidates.find((media) => matchKey(media.author).includes(author)) ?? null
}

function applyShelfarrItem(item) {
  return store.withTransaction(() => applyShelfarrItemNow(item))
}

function applyShelfarrItemNow(item) {
  const existing = findShelfarrMedia(item)
  // A book added straight in Shelfarr has no Discovarr row yet. It gets one
  // with a negative id, the way a catalogue row does, so the shelf shows it.
  const media =
    existing ??
    store.upsertTmdbMedia({
      tmdbId: shelfarrMediaId(item),
      mediaType: item.mediaType,
      title: item.title,
      author: item.author,
      overview: item.overview,
      releaseDate: item.releaseDate,
      genres: [],
      posterPath: item.posterPath ?? null,
    })

  // A Shelfarr book that predates cover sync, or was matched by title, gains
  // the cover Shelfarr reports without touching the rest of the row.
  if (item.posterPath && !media.posterPath) store.setMediaArtwork(media.id, item.posterPath, null)

  // Keep Shelfarr's book id on the row so a later Send to Kindle can fetch
  // the file, including books matched by title rather than by id.
  const shelfarrId = Number(item.shelfarrId)
  if (Number.isInteger(shelfarrId) && shelfarrId > 0 && Number(media.externalId) !== shelfarrId) {
    store.setMediaExternalId(media.id, shelfarrId)
  }

  const wasAvailable = media.status === MediaStatus.AVAILABLE
  if (!wasAvailable) store.setMediaStatus(media.id, MediaStatus.AVAILABLE)
  store.setMediaSyncedAt(media.id, new Date().toISOString())

  const { completed, watched } = completeRequests(media, item, wasAvailable)
  return { updated: !existing || !wasAvailable, completed, watched }
}

export async function syncLibrary({ actorId = null, kinds = null } = {}) {
  if (running) return { ok: false, error: 'A sync is already running' }

  const list = Array.isArray(kinds) && kinds.length ? kinds : ['radarr', 'sonarr', 'readarr', 'shelfarr']
  running = true
  const summary = { started: new Date().toISOString(), services: {}, updated: 0, completed: 0, watched: 0, errors: [] }

  try {
    for (const kind of list) {
      const service = serviceSummary(kind)
      if (!service.enabled || !service.configured) {
        summary.services[kind] = 'skipped'
        continue
      }

      try {
        // Shelfarr answers with the books that have a file, so every row it
        // sends is available; the *arr services send their whole library.
        const shelfarr = kind === 'shelfarr'
        const items = shelfarr ? await fetchShelfarrLibrary() : await fetchLibrary(kind)
        summary.services[kind] = `${items.length} ${shelfarr ? 'books' : 'items'}`

        for (const item of items) {
          const result = shelfarr ? applyShelfarrItem(item) : applyLibraryItem(item)
          if (result.updated) summary.updated += 1
          summary.completed += result.completed
          summary.watched += result.watched
        }
      } catch (error) {
        summary.services[kind] = `error: ${error.message}`
        summary.errors.push(`${kind}: ${error.message}`)
      }
    }

    lastRun = new Date().toISOString()
    lastSummary = summary

    // A sync that reached every configured service counts as healthy even if
    // it had nothing to change; only real errors reset the backoff.
    if (summary.errors.length === 0) {
      attempts = 0
      nextAttemptAt = null
      lastError = null
    } else {
      attempts += 1
      lastError = summary.errors.join(' | ')
      nextAttemptAt = new Date(Date.now() + backoffDelayMs(attempts)).toISOString()
    }
    store.recordAudit(
      actorId,
      'sync.run',
      `updated ${summary.updated}, completed ${summary.completed}${
        summary.errors.length ? `, errors: ${summary.errors.join(' | ')}` : ''
      }`
    )

    return { ok: summary.errors.length === 0, summary }
  } finally {
    running = false
  }
}

/** Checks every minute and syncs when the configured interval has elapsed. */
export function startSyncScheduler() {
  return setInterval(async () => {
    const minutes = Number(store.getSetting('sync.intervalMinutes') ?? 30)
    if (!Number.isFinite(minutes) || minutes <= 0) return
    if (lastRun && Date.now() - Date.parse(lastRun) < minutes * 60 * 1000) return

    // After a failure the interval no longer applies: the backoff schedule
    // decides when to try again, so a restart loop cannot spin.
    if (nextAttemptAt && Date.now() < Date.parse(nextAttemptAt)) return

    const ready = ['radarr', 'sonarr', 'readarr', 'shelfarr'].some((kind) => {
      const service = serviceSummary(kind)
      return service.enabled && service.configured
    })
    if (!ready) return

    await syncLibrary().catch((error) => console.warn(`[discovarr] scheduled sync failed: ${error.message}`))
  }, 60_000).unref()
}
