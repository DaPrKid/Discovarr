import { bookCatalogConfigured, importBookCatalog } from './bookcatalog.js'
import { MediaType } from './constants.js'
import { importTmdbTitle, requestMedia } from './core.js'
import * as store from './db.js'
import { HttpError } from './http.js'
import { deliverFollowEmail } from './notifications.js'
import { pushLater } from './push.js'
import { personDetails } from './tmdb.js'

const FOLLOW_KINDS = new Set(['author', 'person'])
const MODES = new Set(['upcoming', 'all'])
const MAX_NAME = 120
const RECENT_DAYS = 30

export function followKey(kind, value) {
  if (kind === 'author') return String(value ?? '').trim().toLowerCase().slice(0, MAX_NAME)
  if (kind === 'person') {
    const id = Number(value)
    return Number.isInteger(id) && id > 0 ? String(id) : ''
  }
  return ''
}

export function isFollowing(userId, kind, value) {
  if (!userId) return false
  const key = followKey(kind, value)
  if (!key) return false
  return Boolean(store.findFollow(userId, kind, key))
}

function cleanMode(value) {
  return MODES.has(value) ? value : 'upcoming'
}

function cleanBoolean(value) {
  return value === true || value === 'true' || value === 'on' || value === 1 || value === '1'
}

function authorParts(value) {
  return String(value ?? '')
    .split(/[,;]/)
    .map((name) => name.trim())
    .filter(Boolean)
}

function matchesAuthor(author, name) {
  const wanted = String(name ?? '').trim().toLowerCase()
  return authorParts(author).some((part) => part.toLowerCase() === wanted)
}

/** A work key so two editions of one book count as one item. */
function bookWorkKey(item, followName) {
  const title = String(item.title ?? '')
    .toLowerCase()
    .replace(/\s*[\(\[].*?[\)\]]\s*/g, ' ')
    .replace(/\b(?:book|volume|vol\.?)\s*\d+\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  return `work:${title}|${String(followName ?? '').trim().toLowerCase()}`
}

function legacyBookKey(item) {
  return `book:${item.catalogId || item.tmdbId}`
}

/** True for a future release or one released in the last 30 days. */
export function isUpcomingOrRecent(releaseDate, now = new Date()) {
  const date = String(releaseDate ?? '').trim().slice(0, 10)
  if (!date) return true
  const parsed = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(parsed)) return true
  const cutoff = now.getTime() - RECENT_DAYS * 24 * 60 * 60 * 1000
  return parsed >= cutoff
}

async function loadAuthorItems(follow) {
  if (bookCatalogConfigured()) {
    const imported = await importBookCatalog({
      query: `inauthor:"${follow.name}"`,
      pages: 1,
      audiobooks: true,
      orderBy: 'newest',
      fresh: true,
    }).catch(() => null)
    if (!imported || imported.imported === 0) {
      await importBookCatalog({
        query: follow.name,
        pages: 1,
        audiobooks: true,
        orderBy: 'newest',
        fresh: true,
      }).catch(() => null)
    }
  }

  const local = [
    ...store.listMedia({ type: MediaType.BOOK, query: follow.name, limit: 200 }),
    ...store.listMedia({ type: MediaType.AUDIOBOOK, query: follow.name, limit: 200 }),
  ]
    .filter((item) => matchesAuthor(item.author, follow.name))
    .sort((left, right) => String(right.releaseDate ?? '').localeCompare(String(left.releaseDate ?? '')))

  const seen = new Set()
  const items = []
  for (const item of local) {
    const key = bookWorkKey(item, follow.name)
    if (seen.has(key)) continue
    seen.add(key)
    items.push({
      key,
      legacyKey: legacyBookKey(item),
      title: item.title,
      href: `/media/${item.id}`,
      releaseDate: String(item.releaseDate ?? '').slice(0, 10),
      mediaType: item.mediaType,
      mediaId: item.id,
    })
  }
  return items
}

async function loadPersonItems(follow) {
  const person = await personDetails(follow.key, { fresh: true })
  return person.credits.map((credit) => {
    const local = store.getMediaByTmdb(credit.tmdbId, credit.mediaType)
    return {
      key: `${credit.mediaType}:${credit.tmdbId}`,
      title: credit.title ?? 'Untitled',
      href: local ? `/media/${local.id}` : `/title/${credit.mediaType}/${credit.tmdbId}`,
      releaseDate: String(credit.releaseDate ?? '').slice(0, 10),
      mediaType: credit.mediaType,
      tmdbId: credit.tmdbId,
      mediaId: local?.id ?? null,
    }
  })
}

