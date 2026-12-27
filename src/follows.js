import { bookCatalogConfigured, importBookCatalog } from './bookcatalog.js'
import { MediaType } from './constants.js'
import * as store from './db.js'
import { HttpError } from './http.js'
import { pushLater } from './push.js'
import { personDetails } from './tmdb.js'

const AUTHOR_KINDS = new Set(['author', 'person'])
const MAX_NAME = 120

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

async function loadAuthorItems(follow) {
  if (bookCatalogConfigured()) {
    await importBookCatalog({
      query: `inauthor:"${follow.name}"`,
      pages: 1,
      audiobooks: true,
      orderBy: 'newest',
      fresh: true,
    }).catch(() => null)
  }

  const local = [
    ...store.listMedia({ type: MediaType.BOOK, query: follow.name, limit: 200 }),
    ...store.listMedia({ type: MediaType.AUDIOBOOK, query: follow.name, limit: 200 }),
  ].filter((item) => matchesAuthor(item.author, follow.name))

  const seen = new Set()
  const items = []
  for (const item of local) {
    const key = `book:${item.catalogId || item.tmdbId}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({
      key,
      title: item.title,
      href: `/media/${item.id}`,
      releaseDate: String(item.releaseDate ?? '').slice(0, 10),
      mediaType: item.mediaType,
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
  return items.length
}

export async function toggleFollow(user, { kind, key, name, imagePath = '' }) {
  if (!AUTHOR_KINDS.has(kind)) throw new HttpError(400, 'Unknown follow type')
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
  })
  store.recordAudit(user.id, 'follow.added', `${kind}: ${follow.name}`)

  try {
    await seedFollow(follow)
  } catch (error) {
    // The first update check will retry the baseline before it notifies.
    console.warn(`[discovarr] follow baseline skipped for ${follow.name}: ${error.message}`)
  }

  return { following: true, follow }
}

/**
 * Checks every followed author and actor. An item that was not in the baseline
 * creates one notification for that account and is recorded so it is sent once.
 */
export async function checkFollows() {
  const follows = store.listFollows()
  let checked = 0
  let added = 0
  let failed = 0

  for (const follow of follows) {
    try {
      const items = await loadFollowItems(follow)
      const known = new Set(store.listFollowItems(follow.id).map((item) => item.key))
      const baseline = known.size === 0

      for (const item of items) {
        if (known.has(item.key)) continue
        const isNew = store.addFollowItem({
          followId: follow.id,
          key: item.key,
          title: item.title,
          href: item.href,
          releaseDate: item.releaseDate,
          mediaType: item.mediaType,
        })
        if (!isNew || baseline) continue

        const kindLabel =
          follow.kind === 'author'
            ? `book by ${follow.name}`
            : `${item.mediaType === MediaType.TV ? 'series' : 'movie'} with ${follow.name}`
        const title = `New ${kindLabel}: ${item.title}`
        const body = item.releaseDate
          ? `Release date: ${item.releaseDate}.`
          : `New content from someone you follow.`
        store.createNotification({
          userId: follow.userId,
          kind: 'follow',
          title,
          body,
          href: item.href || (follow.kind === 'person' ? `/person/${follow.key}` : '/books'),
        })
        pushLater(follow.userId, 'follow', { title, body, href: item.href || '/' })
        added += 1
      }
      checked += 1
    } catch (error) {
      failed += 1
      console.warn(`[discovarr] follow check failed for ${follow.name}: ${error.message}`)
    }
  }

  const detail = `${checked} follow(s) checked, ${added} new item(s)${failed ? `, ${failed} could not be checked` : ''}`
  return { ok: true, detail }
}
