import {
  clearLoginAttempts,
  clearedSessionCookie,
  createSession,
  credentialScope,
  currentUser,
  endSession,
  hasPermission,
  recordFailedLogin,
  requireAdmin,
  requirePermission,
  requireUser,
  sessionCookie,
  sessionToken,
} from './auth.js'
import { bookCatalogConfigured, importBookCatalog } from './bookcatalog.js'
import { parseBookIdentifier } from './bookident.js'
import { config } from './config.js'
import { APP_VERSION, MediaType, Permission, TokenScope } from './constants.js'
import {
  approveRequest,
  changePassword,
  countCatalog,
  createUserByAdmin,
  declineRequest,
  deleteRequest,
  getCatalog,
  getCatalogByIds,
  getMediaDetail,
  importTmdbTitle,
  listRequestsFor,
  markAvailable,
  requestMedia,
  retryRequest,
  updateSettings,
  updateUserByAdmin,
} from './core.js'
import * as store from './db.js'
import { HttpError, readBody, sendJson } from './http.js'
import { verifyPassword } from './passwords.js'
import { serviceOptions, serviceSummary } from './services.js'
import { followKey, isFollowing, toggleFollow, unfollowById, updateFollow } from './follows.js'
import { deviceLabel, pushPublicKey, readSubscription, sendTestPush } from './push.js'
import { textMatchesQuery } from './searchmatch.js'
import { searchPeople, searchTmdb, tmdbConfigured } from './tmdb.js'
import { syncLibrary, syncState } from './sync.js'

function parseType(value) {
  return [MediaType.MOVIE, MediaType.TV, MediaType.BOOK, MediaType.AUDIOBOOK].includes(value) ? value : 'all'
}

/**
 * A TV token lives in a device's plain storage, so it is deliberately narrower
 * than an account: it browses and files requests, but the handful of routes
 * below change the account itself and are refused.
 */
function requireAccountCredential(req) {
  if (credentialScope(req) === TokenScope.TV) {
    throw new HttpError(403, 'A TV token can browse and request, but not change the account')
  }
}

function publicUser(user) {
  if (!user) return null
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    role: user.role,
    permissions: user.permissions,
    quotaMovie: user.quotaMovie,
    quotaTv: user.quotaTv,
  }
}