function loadFollowItems(follow) {
  return follow.kind === 'author' ? loadAuthorItems(follow) : loadPersonItems(follow)
}

/** Puts what is already out today into the baseline, so only later items notify. */
async function seedFollow(follow) {
  const items = await loadFollowItems(follow)
  for (const item of items) {
    store.addFollowItem({
      followId: follow.id,
      key: item.key,
      title: item.title,
      href: item.href,
      releaseDate: item.releaseDate,
      mediaType: item.mediaType,
    })
  }
  store.touchFollowChecked(follow.id)
  return items.length
}

export async function toggleFollow(user, { kind, key, name, imagePath = '', mode, autoRequest }) {
  if (!FOLLOW_KINDS.has(kind)) throw new HttpError(400, 'Unknown follow type')
  const cleanKey = followKey(kind, key)
  const cleanName = String(name ?? '').trim().slice(0, MAX_NAME) || cleanKey
  if (!cleanKey || !cleanName) throw new HttpError(400, 'A name is required to follow')

  const existing = store.findFollow(user.id, kind, cleanKey)
  if (existing) {
    store.deleteFollow(existing.id)
    store.recordAudit(user.id, 'follow.removed', `${kind}: ${existing.name}`)
    return { following: false, follow: null }
  }

  const follow = store.createFollow({
    userId: user.id,
    kind,
    key: cleanKey,
    name: cleanName,
    imagePath: String(imagePath ?? '').trim().slice(0, 300),
    mode: cleanMode(mode),
    autoRequest: cleanBoolean(autoRequest),
  })
  store.recordAudit(
    user.id,
    'follow.added',
    `${kind}: ${follow.name} (${follow.mode}${follow.autoRequest ? ', auto request' : ''})`
  )

  try {
    await seedFollow(follow)
  } catch (error) {
    // The first update check will retry the baseline before it notifies.
    console.warn(`[discovarr] follow baseline skipped for ${follow.name}: ${error.message}`)
  }

  return { following: true, follow }
}

export function followForUser(user, id) {
  const follow = store.findFollowById(id)
  if (!follow || follow.userId !== Number(user?.id)) throw new HttpError(404, 'Follow not found')
  return follow
}

export function updateFollow(user, id, { mode, autoRequest } = {}) {
  const follow = followForUser(user, id)
  const updated = store.updateFollowSettings(follow.id, user.id, {
    mode: mode === undefined ? follow.mode : cleanMode(mode),
    autoRequest: autoRequest === undefined ? follow.autoRequest : cleanBoolean(autoRequest),
  })
  store.recordAudit(
    user.id,
    'follow.updated',
    `${follow.kind}: ${follow.name} (${updated.mode}${updated.autoRequest ? ', auto request' : ''})`
  )
  return updated
}

export function unfollowById(user, id) {
  const follow = followForUser(user, id)
  store.deleteFollowForUser(follow.id, user.id)
  store.recordAudit(user.id, 'follow.removed', `${follow.kind}: ${follow.name}`)
  return follow
}

function followItemLabel(follow, item) {
  return follow.kind === 'author'
    ? `book by ${follow.name}`
    : `${item.mediaType === MediaType.TV ? 'series' : 'movie'} with ${follow.name}`
}

async function autoRequestItem(follow, item) {
  let media = item.mediaId ? store.getMedia(item.mediaId) : null
  if (!media && item.tmdbId && (item.mediaType === MediaType.MOVIE || item.mediaType === MediaType.TV)) {
    media = store.getMediaByTmdb(item.tmdbId, item.mediaType)
    if (!media) media = await importTmdbTitle({ mediaType: item.mediaType, tmdbId: item.tmdbId })
  }
  if (!media) throw new Error('The title is not in the catalog yet')

  item.href = `/media/${media.id}`
  item.mediaId = media.id
  const request = await requestMedia({ mediaId: media.id, userId: follow.userId })
  store.recordAudit(follow.userId, 'follow.auto_request', `#${request.id} ${media.title} for ${follow.name}`)
  return { media, request }
}

/**
 * Checks every followed author and actor. An item that was not in the baseline
 * creates one notification for that account and is recorded so it is sent once.
 */
export async function checkFollows() {
  const follows = store.listFollows()
  let checked = 0
  let added = 0
  let requested = 0
  let failed = 0

  for (const follow of follows) {
    try {
      const items = await loadFollowItems(follow)
      const known = new Set(store.listFollowItems(follow.id).map((item) => item.key))
      const baseline = known.size === 0

      for (const item of items) {
        if (known.has(item.key)) continue
        // Older releases stored the catalogue id as the key. When that matches,
        // record the stable work key quietly so another edition is not new.
        if (item.legacyKey && known.has(item.legacyKey)) {
          store.addFollowItem({
            followId: follow.id,
            key: item.key,
            title: item.title,
            href: item.href,
            releaseDate: item.releaseDate,
            mediaType: item.mediaType,
          })
          known.add(item.key)
          continue
        }

        let requestNote = ''
        let requestFailed = ''
        if (!baseline && follow.autoRequest) {
          try {
            await autoRequestItem(follow, item)
            requestNote = ' Requested automatically.'
            requested += 1
          } catch (error) {
            requestFailed = error.message
            store.recordAudit(
              follow.userId,
              'follow.auto_request_failed',
              `${follow.name}: ${item.title} — ${error.message}`
            )
          }
        }

        const isNew = store.addFollowItem({
          followId: follow.id,
          key: item.key,
          title: item.title,
          href: item.href,
          releaseDate: item.releaseDate,
          mediaType: item.mediaType,
        })
        known.add(item.key)
        if (!isNew || baseline) continue

        // The default only alerts for upcoming or newly released items. Older
        // finds are still recorded, so changing to "all new" does not replay them.
        if (follow.mode !== 'all' && !isUpcomingOrRecent(item.releaseDate)) continue

        const title = `New ${followItemLabel(follow, item)}: ${item.title}`
        const body = `${item.releaseDate ? `Release date: ${item.releaseDate}.` : 'New content from someone you follow.'}${
          requestNote || (requestFailed ? ` Automatic request could not be filed: ${requestFailed}` : '')
        }`
        const href = item.href || (follow.kind === 'person' ? `/person/${follow.key}` : '/books')
        store.createNotification({
          userId: follow.userId,
          kind: 'follow',
          title,
          body,
          href,
        })
        pushLater(follow.userId, 'follow', { title, body, href })
        await deliverFollowEmail(follow.userId, { title, body, href }).catch((error) => {
          console.warn(`[discovarr] follow email failed for ${follow.name}: ${error.message}`)
        })
        added += 1
      }
      store.touchFollowChecked(follow.id)
      checked += 1
    } catch (error) {
      failed += 1
      console.warn(`[discovarr] follow check failed for ${follow.name}: ${error.message}`)
    }
  }

  const detail = `${checked} follow(s) checked, ${added} new item(s)${
    requested ? `, ${requested} requested automatically` : ''
  }${failed ? `, ${failed} could not be checked` : ''}`
  return { ok: true, detail }
}

// ---------------------------------------------------------------------------
// "More from people you follow" shelves
// ---------------------------------------------------------------------------

/** Names of the authors this account follows, in lower case. */
export function followedAuthorNames(userId) {
  return new Set(
    store
      .listFollowsForUser(userId)
      .filter((follow) => follow.kind === 'author')
      .map((follow) => follow.name.trim().toLowerCase())
  )
}

/** Titles from actors and other people this account follows, newest first. */
export async function followedPersonTitles(userId, { limit = 12 } = {}) {
  const follows = store.listFollowsForUser(userId).filter((follow) => follow.kind === 'person')
  if (!follows.length) return []

  const seen = new Set()
  const titles = []
  for (const follow of follows.slice(0, 8)) {
    try {
      const person = await personDetails(follow.key)
      for (const credit of person.credits) {
        const key = `${credit.mediaType}:${credit.tmdbId}`
        if (seen.has(key)) continue
        seen.add(key)
        titles.push(credit)
      }
    } catch {
      // A TMDB outage leaves the other follows on the shelf.
    }
  }

  return titles
    .sort((left, right) => String(right.releaseDate ?? '').localeCompare(String(left.releaseDate ?? '')))
    .slice(0, limit)
}