export function registerApiRoutes(router) {
  router.get('/api/v1/health', ({ res }) => {
    sendJson(res, 200, {
      status: 'ok',
      version: APP_VERSION,
      build: {
        commit: config.build.commit,
        time: config.build.time,
      },
      uptimeSeconds: Math.round(process.uptime()),
      media: store.listMedia({}).length,
      setupRequired: store.countUsers() === 0,
      tmdb: tmdbConfigured() ? 'configured' : 'offline',
      // Public on purpose: the television asks this before it signs in, and a
      // non-admin cannot read /api/v1/settings. It says only that the shelf is
      // switched on, never the URL or key.
      books: serviceSummary('readarr').enabled || serviceSummary('shelfarr').enabled || bookCatalogConfigured(),
      sync: syncState().lastRun,
    })
  })

  router.post('/api/v1/auth/login', async ({ req, res }) => {
    const body = await readBody(req)
    const identifier = body.username ?? body.email ?? ''
    const user = store.findUserByLogin(identifier)

    if (!user || !(await verifyPassword(String(body.password ?? ''), user.passwordHash))) {
      const limit = recordFailedLogin(req, identifier)

      // The limiter decides what happens next; the audit row is what lets an
      // administrator tell an attack from a housemate who forgot their password.
      store.recordAudit(null, limit.allowed ? 'auth.login_failed' : 'auth.login_locked', String(identifier).slice(0, 120))

      if (!limit.allowed) {
        sendJson(
          res,
          429,
          { error: `Too many attempts. Try again in ${limit.retryAfterSeconds}s.` },
          { 'retry-after': String(limit.retryAfterSeconds) }
        )
        return
      }

      throw new HttpError(401, 'Incorrect username or password')
    }

    clearLoginAttempts(req, identifier)
    const token = createSession(user.id)
    sendJson(res, 200, { user: publicUser(user) }, { 'set-cookie': sessionCookie(token, req) })
  })

  router.post('/api/v1/auth/logout', ({ req, res }) => {
    // Clearing the cookie is not enough: the token is also deleted, or a copy
    // taken before signing out would keep working until it expired.
    endSession(req)
    sendJson(res, 200, { ok: true }, { 'set-cookie': clearedSessionCookie() })
  })

  router.get('/api/v1/auth/me', ({ req, res }) => {
    const user = currentUser(req)
    if (!user) throw new HttpError(401, 'Not signed in')
    sendJson(res, 200, { user: publicUser(user) })
  })

  router.post('/api/v1/auth/password', async ({ req, res }) => {
    requireAccountCredential(req)
    const user = requireUser(req)
    const body = await readBody(req)

    const result = await changePassword(user, body.currentPassword, body.newPassword, sessionToken(req))

    sendJson(res, 200, { ok: true, otherSessionsRevoked: result.revoked })
  })

  router.get('/api/v1/search', async ({ req, res, url }) => {
    const user = requireUser(req)
    const query = url.searchParams.get('query') ?? ''
    if (!query) return sendJson(res, 200, { results: [], authors: [], people: [] })

    const type = parseType(url.searchParams.get('type'))
    const bookType = type === MediaType.BOOK || type === MediaType.AUDIOBOOK
    const identifier = parseBookIdentifier(query)
    let identifierIds = null

    // Books are not on TMDB. Searching them means the local shelf, which the
    // Readarr sync or the Google Books catalogue fills; an "everything" search
    // adds both book formats to the TMDB results. An ISBN or ASIN search shows
    // the rows the identifier import just matched.
    if (bookType || type === 'all') {
      if (bookCatalogConfigured()) {
        const imported = await importBookCatalog({ query }).catch(() => null)
        if (identifier) identifierIds = imported?.ids ?? []
      }
    }

    const bookText = (item) =>
      [item.title, item.author, item.overview, item.publisher, ...(item.genres ?? [])]
        .map((value) => String(value ?? '').toLowerCase())
        .join(' ')
    const matchingBooks = () =>
      getCatalog({ type: 'all', userId: user.id })
        .filter((item) => {
          const isBook = item.mediaType === MediaType.BOOK || item.mediaType === MediaType.AUDIOBOOK
          if (!isBook) return false
          if (bookType) return item.mediaType === type
          return true
        })
        .filter((item) =>
          identifierIds
            ? identifierIds.includes(item.tmdbId)
            : textMatchesQuery(bookText(item), query)
        )

    const bookResultsFor = (list) =>
      list.filter((item) => item.mediaType === MediaType.BOOK || item.mediaType === MediaType.AUDIOBOOK)
    const authorEntries = (list) => {
      const found = new Map()
      for (const book of bookResultsFor(list)) {
        for (const raw of String(book.author ?? '').split(/[,;]/)) {
          const name = raw.trim()
          if (!name) continue
          const lower = name.toLowerCase()
          const entry = found.get(lower) ?? { name, count: 0 }
          entry.count += 1
          found.set(lower, entry)
        }
      }
      return [...found.values()]
        .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
        .slice(0, 4)
        .map((entry) => ({
          name: entry.name,
          count: entry.count,
          kind: 'author',
          key: followKey('author', entry.name),
          following: isFollowing(user.id, 'author', entry.name),
        }))
    }
    const personEntries = async () =>
      (await searchPeople(query).catch(() => [])).map((person) => ({
        id: person.id,
        name: person.name,
        profilePath: person.profilePath,
        department: person.department,
        knownFor: person.knownFor,
        kind: 'person',
        key: String(person.id),
        following: isFollowing(user.id, 'person', person.id),
      }))

    let results = []
    let authors = []
    let people = []

    if (bookType) {
      if (identifierIds) {
        results = getCatalogByIds(identifierIds, { type, userId: user.id })
      } else {
        results = matchingBooks()
        if (!results.length) results = getCatalog({ type, query, userId: user.id })
      }
      authors = authorEntries(results)
    } else if (!tmdbConfigured()) {
      // Without a TMDB key the catalog is still a usable answer; asking TMDB
      // would turn every search on an offline install into an error.
      const local = getCatalog({ type, query, userId: user.id })
      const films = local.filter(
        (item) => item.mediaType === MediaType.MOVIE || item.mediaType === MediaType.TV
      )
      const books = type === 'all' ? matchingBooks() : []
      const seen = new Set()
      results = []
      for (const item of [...books, ...films]) {
        const key = `${item.mediaType}:${item.tmdbId}`
        if (seen.has(key)) continue
        seen.add(key)
        results.push(item)
      }
      authors = authorEntries(books)
    } else {
      results = await searchTmdb(query, type)
      if (type === 'all') {
        const books = identifierIds
          ? getCatalogByIds(identifierIds, { type: 'all', userId: user.id })
          : matchingBooks()
        const seen = new Set(results.map((item) => `${item.mediaType}:${item.tmdbId}`))
        for (const book of books) {
          const key = `${book.mediaType}:${book.tmdbId}`
          if (!seen.has(key)) {
            seen.add(key)
            results.push(book)
          }
        }
      }
      authors = authorEntries(results)
      people = await personEntries()
    }

    sendJson(res, 200, { results, authors, people })
  })

  // The catalog is the household's, not the internet's: the HTML pages all
  // require a session, and this used to be the one door left open.
  router.get('/api/v1/media', async ({ req, res, url }) => {
    const user = requireUser(req)
    const type = parseType(url.searchParams.get('type'))
    const query = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
    const page = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1)
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 60) || 60))
    const identifier = parseBookIdentifier(query)
    let identifierIds = null
    if (
      identifier &&
      (type === 'all' || type === MediaType.BOOK || type === MediaType.AUDIOBOOK) &&
      bookCatalogConfigured()
    ) {
      const imported = await importBookCatalog({ query }).catch(() => null)
      identifierIds = imported?.ids ?? []
    }
    const total = identifierIds ? getCatalogByIds(identifierIds, { type, userId: user.id }).length : countCatalog({ type, query })
    const results = identifierIds
      ? getCatalogByIds(identifierIds, { type, userId: user.id, limit, offset: (page - 1) * limit })
      : getCatalog({ type, query, userId: user.id, limit, offset: (page - 1) * limit })

    sendJson(res, 200, {
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      totalResults: total,
      results,
    })
  })

  router.get('/api/v1/media/:id', ({ req, res, params }) => {
    const user = requireUser(req)
    sendJson(res, 200, getMediaDetail(Number(params.id), user.id))
  })

  router.patch('/api/v1/media/:id', ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'Approving requests requires permission')
    sendJson(res, 200, { media: markAvailable(Number(params.id), actor) })
  })

  router.get('/api/v1/request', ({ req, res, url }) => {
    const user = requireUser(req)
    const page = Number(url.searchParams.get('page') ?? 1)
    const take = Number(url.searchParams.get('take') ?? 20)
    const result = listRequestsFor(user, url.searchParams.get('filter') ?? 'all', { page, take })

    sendJson(res, 200, {
      page: result.page,
      totalPages: result.totalPages,
      totalResults: result.total,
      results: result.results,
    })
  })

  router.post('/api/v1/request', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)

    const request = await requestMedia({
      mediaId: body.mediaId ? Number(body.mediaId) : null,
      mediaType: body.mediaType,
      tmdbId: body.tmdbId ? Number(body.tmdbId) : null,
      userId: user.id,
      qualityProfileId: body.qualityProfileId ? Number(body.qualityProfileId) : null,
      profileIndex: Number.isInteger(body.profileIndex) ? body.profileIndex : null,
      seasonNumbers: Array.isArray(body.seasons) ? body.seasons.map(Number) : null,
    })

    sendJson(res, 201, { request })
  })

  router.post('/api/v1/request/:id/approve', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'Approving requests requires permission')
    sendJson(res, 200, { request: await approveRequest(Number(params.id), actor) })
  })

  router.post('/api/v1/request/:id/decline', ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'Declining requests requires permission')
    sendJson(res, 200, { request: declineRequest(Number(params.id), actor) })
  })

  router.post('/api/v1/request/:id/retry', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'Retrying requests requires permission')
    sendJson(res, 200, { request: await retryRequest(Number(params.id), actor) })
  })

  router.delete('/api/v1/request/:id', ({ req, res, params }) => {
    const user = requireUser(req)
    sendJson(res, 200, { request: deleteRequest(Number(params.id), user) })
  })

  router.post('/api/v1/sync', async ({ req, res }) => {
    requireAccountCredential(req)
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'Syncing requires permission')
    sendJson(res, 200, await syncLibrary({ actorId: actor.id }))
  })

  router.get('/api/v1/users', ({ req, res }) => {
    requirePermission(req, Permission.MANAGE_USERS, 'Managing users requires permission')
    sendJson(res, 200, { results: store.listUsers().map(publicUser) })
  })

  router.patch('/api/v1/users/:id', async ({ req, res, params }) => {
    requireAccountCredential(req)
    const actor = requirePermission(req, Permission.MANAGE_USERS, 'Managing users requires permission')
    const body = await readBody(req)
    const updated = updateUserByAdmin(
      Number(params.id),
      {
        role: body.role,
        permissions: body.permissions,
        quotaMovie: body.quotaMovie,
        quotaTv: body.quotaTv,
      },
      actor
    )
    sendJson(res, 200, { user: publicUser(updated) })
  })

  router.get('/api/v1/settings', ({ req, res }) => {
    requirePermission(req, Permission.MANAGE_SETTINGS, 'Changing settings requires permission')
    sendJson(res, 200, {
      settings: store.getSettings(),
      services: {
        sonarr: serviceSummary('sonarr'),
        radarr: serviceSummary('radarr'),
        readarr: serviceSummary('readarr'),
        shelfarr: serviceSummary('shelfarr'),
      },
      sync: syncState(),
    })
  })

  router.put('/api/v1/settings', async ({ req, res }) => {
    requireAccountCredential(req)
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'Changing settings requires permission')
    const body = await readBody(req)

    const settings = updateSettings(
      {
        appName: body.appName,
        tmdbApiKey: body.tmdbApiKey,
        syncIntervalMinutes: body.syncIntervalMinutes,
        notifications: body.notifications ?? {},
        radarr: body.radarr ?? {},
        sonarr: body.sonarr ?? {},
        readarr: body.readarr ?? {},
      },
      actor
    )

    sendJson(res, 200, { settings })
  })

  router.get('/api/v1/push', ({ req, res }) => {
    const user = requireUser(req)
    sendJson(res, 200, {
      publicKey: pushPublicKey(),
      events: user.notifyEvents,
      devices: store.listPushSubscriptions(user.id).map((device) => ({
        id: device.id,
        label: device.label,
        createdAt: device.createdAt,
        lastUsedAt: device.lastUsedAt,
      })),
    })
  })

  router.post('/api/v1/push/subscribe', async ({ req, res }) => {
    const user = requireUser(req)
    const subscription = readSubscription(await readBody(req))
    if (!subscription) throw new HttpError(400, 'That is not a usable push subscription')

    store.savePushSubscription({
      userId: user.id,
      ...subscription,
      label: deviceLabel(req.headers['user-agent']),
    })

    sendJson(res, 200, { ok: true, devices: store.listPushSubscriptions(user.id).length })
  })

  router.post('/api/v1/push/unsubscribe', async ({ req, res }) => {
    const user = requireUser(req)
    const endpoint = String((await readBody(req)).endpoint ?? '')

    store.deletePushSubscription({ endpoint, userId: user.id })
    sendJson(res, 200, { ok: true, devices: store.listPushSubscriptions(user.id).length })
  })

  router.post('/api/v1/push/test', async ({ req, res }) => {
    const user = requireUser(req)
    sendJson(res, 200, await sendTestPush(user.id))
  })

  router.get('/api/v1/follows', ({ req, res }) => {
    const user = requireUser(req)
    sendJson(res, 200, {
      results: store.listFollowsForUser(user.id).map((follow) => ({ ...follow, following: true })),
    })
  })

  router.post('/api/v1/follows', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const kind = body.kind === 'author' || body.kind === 'person' ? body.kind : ''
    const key = followKey(kind, body.key ?? body.name ?? body.id)
    if (!kind || !key) throw new HttpError(400, 'A follow needs kind and key')

    const existing = store.findFollow(user.id, kind, key)
    if (existing) {
      const follow =
        body.mode !== undefined || body.autoRequest !== undefined
          ? updateFollow(user, existing.id, { mode: body.mode, autoRequest: body.autoRequest })
          : existing
      sendJson(res, 200, { follow })
      return
    }

    const result = await toggleFollow(user, {
      kind,
      key,
      name: body.name ?? key,
      imagePath: body.imagePath,
      mode: body.mode,
      autoRequest: body.autoRequest,
    })
    sendJson(res, 201, { follow: result.follow })
  })

  router.patch('/api/v1/follows/:id', async ({ req, res, params }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const follow = updateFollow(user, Number(params.id), {
      mode: body.mode,
      autoRequest: body.autoRequest,
    })
    sendJson(res, 200, { follow })
  })

  router.delete('/api/v1/follows/:kind/:key', async ({ req, res, params }) => {
    const user = requireUser(req)
    const kind = params.kind === 'author' || params.kind === 'person' ? params.kind : ''
    const key = followKey(kind, params.key)
    if (!kind || !key) throw new HttpError(400, 'A follow needs kind and key')
    const existing = store.findFollow(user.id, kind, key)
    if (!existing) throw new HttpError(404, 'Follow not found')
    const removed = unfollowById(user, existing.id)
    sendJson(res, 200, { ok: true, follow: removed })
  })

  router.get('/api/v1/services/:kind/options', async ({ req, res, params }) => {
    requirePermission(req, Permission.MANAGE_SETTINGS, 'Changing settings requires permission')

    if (!['sonarr', 'radarr', 'readarr'].includes(params.kind)) throw new HttpError(404, 'Unknown service')

    try {
      sendJson(res, 200, await serviceOptions(params.kind))
    } catch (error) {
      throw new HttpError(502, error.message)
    }
  })
}
