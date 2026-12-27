import { randomBytes } from 'node:crypto'
import { backupPath, readBackup, restoreFromBytes, restoreFromFile, runScheduledBackup } from './backup.js'
import { clearLoginAttempts, clearedSessionCookie, createSession, currentUser, endSession, hashApiToken, hasPermission, recordFailedLogin, requirePermission, requireUser, sessionCookie, sessionToken, userForApiToken } from './auth.js'
import { buildReleaseCalendar } from './ics.js'
import { config } from './config.js'
import {
  TokenScope,
  MIN_PASSWORD_LENGTH,
  ACTIVE_REQUEST_STATUSES,
  ALL_PERMISSIONS,
  MEDIA_STATUS_LABEL,
  MediaStatus,
  MediaType,
  PERMISSION_LABELS,
  Permission,
  Role,
} from './constants.js'
import {
  addServiceProfile,
  approveRequest,
  changePassword,
  createFirstAdmin,
  createUserByAdmin,
  declineRequest,
  deleteRequest,
  deleteUserByAdmin,
  editServiceProfile,
  getCatalog,
  getCatalogByIds,
  getMediaDetail,
  listRequestsFor,
  markAvailable,
  quotaSummary,
  removeServiceProfile,
  requestMedia,
  retryRequest,
  saveServiceSelection,
  setDefaultServiceProfile,
  updateSettings,
  updateUserByAdmin,
} from './core.js'
import * as store from './db.js'
import { HttpError, parseCookies, readBody, readRawBody, redirect, sendHtml, sendJson } from './http.js'
import { verifyPassword } from './passwords.js'
import {
  createPlexPin,
  plexAccount,
  plexAuthUrl,
  plexLoginEnabled,
  plexPinToken,
  plexProfiles,
  plexSwitchProfile,
  plexWatchlist,
} from './plexauth.js'
import {
  activeServiceProfiles,
  downloadQueue,
  forgetServiceOptions,
  loadServiceOptions,
  serviceLookup,
  serviceSummary,
  testServiceConnection,
  testShelfarrConnection,
} from './services.js'
import {
  collectionDetails,
  collectionsFor,
  CONTENT_TYPE_IDS,
  contentTypeOptions,
  discoverPage,
  discoverQuery,
  genreList,
  networkOptions,
  networkWithLogo,
  providerChoices,
  personDetails,
  recommendedTitles,
  searchPage,
  searchPeople,
  searchTmdb,
  seasonDetails,
  studioOptions,
  studioWithLogo,
  titleDetails,
  tmdbConfigured,
  tmdbDetails,
  trendingPage,
  TYPE_GENRE_IDS,
} from './tmdb.js'
import { brandNames as resolveBrandNames, searchBrands } from './brands.js'
import {
  bookCatalogConfigured,
  bookSourceName,
  externalBookUrl,
  importBookCatalog,
  MAX_CATALOG_PAGES,
  testBookCatalog,
} from './bookcatalog.js'
import { parseBookIdentifier } from './bookident.js'
import { followKey, followedAuthorNames, followedPersonTitles, isFollowing, toggleFollow, unfollowById, updateFollow } from './follows.js'
import { textMatchesQuery } from './searchmatch.js'
import { cardKey, cardLinks, serviceLinks } from './watch.js'
import {
  forgetPlex,
  listPlexLibraries,
  plexEntries,
  plexEntryFor,
  testPlexConnection,
} from './plex.js'
import { syncLibrary, syncState } from './sync.js'
import { clearCache, pruneCache } from './cache.js'
import { flushCache } from './caches.js'
import { getJob, runJob, scheduleJob } from './jobs.js'
import { diagnosticsSnapshot } from './diagnostics.js'
import { importSettings, redactSettings } from './settingsfile.js'
import { sendTestMail } from './notifications.js'
import {
  addBookRecipient,
  kindleSendState,
  queueBookEmail,
  removeBookRecipient,
  retryBookEmail,
  sendTestBookEmail,
  setAccountKindleEmail,
  setDefaultBookRecipient,
} from './kindle.js'
import { upcomingTitles as loadUpcoming, trailerFor } from './tmdb.js'
import { updateNotifications } from './core.js'
import { APP_VERSION as BUILD_VERSION } from './constants.js'
import {
  applyFirstServiceDefaults,
  bookAppFromBody,
  loadOptionsForPage,
  permissionsFromBody,
  pushCard,
  serviceFromBody,
  SETTINGS_TABS,
  settingsBody,
  settingsFromBody,
} from './settings-pages.js'
import {
  alert,
  btnIcon,
  cardRequestDialog,
  collectionCard,
  escapeHtml,
  layout,
  mediaCard,
  pagination,
  poster,
  previewAttrs,
  requestAction,
  requestCard,
  statusBadge,
  formatBytes,
  formatDuration,
  kindleSendButton,
  THEME_NAMES,
  themeSelect,
} from './views.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function appName() {
  return store.getSetting('app.name')
}

function safeReturn(value, fallback = '/') {
  // A browser folds a backslash into a slash and drops control characters, so
  // '/\evil.example' and '//evil.example' both leave the site even though they
  // read like a path. Only a plain absolute path is handed back.
  if (typeof value !== 'string') return fallback
  if (value[0] !== '/' || value[1] === '/') return fallback
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback
  return value
}


function withMessage(path, key, text) {
  return `${path}${path.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(text)}`
}

function failure(res, returnTo, error) {
  if (!(error instanceof HttpError)) throw error
  redirect(res, withMessage(returnTo, 'err', error.message))
}

/** A form that was posted by the page itself, not by the browser. */
function wantsJson(req) {
  return String(req.headers?.accept ?? '').includes('application/json')
}

/** The answer for a posted form: JSON when script sent it, a redirect otherwise. */
function formDone(req, res, error = null) {
  if (error) {
    if (wantsJson(req)) {
      sendJson(res, error instanceof HttpError ? error.status : 500, {
        ok: false,
        error: error.message || 'Request failed',
      })
      return true
    }
    return false
  }

  if (wantsJson(req)) {
    sendJson(res, 200, { ok: true, notice: 'Request submitted' })
    return true
  }
  return false
}

function parseType(value) {
  return [MediaType.MOVIE, MediaType.TV, MediaType.BOOK, MediaType.AUDIOBOOK].includes(value) ? value : 'all'
}

function pageUser(req, res) {
  const user = currentUser(req)
  if (!user) {
    // An installation with no accounts at all sends visitors to the setup page
    // so the first administrator can be created. Signing in always lands on
    // Discover, so no return path is carried through the login form.
    redirect(res, store.countUsers() === 0 ? '/setup' : '/login')
    return null
  }
  return user
}

function render(res, status, { title, user = null, active = '', body }) {
  // Every page carries the same request dialog, so a Request button never has
  // to leave the page or fall back to a guessed quality profile.
  const requestDialog = user
    ? cardRequestDialog({
        movieProfiles: hasPermission(user, Permission.REQUEST_MOVIE) ? activeServiceProfiles('radarr') : [],
        tvProfiles: hasPermission(user, Permission.REQUEST_TV) ? activeServiceProfiles('sonarr') : [],
      })
    : ''

  sendHtml(
    res,
    status,
    layout({
      appName: appName(),
      title,
      user,
      active,
      body: `${body}${requestDialog}`,
      canManageSettings: user ? hasPermission(user, Permission.MANAGE_SETTINGS) : false,
    })
  )
}

function userPermissions(user) {
  return user ? { canManageRequests: hasPermission(user, Permission.MANAGE_REQUESTS), canManageSettings: hasPermission(user, Permission.MANAGE_SETTINGS), canManageUsers: hasPermission(user, Permission.MANAGE_USERS) } : {}
}

// ---------------------------------------------------------------------------
// Auth pages
// ---------------------------------------------------------------------------

function loginPage({ error, notice, plex = false }) {
  return layout({
    appName: appName(),
    title: 'Sign in',
    body: `<section class="auth">
      <h1>Sign in</h1>
      <p class="muted">Request and track media for your library.</p>
      ${alert({ error, notice })}
      <form method="post" action="/login" class="stack">
        <label>Username <input type="text" name="username" required autofocus autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="username or email" /></label>
        <label>Password <input type="password" name="password" required autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
        <button class="btn" type="submit">Sign in</button>
      </form>
      ${plex ? plexButton('Continue with Plex') : ''}
    </section>`,
  })
}

function setupPage({ appName, error, values = {}, plex = false }) {
  return layout({
    appName,
    title: 'Create your account',
    body: `<section class="auth">
      <h1>Welcome to ${escapeHtml(appName)}</h1>
      <p class="muted">No accounts exist yet. The first account you create is the administrator, and can invite everyone else.</p>
      ${alert({ error })}
      <form method="post" action="/setup" class="stack">
        <label>Email <input type="email" name="email" value="${escapeHtml(values.email ?? '')}" required autofocus inputmode="email" autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
        <label>Username <input type="text" name="username" value="${escapeHtml(values.username ?? '')}" required minlength="3" maxlength="40" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
        <label>Password <input type="password" name="password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
        <button class="btn" type="submit">Create administrator</button>
      </form>
      <p class="muted small">Sign in from then on with your username (or email) and password.</p>
      ${plex ? plexButton('Create my account with Plex') : ''}
    </section>`,
  })
}


// ---------------------------------------------------------------------------
// Signing in with Plex
// ---------------------------------------------------------------------------

const PLEX_PIN_COOKIE = 'discovarr_plex_pin'
const PLEX_TOKEN_COOKIE = 'discovarr_plex_token'
const PLEX_COOKIE_PATH = '/auth/plex'
const PLEX_COOKIE_MAX_AGE = 600

function shortLivedCookie(name, value, req, maxAge = PLEX_COOKIE_MAX_AGE) {
  const forwarded = String(req?.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
  const secure = config.cookieSecure || forwarded === 'https'

  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${PLEX_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ')
}

function clearShortCookie(name) {
  return `${name}=; Path=${PLEX_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=0`
}

/** The public origin the browser used, so Plex can send it back here. */
function requestOrigin(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
  const proto = forwardedProto || (config.cookieSecure ? 'https' : 'http')
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '127.0.0.1')
    .split(',')[0]
    .trim()

  return `${proto}://${host}`
}

function plexButton(label) {
  return `<div class="auth-alt">
    <p class="muted small">or use the Plex account your library is shared with</p>
    <a class="btn btn-plex" href="/auth/plex">${escapeHtml(label)}</a>
  </div>`
}

function initialsOf(text) {
  const parts = String(text ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return 'P'
  return parts.slice(0, 2).map((part) => part[0].toUpperCase()).join('')
}

function plexProfilePage({ profiles, error = '' }) {
  const card = (profile) => {
    const who = `<span class="plex-avatar" aria-hidden="true">${escapeHtml(initialsOf(profile.title))}</span>
            <span class="plex-profile-name">${escapeHtml(profile.title)}</span>
            ${profile.admin ? '<span class="muted small">owner</span>' : ''}`

    // A profile with a Plex Home PIN keeps it, so nobody borrows the rights of
    // whichever profile in the household happens to be unlocked.
    if (profile.protected) {
      return `<div class="plex-profile plex-profile-locked">
            ${who}
            <input class="plex-pin" type="password" name="pin-${escapeHtml(profile.uuid)}" inputmode="numeric"
              autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done" maxlength="4" pattern="[0-9]*" placeholder="PIN"
              aria-label="PIN for ${escapeHtml(profile.title)}" />
            <button class="btn btn-sm" type="submit" name="uuid" value="${escapeHtml(profile.uuid)}">Sign in</button>
          </div>`
    }

    return `<button class="plex-profile" type="submit" name="uuid" value="${escapeHtml(profile.uuid)}">
            ${who}
          </button>`
  }

  return layout({
    appName: appName(),
    title: 'Choose a profile',
    body: `<section class="auth auth-wide">
      <h1>Who's watching?</h1>
      <p class="muted">Pick the profile this Discovarr account belongs to. A profile with a PIN asks for it first.</p>
      ${error ? `<p class="alert alert-err">${escapeHtml(error)}</p>` : ''}
      <form method="post" action="/auth/plex/profile">
        <div class="plex-profiles">${profiles.map(card).join('')}</div>
      </form>
    </section>`,
  })
}

function uniqueUsername(base) {
  const clean =
    String(base ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '')
      .replace(/^[._-]+/, '') || 'plex'
  const trimmed = clean.slice(0, 30)
  if (!store.findUserByUsername(trimmed)) return trimmed

  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${trimmed.slice(0, 27)}-${suffix}`
    if (!store.findUserByUsername(candidate)) return candidate
  }

  return `plex-${randomBytes(4).toString('hex')}`
}

/** The local account behind a Plex profile, created on first sign-in. */
function localUserForPlex(account) {
  const plexId = String(account.id ?? '').trim()

  if (plexId) {
    const linked = store.findUserByPlexId(plexId)
    if (linked) return linked
  }

  const email = String(account.email ?? '').trim().toLowerCase()
  if (email) {
    const existing = store.findUserByEmail(email)
    // An administrator links a Plex account deliberately, never just because
    // whoever owns that address on plex.tv signs in.
    if (existing && existing.role !== Role.ADMIN) {
      store.linkUserPlex(existing.id, plexId)
      return store.findUserById(existing.id)
    }
  }

  const firstAccount = store.countUsers() === 0
  const address =
    email && !store.findUserByEmail(email) ? email : `${plexId || randomBytes(6).toString('hex')}@plex.local`

  const created = store.createUser({
    email: address,
    username: uniqueUsername(account.username || account.title || 'plex'),
    // Plex is the only way in for this account, so the password is unknowable.
    password: randomBytes(24).toString('base64url'),
    role: firstAccount ? Role.ADMIN : Role.USER,
    permissions: firstAccount ? ALL_PERMISSIONS : DEFAULT_USER_PERMISSIONS,
  })

  store.linkUserPlex(created.id, plexId)
  return store.findUserById(created.id)
}

/**
 * Copies the Plex profile's watchlist into the local one. Sign-in never waits
 * for Plex's discovery host, and only titles that are not already saved are
 * added, so signing in twice changes nothing.
 */
async function importPlexWatchlist(user, token) {
  if (store.getSetting('plex.importWatchlist') !== 'true') return 0

  try {
    const items = await plexWatchlist(token)
    let imported = 0

    for (const item of items) {
      if (store.isWatched(user.id, item.tmdbId, item.mediaType)) continue
      store.toggleWatchlist(user.id, item)
      imported += 1
    }

    if (imported) store.recordAudit(user.id, 'watchlist.plex_import', `${imported} title(s) from Plex`)
    return imported
  } catch (error) {
    // A watchlist Plex will not share is not a reason to fail the sign-in.
    console.warn(`[discovarr] Plex watchlist import failed: ${error.message}`)
    return 0
  }
}

async function finishPlexSignIn({ req, res, token, profile = null }) {
  let account = null
  try {
    account = await plexAccount(token)
  } catch {
    account = null
  }

  if (!account?.id && profile) {
    account = { id: `home-${profile.uuid}`, username: profile.title, email: '', title: profile.title }
  }

  const user = localUserForPlex(account ?? { id: '', username: 'plex', email: '', title: 'Plex user' })
  const session = createSession(user.id)
  store.recordAudit(user.id, 'auth.plex_login', account?.username || user.username)

  // The profile's token is only in hand right now, so this is the moment its
  // watchlist can be copied over.
  void importPlexWatchlist(user, token)

  redirect(res, '/', {
    'set-cookie': [
      sessionCookie(session, req),
      clearShortCookie(PLEX_PIN_COOKIE),
      clearShortCookie(PLEX_TOKEN_COOKIE),
    ],
  })
}

// ---------------------------------------------------------------------------
// Discover and detail
// ---------------------------------------------------------------------------

const BROWSE_LINKS = Object.freeze([
  ['networks', '/networks', 'Networks'],
  ['studios', '/studios', 'Studios'],
  ['movie-genres', '/genres/movie', 'Movie Genres'],
  ['tv-genres', '/genres/tv', 'Series Genres'],
  ['recommendations', '/recommendations', 'Recommendations'],
])

const SORT_TABS = Object.freeze([
  ['popular', 'Popular'],
  ['new', 'Recently released'],
  ['upcoming', 'Upcoming'],
  ['rating', 'Highest rated'],
])

const LANGUAGES = Object.freeze([
  ['', 'Any language'],
  ['en', 'English'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['hi', 'Hindi'],
  ['pt', 'Portuguese'],
  ['zh', 'Chinese'],
  ['sv', 'Swedish'],
  ['da', 'Danish'],
  ['no', 'Norwegian'],
])

const RATINGS = Object.freeze([
  ['', 'Any rating'],
  ['6', '6 or more'],
  ['7', '7 or more'],
  ['8', '8 or more'],
  ['9', '9 or more'],
])

const VOTES = Object.freeze([
  ['', 'Any votes'],
  ['100', '100+ votes'],
  ['500', '500+ votes'],
  ['1000', '1,000+ votes'],
  ['5000', '5,000+ votes'],
])

// Titles per page in the Discover and browse grids.
const PER_PAGE = 24
/** Two rows of book covers fill the window; twelve keeps the shelf on one screen. */
const BOOK_PER_PAGE = 12

function sortKey(value) {
  return SORT_TABS.some(([key]) => key === value) ? value : 'popular'
}

function pageNumber(value) {
  const page = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(page) && page > 0 ? page : 1
}

/**
 * Multi-select filters arrive either repeated (?genre=18&genre=35, straight
 * from the toggles) or joined (?genre=18,35 from the pager), so both shapes
 * are flattened into one list of ids.
 */
function parseIds(value) {
  const parts = [].concat(value ?? []).flatMap((entry) => String(entry).split(/[,|]/))
  return [...new Set(parts.map((part) => part.trim()).filter((part) => /^\d+$/.test(part)))]
}

/** Content-type switches (?kind=anime) are named, not numbered. */
function parseKinds(value) {
  const parts = [].concat(value ?? []).flatMap((entry) => String(entry).split(','))
  return [...new Set(parts.map((part) => part.trim()).filter((part) => CONTENT_TYPE_IDS.has(part)))]
}

/** Reads the right-hand filter panel out of the query string. */
function filtersFromParams(params) {
  const number = (key, min, max) => {
    const value = Number.parseInt(String(params.get(key) ?? ''), 10)
    return Number.isFinite(value) && value >= min && value <= max ? value : null
  }

  const language = String(params.get('lang') ?? '')
  return {
    kinds: parseKinds(params.getAll('kind')),
    genres: parseIds(params.getAll('genre')),
    networks: parseIds(params.getAll('network')),
    providers: parseIds(params.getAll('provider')),
    studios: parseIds(params.getAll('studio')),
    // A film-only switch: only titles that belong to a collection.
    collections: params.get('collections') === '1',
    // Only media whose file is already downloaded.
    available: ['1', 'on', 'true'].includes(String(params.get('available') ?? '')),
    from: number('from', 1900, 2100),
    to: number('to', 1900, 2100),
    rating: number('rating', 0, 10),
    votes: number('votes', 0, 100000),
    language: /^[a-z]{2}$/.test(language) ? language : '',
    sort: sortKey(params.get('sort')),
  }
}

function hasFilters(filters) {
  return Boolean(
    filters.kinds.length ||
    filters.genres.length ||
      filters.networks.length ||
      filters.providers.length ||
      filters.studios.length ||
      filters.collections ||
      filters.available ||
      filters.from ||
      filters.to ||
      filters.rating ||
      filters.votes ||
      filters.language
  )
}

/** The saved discover language and hide switches, read once per grid. */
function discoverPreferences() {
  const settings = store.getSettings()
  return {
    languages: String(settings['discover.languages'] ?? '')
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean),
    hideAvailable: settings['discover.hideAvailable'] === 'true',
    hideBlocklisted: settings['discover.hideBlocklisted'] === 'true',
    hideRequested: settings['discover.hideRequested'] === 'true',
  }
}

/** Applies the discover language and hide switches to a TMDB result list. */
function filterDiscoverItems(items) {
  if (!Array.isArray(items) || !items.length) return items
  const prefs = discoverPreferences()
  if (!prefs.languages.length && !prefs.hideAvailable && !prefs.hideBlocklisted && !prefs.hideRequested) {
    return items
  }

  const requested = prefs.hideRequested ? store.listRequestedMediaKeys() : null
  const needsLocal = prefs.hideAvailable || prefs.hideBlocklisted
  return items.filter((item) => {
    if (prefs.languages.length && item.originalLanguage && !prefs.languages.includes(item.originalLanguage)) {
      return false
    }

    if (needsLocal) {
      const local = store.getMediaByTmdb(item.tmdbId, item.mediaType)
      if (prefs.hideAvailable && local?.status === MediaStatus.AVAILABLE) return false
      if (prefs.hideBlocklisted && local?.status === MediaStatus.BLOCKLISTED) return false
    }
    if (prefs.hideRequested && requested?.has(`${item.mediaType}:${item.tmdbId}`)) return false
    return true
  })
}

/** The filter state as query parameters, for page links and the pager. */
function filterParams(filters) {
  return {
    kind: filters.kinds.join(','),
    genre: filters.genres.join(','),
    network: filters.networks.join('|'),
    provider: filters.providers.join('|'),
    studio: filters.studios.join('|'),
    collections: filters.collections ? '1' : '',
    available: filters.available ? '1' : '',
    sort: filters.sort === 'popular' ? '' : filters.sort,
    from: filters.from ?? '',
    to: filters.to ?? '',
    rating: filters.rating ?? '',
    votes: filters.votes ?? '',
    lang: filters.language,
  }
}

/** Builds a query string, dropping empty values so links stay tidy. */
function browseHref(basePath, params = {}) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue
    search.set(key, String(value))
  }
  return `${basePath}${search.size ? `?${search}` : ''}`
}

function browseNav(browse) {
  return `<aside class="browse-nav">
    <div class="browse-head">
      <p class="browse-heading">Browse</p>
      <button class="panel-hide" type="button" data-panel="nav" aria-pressed="true" aria-label="Hide menu" title="Hide menu">${btnIcon('arrowLeft')}</button>
    </div>
    <a class="browse-link ${browse ? '' : 'is-active'}" href="/">Discover</a>
    ${BROWSE_LINKS.map(
      ([key, href, label]) =>
        `<a class="browse-link ${browse === key ? 'is-active' : ''}" href="${href}">${label}</a>`
    ).join('')}
  </aside>`
}

function discoverLayout(browse, body, rail = '') {
  return layoutWithNav(browseNav(browse), body, rail)
}

/** The Discover frame, for a page that brings its own Browse column. */
function layoutWithNav(nav, body, rail = '') {
  // Each sidebar hides itself from a button in its own header. These two only
  // appear while a panel is folded away, so there is always a way back without
  // a strip of controls taking up room above the grid.
  const restore = `<div class="panel-restore">
      <button class="panel-toggle" type="button" data-panel="nav" aria-pressed="false" aria-label="Show menu" title="Show menu">${btnIcon('menu')}Menu</button>
      ${
        rail
          ? `<button class="panel-toggle" type="button" data-panel="rail" aria-pressed="false" aria-label="Show filters" title="Show filters">Filters</button>`
          : ''
      }
    </div>`

  // On a phone the two sidebars become sheets over the grid, and the scrim is
  // what closes them when a tap lands anywhere else.
  return `<div class="discover${rail ? ' has-rail' : ''}">${nav}<div class="discover-main">${restore}${body}</div>${rail}<div class="drawer-scrim" data-drawer-scrim hidden></div></div>`
}

function plexFor(plex, mediaType, tmdbId) {
  return plexEntryFor(plex, mediaType, tmdbId)
}

/** A poster grid, with each title linked to its local record when it exists. */
/** How many pages of results the collections view reads to fill its grid. */
const COLLECTION_SCAN_PAGES = 3

/**
 * The sets behind a filtered browse. One page of films holds two or three
 * franchises, which left the grid nearly empty; the scan reads a few pages of
 * results and groups every film, so the collections view fills the page the way
 * the film grid does.
 */
async function scanCollections({ mediaType, filters, first = [], totalPages = 1 }) {
  const films = [...first]
  const last = Math.min(COLLECTION_SCAN_PAGES, Math.max(1, Number(totalPages) || 1))

  for (let page = 2; page <= last; page += 1) {
    try {
      const more = await discoverPage(mediaType, discoverQuery(mediaType, filters, filters.sort), {
        page,
        sort: filters.sort,
      })
      if (!more.items.length) break
      films.push(...more.items)
    } catch {
      // A later page failing still leaves a usable grid from the pages we have.
      break
    }
  }

  return { films: films.length, collections: await collectionsFor(films) }
}

function mediaGrid(items, { returnTo = '/', plex = {}, badges = new Map(), user = null } = {}) {
  if (!items.length) return '<p class="empty">Nothing found.</p>'

  return `<div class="grid" data-fill>${items
    .map((item) => {
      const local = store.getMediaByTmdb(item.tmdbId, item.mediaType)
      return mediaCard(item, {
        returnTo,
        local,
        plex: plexFor(plex, item.mediaType, item.tmdbId),
        watch: badges.get(cardKey(item.mediaType, item.tmdbId)) ?? null,
        user,
      })
    })
    .join('')}</div>`
}

function brandLogo(name, logoPath) {
  const inner = logoPath
    ? `<img src="${escapeHtml(artwork(logoPath, 'w154'))}" alt="${escapeHtml(name)} logo" loading="lazy" />`
    : `<span class="logo-fallback">${escapeHtml(initials(name))}</span>`

  return `<span class="brand-logo">${inner}</span>`
}

function toggleField(name, value, label, checked) {
  const type = name === 'type' ? 'radio' : 'checkbox'
  return `<label class="toggle"><input type="${type}" name="${escapeHtml(name)}" value="${escapeHtml(
    value
  )}"${checked ? ' checked' : ''} /><span>${escapeHtml(label)}</span></label>`
}

function selectField(name, label, options, current) {
  const value = current === null || current === undefined ? '' : String(current)
  const known = options.some(([option]) => option === value)

  return `<label class="rail-field">${escapeHtml(label)}
    <select name="${escapeHtml(name)}">
      ${known ? '' : `<option value="${escapeHtml(value)}" selected>${escapeHtml(value || 'Any')}</option>`}
      ${options
        .map(
          ([option, text]) =>
            `<option value="${escapeHtml(option)}" ${option === value ? 'selected' : ''}>${escapeHtml(text)}</option>`
        )
        .join('')}
    </select>
  </label>`
}

/**
 * Networks and studios are long enough to bury everything under them, so they
 * get a capped list with a search box and a button for the rest. The page
 * script does the folding; without it every entry is simply visible.
 */
function brandToggleList(name, label, options, selected) {
  const limit = 8
  const noun = label.toLowerCase()
  const items = options.map((option) =>
    toggleField(name, option.id, option.name, selected.some((id) => String(id) === String(option.id)))
  )

  // data-brand-remote is the live lookup: TMDB holds thousands of networks and
  // companies, far too many to print here, so a name the list does not carry is
  // asked for when the search finds nothing.
  return `<div class="toggle-brand" data-brand-list data-brand-limit="${limit}" data-brand-name="${escapeHtml(
    name
  )}" data-brand-remote="/search/brands?kind=${escapeHtml(name)}">
    <label class="toggle-search">
      <span class="toggle-search-label">Search ${escapeHtml(noun)}</span>
      <input type="search" placeholder="Search ${escapeHtml(noun)}…" data-brand-search enterkeyhint="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
    </label>
    <div class="toggle-list toggle-scroll" data-brand-items>${items.join('')}</div>
    <p class="toggle-empty muted small" data-brand-empty hidden>No ${escapeHtml(noun)} match that search.</p>
    <div class="toggle-brand-found" data-brand-found hidden>
      <p class="muted small" data-brand-note hidden></p>
      <div class="toggle-list" data-brand-results></div>
    </div>
    ${
      items.length > limit
        ? `<button class="btn btn-sm btn-ghost toggle-more" type="button" data-brand-more aria-expanded="false">Show all ${items.length} ${escapeHtml(noun)}</button>`
        : ''
    }
  </div>`
}

function toggleList(name, options, selected, scroll = false) {
  return `<div class="toggle-list${scroll ? ' toggle-scroll' : ''}">${options
    .map((option) =>
      toggleField(name, option.id, option.name, selected.some((id) => String(id) === String(option.id)))
    )
    .join('')}</div>`
}

function railGroup(title, count, open, body) {
  if (!body) return ''

  return `<details class="rail-group" data-group="${escapeHtml(title)}"${open ? ' open' : ''}>
    <summary>${escapeHtml(title)}${count ? `<span class="rail-count">${escapeHtml(count)}</span>` : ''}</summary>
    ${body}
  </details>`
}

/**
 * The right-hand filter panel: genres, studios and networks as toggles, plus
 * year, rating, vote, language and sort controls. It is a plain GET form, so it
 * works without JavaScript; the page script applies it on every change.
 */
async function filterRail({
  action,
  mediaType,
  filters,
  genres,
  networks = [],
  providers = [],
  studios = [],
  types = [],
  typeSwitch = false,
  clearHref,
}) {
  const isTv = mediaType === MediaType.TV
  // Series are filtered by the date they first aired and films by their release
  // date, so the year boxes move into their own group for television.
  const advancedCount = [
    isTv ? '' : filters.from,
    isTv ? '' : filters.to,
    filters.rating,
    filters.votes,
    filters.language,
    filters.sort !== 'popular' ? '1' : '',
  ].filter(Boolean).length

  const yearField = (label, fromLabel, toLabel) => `<div class="rail-field">
      <span>${escapeHtml(label)}</span>
      <div class="rail-years">
        <input type="number" name="from" inputmode="numeric" min="1900" max="2100" step="1" placeholder="From" aria-label="${escapeHtml(
          fromLabel
        )}" value="${filters.from ?? ''}" />
        <span class="muted small">–</span>
        <input type="number" name="to" inputmode="numeric" min="1900" max="2100" step="1" placeholder="To" aria-label="${escapeHtml(
          toLabel
        )}" value="${filters.to ?? ''}" />
      </div>
    </div>`

  const advanced = `<div class="rail-advanced">
    ${isTv ? '' : yearField('Released between', 'Released from year', 'Released up to year')}
    ${selectField('rating', 'Minimum rating', RATINGS, filters.rating ?? '')}
    ${selectField('votes', 'Minimum votes', VOTES, filters.votes ?? '')}
    ${selectField('lang', 'Original language', LANGUAGES, filters.language)}
    ${selectField('sort', 'Sort by', SORT_TABS, filters.sort)}
  </div>`

  // A brand picked from a live search is not in the hand-written list, so its
  // name is looked up and it is put first, ticked: a filter that cannot be seen
  // cannot be removed either.
  const brandOptions = async (kind, options, chosen) => {
    const known = new Set(options.map((option) => String(option.id)))
    const resolved = await resolveBrandNames(kind, chosen).catch(() => [])
    return [...resolved.filter((item) => !known.has(String(item.id))), ...options]
  }

  const brandGroup =
    mediaType === MediaType.MOVIE
      ? railGroup(
          'Studios',
          filters.studios.length,
          filters.studios.length > 0,
          brandToggleList(
            'studio',
            'Studios',
            await brandOptions('studio', studios, filters.studios),
            filters.studios
          )
        )
      : railGroup(
          'Networks',
          filters.networks.length,
          filters.networks.length > 0,
          brandToggleList(
            'network',
            'Networks',
            await brandOptions('network', networks, filters.networks),
            filters.networks
          )
        )

  // Streaming services sit beside the networks they are not: a service is a
  // watch provider, so its filter asks TMDB what is available on it here. Films
  // stream as well as series, so this group is on the studio pages too.
  const streamingGroup = railGroup(
    'Streaming services',
    filters.providers.length,
    filters.providers.length > 0,
    brandToggleList(
      'provider',
      'Streaming services',
      await brandOptions('provider', providers, filters.providers),
      filters.providers
    )
  )

  // The broadcast window: only series have an air date to filter on.
  const airedGroup = isTv
    ? railGroup(
        'Aired on TV',
        filters.from || filters.to ? '1' : '',
        true,
        yearField('First aired between', 'First aired from year', 'First aired up to year')
      )
    : ''

  const typeRow = typeSwitch
    ? `<div class="rail-types" role="group" aria-label="Media type">
        ${toggleField('type', MediaType.MOVIE, 'Movies', mediaType === MediaType.MOVIE)}
        ${toggleField('type', MediaType.TV, 'Series', mediaType === MediaType.TV)}
      </div>`
    : ''

  // TMDB has no collections for series, so the switch only appears for films.
  const collectionRow =
    mediaType === MediaType.MOVIE
      ? `<div class="rail-collections">${toggleField(
          'collections',
          '1',
          'Collections only',
          Boolean(filters.collections)
        )}</div>`
      : ''

  // The library's downloaded titles, not the whole TMDB catalogue.
  const availableRow = `<div class="rail-collections">${toggleField(
    'available',
    '1',
    'Available only',
    Boolean(filters.available)
  )}</div>`

  // data-sheet-field carries the open sheet through the submit: ticking a
  // network reloads this page, and the panel has to come back up with it.
  return `<form class="filter-rail" method="get" action="${escapeHtml(action)}" data-filter-form>
    <input type="hidden" name="sheet" value="" data-sheet-field />
    <div class="rail-head">
      <strong>Filters</strong>
      <div class="rail-head-actions">
        <a class="rail-clear" href="${escapeHtml(clearHref ?? action)}">Clear all</a>
        <button class="panel-hide" type="button" data-panel="rail" aria-pressed="true" aria-label="Hide filters" title="Hide filters">${btnIcon('arrowRight')}</button>
      </div>
    </div>
    ${typeRow}
    ${collectionRow}
    ${availableRow}
    ${railGroup('Type', filters.kinds.length, filters.kinds.length > 0, toggleList('kind', types, filters.kinds))}
    ${railGroup(
      'Genres',
      filters.genres.length,
      true,
      toggleList(
        'genre',
        genres.filter((genre) => !TYPE_GENRE_IDS.has(Number(genre.id))),
        filters.genres
      )
    )}
    ${brandGroup}
    ${streamingGroup}
    ${airedGroup}
    ${railGroup('Advanced', advancedCount, advancedCount > 0, advanced)}
    <button class="btn btn-sm rail-apply" type="submit">Apply filters</button>
    <p class="muted small">Toggles apply straight away; year and number fields with the button.</p>
  </form>`
}

function browseUnavailable(what) {
  return `<div class="page-head">
      <div>
        <h1>${escapeHtml(what)}</h1>
        <p class="muted">This view is built from TMDB metadata.</p>
      </div>
    </div>
    <section class="panel">
      <p>Add a TMDB API key under
        <a class="inline-link" href="/settings?tab=general">Settings → General</a>
        to browse ${escapeHtml(what.toLowerCase())}.</p>
    </section>`
}

const HERO_LIMIT = 5

/** The first few films or series on a Discover page, for the hero carousel. */
function heroPicks(items) {
  return items
    .filter(({ item, local }) => {
      const mediaType = local?.mediaType ?? item?.mediaType
      return mediaType === MediaType.MOVIE || mediaType === MediaType.TV
    })
    .slice(0, HERO_LIMIT)
}

/** A YouTube key safe to put in the embed URL. */
function trailerKeyOf(trailer) {
  return trailer?.key ? String(trailer.key).replace(/[^A-Za-z0-9_-]/g, '') : ''
}

/** The muted, looping inline player shared by the hero and the title pages. */
function trailerIframe({ key, title, className, attr }) {
  return `<iframe class="${className}" ${attr} data-src="https://www.youtube-nocookie.com/embed/${escapeHtml(key)}?autoplay=1&amp;mute=1&amp;controls=0&amp;rel=0&amp;playsinline=1&amp;iv_load_policy=3&amp;cc_load_policy=3&amp;modestbranding=1&amp;loop=1&amp;playlist=${escapeHtml(key)}&amp;enablejsapi=1" title="${escapeHtml(title)} trailer" allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin" tabindex="-1" aria-hidden="true"></iframe>`
}

function discoverBody({
  user,
  type,
  query,
  source,
  items,
  page = 1,
  totalPages = 1,
  error,
  plex = {},
  filtered = false,
  filters = null,
  collections = null,
  badges = new Map(),
  trailers = new Map(),
  authors = [],
  people = [],
  followedItems = [],
}) {
  const tabs = [
    ['all', 'All'],
    ['movie', 'Movies'],
    ['tv', 'Series'],
  ]

  const tabLinks = tabs
    .map(([key, label]) => {
      const params = new URLSearchParams()
      if (key !== 'all') params.set('type', key)
      if (query) params.set('q', query)
      return `<a class="tab ${type === key ? 'is-active' : ''}" href="/${params.toString() ? `?${params}` : ''}">${label}</a>`
    })
    .join('')

  // With the collections switch on the grid shows the sets, not the films.
  const collectionGrid =
    filters?.collections && Array.isArray(collections)
      ? collections.length
        ? `<div class="grid">${collections.map((collection) => collectionCard(collection)).join('')}</div>`
        : '<p class="empty">No collections match these filters.</p>'
      : null

  const grid =
    collectionGrid ??
    (items.length
      ? `<div class="grid" data-fill>${items
          .map(({ item, local }) =>
            mediaCard(item, {
              returnTo: '/',
              local,
              plex: plexFor(plex, item.mediaType, item.tmdbId),
              watch: badges.get(cardKey(item.mediaType, item.tmdbId)) ?? null,
              user,
            })
          )
          .join('')}</div>`
      : authors.length || people.length
        ? ''
        : `<p class="empty">Nothing found. ${
            source === 'local'
              ? 'Add a TMDB API key in settings to search the full catalog.'
              : 'Try a wider filter.'
          }</p>`)

  const searchReturnTo = `/${query ? `?${new URLSearchParams({ q: query, ...(type !== 'all' ? { type } : {}) })}` : ''}`
  const authorCards = authors.length
    ? `<section class="people-section">
        <h2 class="section-title">Authors</h2>
        <div class="people-grid">${authors
          .map(
            (author) => `<article class="person-card">
              <a class="person-card-link" href="${escapeHtml(authorHref(author.name))}">
                <span class="person-avatar">${escapeHtml(initials(author.name))}</span>
                <span class="person-card-text"><strong>${escapeHtml(author.name)}</strong><span class="muted small">Author · ${author.count} book${author.count === 1 ? '' : 's'}</span></span>
              </a>
              ${followButton(user, { kind: 'author', key: author.name, name: author.name, returnTo: searchReturnTo })}
            </article>`
          )
          .join('')}</div>
      </section>`
    : ''
  const peopleCards = people.length
    ? `<section class="people-section">
        <h2 class="section-title">Actors and people</h2>
        <div class="people-grid">${people
          .map(
            (person) => `<article class="person-card">
              <a class="person-card-link" href="/person/${person.id}">
                ${
                  person.profilePath
                    ? `<img class="person-avatar" src="${escapeHtml(artwork(person.profilePath, 'w185'))}" alt="" loading="lazy" />`
                    : `<span class="person-avatar">${escapeHtml(initials(person.name))}</span>`
                }
                <span class="person-card-text"><strong>${escapeHtml(person.name)}</strong><span class="muted small">${escapeHtml(
                  `${departmentLabel(person.department)}${person.knownFor ? ` · ${person.knownFor}` : ''}`
                )}</span></span>
              </a>
              ${followButton(user, { kind: 'person', key: String(person.id), name: person.name, imagePath: person.profilePath ?? '', returnTo: searchReturnTo })}
            </article>`
          )
          .join('')}</div>
      </section>`
    : ''
  const followedShelf = followedItems.length
    ? `<section class="follow-section">
        <h2 class="section-title">More from people you follow</h2>
        <div class="grid">${followedItems
          .map(({ item, local }) =>
            mediaCard(item, {
              returnTo: '/',
              local,
              plex: plexFor(plex, item.mediaType, item.tmdbId),
              watch: badges.get(cardKey(item.mediaType, item.tmdbId)) ?? null,
              user,
            })
          )
          .join('')}</div>
      </section>`
    : ''

  const subtitle = query
    ? 'Request anything you find for the library.'
    : filtered
      ? 'Filtered — the filters live on the Networks, Studios and genre pages.'
      : source === 'tmdb'
        ? 'Trending on TMDB — request anything for the library.'
        : 'Local catalog (offline demo data).'

  const narrowed = filtered && filters?.collections ? ' Only collections that match these filters.' : ''

  // A cinematic hero gives the Discover page a streaming-service front door.
  // It cycles through the first few trending films and series on the unfiltered
  // first page. Search results, filters and deeper pages keep the full grid.
  // Every featured title stays in the grid too, so card counts are unchanged.
  const heroItems = !query && !filtered && page === 1 ? heroPicks(items) : []
  let hero = ''
  if (heroItems.length) {
    const slides = heroItems
      .map(({ item, local }, index) => {
        const base = local ?? item
        const heroTitle = base.title ?? item.title ?? ''
        const heroType = base.mediaType ?? item.mediaType
        const heroPoster = base.posterPath ?? item.posterPath ?? null
        const heroBackdrop = base.backdropPath ?? item.backdropPath ?? null
        const heroOverview = base.overview || item.overview || ''
        const heroHref = base.id ? `/media/${base.id}` : `/title/${heroType}/${item.tmdbId}`
        const artPath = heroBackdrop ?? heroPoster
        const remoteArt = typeof artPath === 'string' && /^https?:\/\//i.test(artPath)
        const heroArt = artPath
          ? remoteArt
            ? artPath
            : artwork(artPath, heroBackdrop ? 'w780' : 'w500')
          : null
        const heroMeta = [
          heroType === MediaType.TV ? 'Series' : 'Movie',
          String(base.releaseDate ?? item.releaseDate ?? '').slice(0, 4),
          base.runtime ? `${base.runtime} min` : null,
          ...(base.genres ?? item.genres ?? []).slice(0, 3),
        ]
          .filter(Boolean)
          .join(' · ')
        const tmdbId = item.tmdbId ?? local?.tmdbId
        const trailer = tmdbId ? trailers.get(cardKey(heroType, tmdbId)) : null
        const trailerKey = trailerKeyOf(trailer)
        const active = index === 0

        return `<article class="hero-slide${active ? ' is-active' : ''}" data-hero-slide role="group" aria-hidden="${active ? 'false' : 'true'}" aria-roledescription="slide" aria-label="${index + 1} of ${heroItems.length}">
          ${heroArt ? `<div class="hero-art" aria-hidden="true" style="background-image: url('${escapeHtml(heroArt)}')"></div>` : ''}
          ${
            trailerKey
              ? trailerIframe({ key: trailerKey, title: heroTitle, className: 'hero-video', attr: 'data-hero-video' })
              : ''
          }
          <div class="hero-shade" aria-hidden="true"></div>
          <div class="hero-copy">
            <p class="hero-kicker">${source === 'tmdb' ? 'Trending now' : 'Featured in your library'}</p>
            <h2>${escapeHtml(heroTitle)}</h2>
            ${heroMeta ? `<p class="hero-meta">${escapeHtml(heroMeta)}</p>` : ''}
            <p class="hero-overview">${escapeHtml(
              heroOverview || 'Open the title page to see cast, seasons and where to watch.'
            )}</p>
            <div class="hero-actions">
              <a class="btn" href="${escapeHtml(heroHref)}">View details</a>
              ${
                trailerKey
                  ? `<button class="btn btn-ghost hero-trailer" type="button" data-hero-sound aria-pressed="false">${btnIcon('muted')}Sound off</button>`
                  : ''
              }
              <span class="hero-note">${source === 'tmdb' ? 'Trending on TMDB' : 'Ready to explore'}</span>
            </div>
          </div>
        </article>`
      })
      .join('')

    const controls =
      heroItems.length > 1
        ? `<div class="hero-controls">
          <button class="hero-arrow" type="button" data-hero-prev aria-label="Previous trending title">${btnIcon('arrowLeft')}</button>
          <div class="hero-dots" aria-label="Choose a trending title">
            ${heroItems
              .map(({ item, local }, index) => {
                const base = local ?? item
                return `<button class="hero-dot${index === 0 ? ' is-active' : ''}" type="button" data-hero-dot="${index}" aria-label="Show ${escapeHtml(base.title ?? item.title ?? '')}" aria-current="${index === 0 ? 'true' : 'false'}"></button>`
              })
              .join('')}
          </div>
          <button class="hero-arrow" type="button" data-hero-next aria-label="Next trending title">${btnIcon('arrowRight')}</button>
        </div>`
        : ''

    hero = `<section class="hero" data-hero role="region" aria-roledescription="carousel" aria-label="${source === 'tmdb' ? 'Trending now' : 'Featured in your library'}">
      ${slides}
      ${controls}
    </section>`
  }

  return discoverLayout(
    '',
    `<div class="page-head discover-head">
      <div>
        <h1>${query ? `Results for “${escapeHtml(query)}”` : 'Discover'}</h1>
        <p class="muted">${escapeHtml(`${subtitle}${narrowed}`)}</p>
      </div>
      <form class="search" method="get" action="/" data-suggest="/search/suggest" data-search-auto>
        ${type !== 'all' ? `<input type="hidden" name="type" value="${escapeHtml(type)}" />` : ''}
        <input type="search" name="q" value="${escapeHtml(query)}" placeholder="Search titles" aria-label="Search titles" enterkeyhint="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
        <button class="btn btn-ghost" type="submit">Search</button>
        <button class="btn btn-ghost search-cancel" type="button" data-search-cancel hidden>Cancel</button>
        <span class="search-state" role="status" aria-live="polite" data-search-status hidden></span>
      </form>
    </div>
    ${alert({ error })}
    ${authorCards}
    ${peopleCards}
    ${hero}
    ${query || filtered ? '' : `<div class="tabs">${tabLinks}</div>`}
    ${grid}
    ${followedShelf}
    ${
      filters?.collections
        ? ''
        : pagination({
            page,
            totalPages,
            basePath: '/',
            params: {
              type: type === 'all' ? '' : type,
              q: query,
              ...(filtered && filters ? filterParams(filters) : {}),
            },
          })
    }`
  )
}

/** The formats the shelf can be narrowed to; no tab row is needed for them. */
const BOOK_FORMATS = ['all', MediaType.BOOK, MediaType.AUDIOBOOK]

function bookFilters(url) {
  const params = url.searchParams
  const pick = (name, allowed, fallback) => (allowed.includes(params.get(name)) ? params.get(name) : fallback)
  const year = (name) => {
    const value = Number(params.get(name))
    return Number.isInteger(value) && value >= 1000 && value <= 2100 ? value : null
  }

  return {
    q: String(params.get('q') ?? '').trim(),
    type: pick('type', BOOK_FORMATS, 'all'),
    // Discover mixes the two formats; Recommendations follows the requests.
    section: pick('section', ['discover', 'recommendations', 'requested'], 'discover'),
    author: String(params.get('author') ?? '').trim(),
    genre: String(params.get('genre') ?? '').trim(),
    from: year('from'),
    to: year('to'),
    available: ['1', 'on', 'true'].includes(String(params.get('available') ?? '')),
    sort: pick('sort', ['release', 'title', 'author'], 'release'),
    // How many Google result pages the shelf has asked for so far.
    pages: Math.min(MAX_CATALOG_PAGES, Math.max(1, Math.trunc(Number(params.get('pages')) || 1))),
  }
}

/** Only the filters that were set, so a link does not carry empty fields. */
function bookQuery(filters) {
  const values = { ...filters, available: filters.available ? '1' : '' }
  return Object.fromEntries(
    Object.entries(values).filter(
      ([name, value]) =>
        value !== null &&
        value !== '' &&
        value !== 'all' &&
        value !== 'discover' &&
        value !== 'release' &&
        !(name === 'pages' && Number(value) <= 1)
    )
  )
}

function bookHref(filters, patch = {}) {
  const next = { ...filters, ...patch }
  const search = new URLSearchParams(bookQuery(next))
  return `/books${search.size ? `?${search}` : ''}`
}

const BOOK_QUERY_FILLER = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
])

/** The meaningful words a book search must match, ignoring filler words. */
function bookSearchTerms(query) {
  const words = String(query ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  const needed = words.filter((word) => word.length > 1 && !BOOK_QUERY_FILLER.has(word))
  return needed.length ? needed : words.filter((word) => word.length > 1)
}

/** One shelf, filtered the same way on the server, so it works without script. */
function filterBooks(items, filters, identifierIds = null) {
  // An ISBN or ASIN search shows the rows the identifier import matched; those
  // titles rarely contain the digits in their name, so the word filter is skipped.
  const identifier = parseBookIdentifier(filters.q)
  const terms = identifier ? [] : bookSearchTerms(filters.q)

  const kept = items.filter((item) => {
    if (identifier) {
      const ids = identifierIds ?? new Set()
      const matched =
        ids.has(item.tmdbId) || (item.mergedCatalogIds ?? []).some((id) => ids.has(id))
      if (!matched) return false
    } else if (terms.length) {
      const text = [item.title, item.author, item.overview, item.publisher, ...(item.genres ?? [])]
        .map((value) => String(value ?? '').toLowerCase())
        .join(' ')
      if (!textMatchesQuery(text, filters.q)) return false
    }
    if (filters.type !== 'all' && item.mediaType !== filters.type) return false
    if (filters.available && item.status !== MediaStatus.AVAILABLE) return false
    if (filters.author && item.author !== filters.author) return false
    if (filters.genre && !(item.genres ?? []).includes(filters.genre)) return false

    const year = Number(String(item.releaseDate ?? '').slice(0, 4)) || null
    if (filters.from && (!year || year < filters.from)) return false
    if (filters.to && (!year || year > filters.to)) return false

    return true
  })

  return kept.sort((left, right) => {
    if (filters.sort === 'title') return left.title.localeCompare(right.title)
    if (filters.sort === 'author') return String(left.author ?? '').localeCompare(String(right.author ?? ''))
    return String(right.releaseDate ?? '').localeCompare(String(left.releaseDate ?? ''))
  })
}

function mergeBookShelf(items) {
  // Readarr owns a book that is also in Google Books. The owned row is the one
  // with a status and a request button, so its catalogue duplicate is dropped.
  const key = (item) =>
    `${item.mediaType}:${bookTitleKey(item.title)}|${String(item.author ?? '')
      .toLowerCase()
      .trim()}`
  const owned = new Map()
  for (const item of items) {
    if (item.catalogId) continue
    const name = key(item)
    if (!owned.has(name)) owned.set(name, [])
    owned.get(name).push(item)
  }

  // A request can sit on the catalogue row while the library row wins the
  // merge. Carry that request and any advanced status onto the kept row so the
  // shelf card still reads as Requested (or Available) instead of offering a
  // second request.
  const patches = new Map()
  const dropped = new Set()
  for (const item of items) {
    if (!item.catalogId) continue
    const copies = owned.get(key(item))
    if (!copies) continue
    // A numbered catalogue volume only merges with the copy of that volume;
    // an unnumbered title merges with the library's copy of the same book.
    const number = bookSeriesNumber(item)
    const copy = copies.find((candidate) => number === null || bookSeriesNumber(candidate) === number)
    if (!copy) continue
    dropped.add(item)
    const current = patches.get(copy) ?? {
      status: copy.status,
      activeRequests: copy.activeRequests ?? 0,
      myActiveRequests: copy.myActiveRequests ?? 0,
      mergedCatalogIds: [],
    }
    current.status = mergeBookStatus(current.status, item.status)
    current.activeRequests += item.activeRequests ?? 0
    current.myActiveRequests += item.myActiveRequests ?? 0
    current.mergedCatalogIds.push(item.tmdbId)
    patches.set(copy, current)
  }

  return items
    .filter((item) => !dropped.has(item))
    .map((item) => (patches.has(item) ? { ...item, ...patches.get(item) } : item))
}

/**
 * The series name a catalogue title carries, when it has one. Google Books has
 * no series field, so the title is the only place it shows: "Dune (Dune, #2)".
 */
/** "A Series of Unfortunate Events, Books 1-11" is a bundle, not a name. */
function cleanSeriesName(value) {
  return String(value ?? '')
    .replace(/,\s*(?:books?|volumes?)\s*[\d\s\-–]+$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The series a title names and its place in it. Google Books has no series
 * field, so the title is the only place it shows: "Dune (Dune, #2)" or
 * "The Bad Beginning (A Series of Unfortunate Events)".
 */
function bookSeriesInfo(media) {
  const title = String(media?.title ?? '').replace(/\s+/g, ' ').trim()
  const patterns = [
    // "Dune (Dune, #2)", "The Bad Beginning (A Series of Unfortunate Events, Book 1)"
    [/\(([^()]+?)\s*,\s*(?:book\s*)?#?\s*(\d+)\s*\)/i, true],
    // "Dune (Dune #2)"
    [/\(([^()#]+?)\s*#\s*(\d+)\s*\)/i, true],
    // A Readarr title often names the run and the volume without brackets:
    // "A Series of Unfortunate Events #13: The End".
    [/^([^:#]+?)\s*#\s*(\d+)\b/i, true],
    // "Dune: Book 2"
    [/^([^:]+?)\s*:\s*(?:book|volume|vol\.?)\s*(\d+)\b/i, true],
    // The whole bracket is the run: "(A Series of Unfortunate Events)".
    [/\(([^()]*\bseries\b[^()]*)\)/i, false],
  ]

  for (const [pattern, numbered] of patterns) {
    const match = title.match(pattern)
    if (!match) continue
    const name = cleanSeriesName(match[1])
    if (!name || /^\d+\s*-?\s*books?\s+series$/i.test(name)) continue
    const number = numbered ? Number(match[2]) : null
    return { name, number: Number.isInteger(number) && number > 0 ? number : null }
  }

  return { name: null, number: null }
}

function bookSeriesName(media) {
  return bookSeriesInfo(media).name
}

/** The author page, so a name on a book page opens every book by that author. */
function authorHref(name) {
  return `/books/author?name=${encodeURIComponent(String(name ?? '').split(',')[0].trim())}`
}

function authorNames(value) {
  return String(value ?? '')
    .split(/[,;]/)
    .map((name) => name.trim())
    .filter(Boolean)
}

/** Authors of the books that matched a search, with how many books each has. */
function matchingAuthors(query, books) {
  if (!String(query ?? '').trim()) return []

  const found = new Map()
  for (const book of books) {
    for (const name of authorNames(book.author)) {
      const lower = name.toLowerCase()
      const entry = found.get(lower) ?? { name, count: 0 }
      entry.count += 1
      found.set(lower, entry)
    }
  }
  return [...found.values()]
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
    .slice(0, 4)
}

function departmentLabel(department) {
  const labels = { Acting: 'Actor', Directing: 'Director', Writing: 'Writer', Production: 'Producer' }
  return labels[department] ?? department ?? 'Actor'
}

function followButton(user, { kind, key, name, imagePath = '', returnTo }) {
  if (!user) return ''
  const following = isFollowing(user.id, kind, key)
  return `<form method="post" action="/follows/toggle" class="follow-form">
      <input type="hidden" name="kind" value="${escapeHtml(kind)}" />
      <input type="hidden" name="key" value="${escapeHtml(String(key ?? ''))}" />
      <input type="hidden" name="name" value="${escapeHtml(name ?? '')}" />
      <input type="hidden" name="returnTo" value="${escapeHtml(returnTo ?? '/')}" />
      ${imagePath ? `<input type="hidden" name="imagePath" value="${escapeHtml(imagePath)}" />` : ''}
      <button class="btn btn-sm${following ? ' btn-ghost is-following' : ''}" type="submit" aria-pressed="${following}">${following ? 'Following' : 'Follow'}</button>
    </form>`
}

/** The other works by this author, one card per work, the same series first. */
function bookSiblings(items, media, seriesName) {
  const names = new Set(
    String(media.author ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
  )
  if (names.size === 0) return []

  const sameAuthor = items.filter(
    (item) =>
      item.id !== media.id &&
      !sameBookWork(item, media) &&
      String(item.author ?? '')
        .split(',')
        .some((name) => names.has(name.trim().toLowerCase()))
  )
  const unique = groupBookEditions(sameAuthor)
  if (!seriesName) return unique

  const series = unique.filter((item) => bookSeriesName(item) === seriesName)
  return [...series, ...unique.filter((item) => !series.includes(item))]
}

/** A title without its series bracket, subtitle or volume number, for matching. */
function bookTitleKey(title) {
  return String(title ?? '')
    .toLowerCase()
    .replace(/\([^()]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[:–—-]\s*(?:book|volume|vol\.?)\s*\d+.*$/i, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const BOOK_EDITION_HINT =
  /\b(?:rare|special|deluxe|collector'?s?|anniversary|illustrated|tie[-\s]?in|edition|editions|boxed|box set|omnibus|complete|collection|bundle|unabridged|abridged|reissue|reprint|revised|updated|edici[oó]n|pel[ií]cula|large print|movie|film)\b/i

const BOOK_PROMO_HINT =
  /\b(?:dreamworks|soon to be|major\s+(?:motion\s+)?(?:picture|film|movie|animation)|now a major)\b/i

const BOOK_EDITION_PHRASE =
  /\b(?:(?:paperback|hardcover|kindle|ebook|audio|audiobook)\s+)?(?:boxed\s+set|box\s+set|rare(?:\s+[\w-]+){0,3}\s+edition|collector'?s?\s+edition|special\s+edition|deluxe(?:\s+[\w-]+){0,5}\s+edition|anniversary(?:\s+[\w-]+){0,4}\s+edition|illustrated(?:\s+[\w-]+){0,3}\s+edition|tie[-\s]?in|omnibus|reissue|reprint)\b.*$/i

const BOOK_EDITION_START =
  /^(?:(?:a|an|the)\s+)?(?:deluxe|special|collector'?s?|rare|illustrated|anniversary|limited|paperback|hardcover|kindle|ebook|audio|audiobook|movie|film|tie[-\s]?in|complete|boxed|box set|edition|edici[oó]n)\b/i

/** The clean book name, keeping its normal capital letters and leading "The". */
function bookBaseTitle(book) {
  let title = String(book?.title ?? '').replace(/\s+/g, ' ').trim()
  if (title.includes(' / ')) {
    const parts = title.split(' / ').map((part) => part.trim()).filter(Boolean)
    const last = parts[parts.length - 1]
    // A bilingual listing puts the main title after the slash with a tie-in note.
    if (last && (BOOK_EDITION_HINT.test(last) || BOOK_PROMO_HINT.test(last))) title = last
  }

  let plain = title.replace(/\([^()]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim()
  // "A Series of Unfortunate Events #1: The Bad Beginning" keeps the volume
  // title after the colon, not the series prefix. An edition note after the
  // number ("The Testing Saga #1: Deluxe Edition") stays as a suffix to strip.
  const volume = plain.match(/^([^:]+?#\s*\d+)\s*:\s*(.+)$/)
  if (volume) plain = BOOK_EDITION_START.test(volume[2].trim()) ? volume[1].trim() : volume[2].trim()

  const sep = plain.match(/^(.+?)\s*[:–—-]\s*(.+)$/)
  if (sep && (BOOK_EDITION_HINT.test(sep[2]) || BOOK_PROMO_HINT.test(sep[2]))) plain = sep[1].trim()
  plain = plain.replace(BOOK_EDITION_PHRASE, '').replace(/[\s:–—-]+$/, '').trim()
  return plain || title
}

/** The title key for matching, without a leading article or edition wording. */
function bookWorkTitle(book) {
  const key = bookBaseTitle(book)
    .replace(/\s*#\s*\d+\s*$/, '')
    .replace(/^(?:the|a|an)\s+/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
  return key || bookTitleKey(book?.title).replace(/^(?:the|a|an)\s+/i, '')
}

function bookAuthorKey(book) {
  return String(book?.author ?? '')
    .split(',')[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function bookSeriesKey(value) {
  return String(value ?? '')
    .replace(/^(?:the|a|an)\s+/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Same work regardless of edition wording. */
function bookWorkBase(book) {
  return `${book?.mediaType ?? 'book'}:${bookAuthorKey(book)}:${bookWorkTitle(book)}`
}

/** The volume number only when the whole title is the series name ("Testing Saga #2"). */
function bookVolumeNumber(book) {
  const info = bookSeriesInfo(book)
  const seriesKey = bookSeriesKey(info.name)
  if (!info.number || !seriesKey || seriesKey !== bookWorkTitle(book)) return null
  return info.number
}

/** True for two rows of the same work; explicit different volumes stay apart. */
function sameBookWork(left, right) {
  if (bookWorkBase(left) !== bookWorkBase(right)) return false
  const leftNumber = bookVolumeNumber(left)
  const rightNumber = bookVolumeNumber(right)
  return leftNumber === null || rightNumber === null || leftNumber === rightNumber
}

/** The base name for a card, with a volume number when the series needs one. */
function bookCardTitle(book) {
  const base = bookBaseTitle(book)
  const number = bookVolumeNumber(book)
  if (!number) return base
  const marked = new RegExp(`(?:#\\s*|\\b(?:book|volume|vol\\.?)\\s*)${number}\\b`, 'i')
  return marked.test(base) ? base : `${base} #${number}`
}

/** A plain label for what makes this edition different, such as "Deluxe Edition". */
function bookEditionLabel(book) {
  const raw = String(book?.title ?? '').replace(/\s+/g, ' ').trim()
  const volume = raw.match(/^[^:]+?#\s*\d+\s*:\s*(.+)$/)
  const working = volume ? volume[1].trim() : raw
  const labels = []
  for (const match of working.matchAll(/\(([^()]+)\)/g)) {
    const value = match[1].trim()
    if (
      /edici[oó]n|edition|movie|film|pel[ií]cula|tie[-\s]?in|illustrated|deluxe|special|collector|anniversary|boxed|box set|omnibus|\d+\s+book/i.test(
        value
      )
    ) {
      labels.push(value)
    }
  }

  const withoutBrackets = working.replace(/\([^()]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim()
  const sep = withoutBrackets.match(/^(.+?)\s*[:–—-]\s*(.+)$/)
  if (sep && (BOOK_EDITION_HINT.test(sep[2]) || BOOK_PROMO_HINT.test(sep[2]))) {
    labels.push(sep[2].trim())
  } else {
    const trailing = withoutBrackets.match(BOOK_EDITION_PHRASE)
    if (trailing) labels.push(trailing[0].trim())
  }

  const seen = new Set()
  return labels
    .filter((label) => {
      const key = label.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .join(' / ')
}

function bookEditionKey(book) {
  const title = String(book?.title ?? '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
  const year = String(book?.releaseDate ?? '').slice(0, 4)
  return `${book?.mediaType ?? 'book'}:${bookAuthorKey(book)}:${title}:${year}`
}

function bookEditionRichness(book) {
  return (
    (book.posterPath ? 8 : 0) +
    (book.overview ? 4 : 0) +
    (book.publisher ? 2 : 0) +
    (book.pageCount ? 1 : 0) + 1
  )
}

/** Picks the plain main edition when a group has one, otherwise the fullest row. */
function pickBookPrimary(group) {
  return [...group].sort((left, right) => {
    const score = (book) =>
      (!book.catalogId ? 100 : 0) +
      (book.status === MediaStatus.AVAILABLE ? 40 : 0) +
      (bookEditionLabel(book) ? 0 : 30) +
      bookEditionRichness(book)
    return (
      score(right) - score(left) ||
      String(left.releaseDate ?? '').localeCompare(String(right.releaseDate ?? '')) ||
      Number(left.id) - Number(right.id)
    )
  })[0]
}

const BOOK_STATUS_ORDER = [
  MediaStatus.UNKNOWN,
  MediaStatus.PENDING,
  MediaStatus.PROCESSING,
  MediaStatus.PARTIALLY_AVAILABLE,
  MediaStatus.AVAILABLE,
]

function mergeBookStatus(left, right) {
  return BOOK_STATUS_ORDER.indexOf(right) > BOOK_STATUS_ORDER.indexOf(left) ? right : left
}

/** Group rows into works, keeping numbered volumes apart but editions together. */
function bookWorkGroups(items) {
  const byBase = new Map()
  for (const item of items ?? []) {
    const base = bookWorkBase(item)
    if (!byBase.has(base)) byBase.set(base, [])
    byBase.get(base).push(item)
  }

  const groups = []
  for (const baseItems of byBase.values()) {
    const numbered = new Map()
    const unnumbered = []
    for (const item of baseItems) {
      const number = bookVolumeNumber(item)
      if (number === null) {
        unnumbered.push(item)
        continue
      }
      if (!numbered.has(number)) numbered.set(number, [])
      numbered.get(number).push(item)
    }
    // One numbered volume joins its unnumbered editions ("Wild Robot #1" and
    // "Wild Robot: Deluxe Edition"). Two numbered volumes stay separate.
    if (numbered.size > 1) {
      groups.push(...numbered.values())
      if (unnumbered.length) groups.push(unnumbered)
    } else {
      groups.push(baseItems)
    }
  }
  return groups
}

/**
 * One card per work: editions and duplicate catalogue listings fold into the
 * main row, while requests and library state from every edition travel with it.
 */
function groupBookEditions(items) {
  return bookWorkGroups(items).map((group) => {
    const primary = pickBookPrimary(group)
    const shown =
      group.length > 1 || bookEditionLabel(primary)
        ? { ...primary, title: bookCardTitle(primary) }
        : primary
    if (group.length === 1) return shown

    let status = primary.status
    let activeRequests = 0
    let myActiveRequests = 0
    for (const item of group) {
      status = mergeBookStatus(status, item.status)
      activeRequests += item.activeRequests ?? 0
      myActiveRequests += item.myActiveRequests ?? 0
    }
    return { ...shown, status, activeRequests, myActiveRequests, editionCount: group.length }
  })
}

/** Other distinct editions of the same work, with exact duplicate rows folded. */
function bookEditionsFor(media, items) {
  const family = (items ?? []).filter((item) => sameBookWork(item, media))
  const currentKey = bookEditionKey(media)
  const distinct = new Map()
  for (const book of family) {
    if (book.id === media.id) continue
    const key = bookEditionKey(book)
    if (key === currentKey) continue
    const previous = distinct.get(key)
    if (!previous || bookEditionRichness(book) > bookEditionRichness(previous)) distinct.set(key, book)
  }
  return [...distinct.values()].sort(
    (left, right) =>
      String(left.releaseDate ?? '').localeCompare(String(right.releaseDate ?? '')) ||
      Number(left.id) - Number(right.id)
  )
}

function overviewKey(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** What the reader sees on an edition page or beside another edition. */
function bookEditionSummary(book, primary = null) {
  const notes = []
  const label = bookEditionLabel(book)
  if (label) notes.push(label)

  const comparing = Boolean(primary && primary.id !== book.id)
  const year = String(book.releaseDate ?? '').slice(0, 4)
  const baseYear = String(primary?.releaseDate ?? '').slice(0, 4)
  if (year) {
    if (comparing && baseYear && year !== baseYear) {
      notes.push(`published in ${year} instead of ${baseYear}`)
    } else if (comparing && baseYear) {
      const date = String(book.releaseDate ?? '').slice(0, 10)
      const baseDate = String(primary.releaseDate ?? '').slice(0, 10)
      if (date && baseDate && date !== baseDate) notes.push(`released on ${date} instead of ${baseDate}`)
    } else if (!comparing) {
      notes.push(`published in ${year}`)
    }
  }

  const publisher = String(book.publisher ?? '').trim()
  const basePublisher = String(primary?.publisher ?? '').trim()
  if (publisher) {
    if (comparing && publisher.toLowerCase() !== basePublisher.toLowerCase()) {
      notes.push(basePublisher ? `published by ${publisher} instead of ${basePublisher}` : `published by ${publisher}`)
    } else if (!comparing) notes.push(`published by ${publisher}`)
  }

  const pages = Number(book.pageCount) || 0
  const basePages = Number(primary?.pageCount) || 0
  if (pages) {
    if (comparing && basePages && pages !== basePages) notes.push(`${pages} pages instead of ${basePages}`)
    else if (comparing && !basePages) notes.push(`${pages} pages`)
    else if (!comparing) notes.push(`${pages} pages`)
  }

  if (comparing) {
    if (book.overview && (!primary.overview || overviewKey(book.overview) !== overviewKey(primary.overview))) {
      notes.push('a different description')
    }
    if (book.posterPath && book.posterPath !== primary.posterPath) notes.push('a different cover')
  }

  if (!notes.length) return comparing ? 'Another catalogue listing of the same book.' : ''
  return `${notes.join('; ')}.`
}

/**
 * The library's own copy of a catalogue row. Readarr names a book "The Bad
 * Beginning"; Google adds the series in brackets, so the two rows never share
 * a title. The shelf is matched on the bare work instead.
 */
function ownedBookCopy(book, shelf) {
  if (!book?.catalogId || !Array.isArray(shelf)) return null
  const candidates = shelf.filter((item) => !item.catalogId && sameBookWork(item, book))
  if (!candidates.length) return null

  const number = bookVolumeNumber(book)
  if (number === null) return candidates[0]
  return candidates.find((item) => bookVolumeNumber(item) === number) ?? candidates[0]
}

/** The library state of a book, from its own row or the copy Readarr holds. */
function bookState(book, shelf) {
  const owned = ownedBookCopy(book, shelf)
  return {
    owned,
    status: owned?.status ?? book.status,
    active: (owned?.activeRequests ?? 0) + (book.activeRequests ?? 0),
  }
}

/** True when a book needs no request: a file is there or one is on the way. */
function bookOnShelf(book, shelf) {
  const { status, active } = bookState(book, shelf)
  return (
    status === MediaStatus.AVAILABLE ||
    status === MediaStatus.PROCESSING ||
    status === MediaStatus.PENDING ||
    active > 0
  )
}

/** A catalogue title names its place in the run: "(Dune, #2)" or "Book 2". */
function bookSeriesNumber(media) {
  return bookSeriesInfo(media).number
}

/** Every row of one series in volume order, this book first so its row wins. */
function seriesVolumes(items, media, seriesName) {
  if (!seriesName) return []

  const wanted = seriesName.toLowerCase()
  const ids = new Set()
  const candidates = []
  for (const item of [media, ...items]) {
    const name = bookSeriesName(item)
    if (!name || name.toLowerCase() !== wanted) continue
    // The shelf holds the open book too, so its own row is read once.
    if (ids.has(item.id)) continue
    ids.add(item.id)
    candidates.push(item)
  }

  // Editions and duplicate printings of one volume collapse into one line;
  // numbered volumes keep their own row.
  const list = bookWorkGroups(candidates).map((group) => group[0])
  const number = (book) => bookSeriesNumber(book) ?? 9999
  return list.sort(
    (left, right) =>
      number(left) - number(right) ||
      String(left.releaseDate ?? '').localeCompare(String(right.releaseDate ?? ''))
  )
}

/**
 * The books a book page lists under it: the whole series when the title names
 * one, otherwise the author's other books. The catalogue is asked first, so a
 * series shows every volume even after a different search filled the shelf.
 */
async function loadBookSeries(media, userId) {
  const seriesName = bookSeriesName(media)
  const authorName = String(media.author ?? '').split(',')[0].trim()
  // The panel reads the unmerged shelf, so a catalogue volume stays listed
  // even when Readarr holds the same book under its own title.
  const rawNow = () => [
    ...getCatalog({ type: MediaType.BOOK, userId }),
    ...getCatalog({ type: MediaType.AUDIOBOOK, userId }),
  ]
  const shelfNow = () => mergeBookShelf(rawNow())

  if (bookCatalogConfigured()) {
    const query = seriesName ? `intitle:"${seriesName}"` : authorName ? `inauthor:"${authorName}"` : ''
    if (query) {
      await importBookCatalog({ query, pages: seriesName ? 2 : 1, audiobooks: false }).catch(() => null)
      // A phrase search can miss volumes that name the run in another way, so
      // a thin answer is asked again by series and author together.
      if (seriesName && authorName && seriesVolumes(rawNow(), media, seriesName).length < 2) {
        await importBookCatalog({
          query: `"${seriesName}" ${authorName}`,
          pages: 1,
          audiobooks: false,
        }).catch(() => null)
      }
    }
  }

  const shelf = shelfNow()
  const editions = bookEditionsFor(media, shelf)

  return {
    seriesName,
    shelf,
    editions,
    related: seriesName
      ? seriesVolumes(rawNow(), media, seriesName)
      : bookSiblings(shelf, media, null).slice(0, 12),
  }
}

/** The print run a book belongs to: its series volumes from the same year. */
function bookCollection(media, related) {
  // Another printing of this book moves to the bottom of the page instead.
  const editions = related.filter((book) => book.id !== media.id && sameBookWork(book, media))
  const volumes = related.filter((book) => !editions.includes(book))
  const pool = volumes.length ? volumes : related
  const year = String(media.releaseDate ?? '').slice(0, 4)
  if (!year) return pool
  const own = pool.filter((book) => String(book.releaseDate ?? '').slice(0, 4) === year)
  // A run with one book a year has no rival printing, so the whole series is
  // its collection then; a page never lists only the book already open.
  return own.length > 1 ? own : pool
}

/**
 * The rest of a series sits beside the book, like a film's collection: every
 * volume with a tick, and one button that requests the ticked books. The card
 * shows the collection of the book on screen, so a 2026 reprint lists the 2026
 * set only and not the printings of other years.
 */
function seriesPanel({ media, seriesName, related, shelf = [] }) {
  if (!related.length) return ''

  const collection = bookCollection(media, related)
  const scoped = collection.length < related.length
  const count = collection.length
  const missing = collection.filter(
    (book) => book.id !== media.id && !bookOnShelf(book, shelf)
  ).length
  const year = String(media.releaseDate ?? '').slice(0, 4)
  const summary =
    scoped && year
      ? `${count} book${count === 1 ? '' : 's'} · ${escapeHtml(year)} collection · tick any you are missing`
      : `${count} book${count === 1 ? '' : 's'} in this series · tick any you are missing`

  const row = (book) => {
    const current = book.id === media.id
    const status = bookState(book, shelf).status
    const done = bookOnShelf(book, shelf)
    const year = String(book.releaseDate ?? '').slice(0, 4)
    const state = current
      ? ' · This book'
      : status === MediaStatus.AVAILABLE
        ? ' · Available'
        : done
          ? ' · Requested'
          : ''

    return `<li class="collection-part${current ? ' is-current' : ''}">
      <input type="checkbox" name="ids" value="${book.id}" ${
        current || done ? 'disabled' : 'checked'
      } data-series-book aria-label="Select ${escapeHtml(book.title)}" />
      <a class="collection-poster" href="/media/${book.id}" aria-hidden="true" tabindex="-1">${poster(
        book
      )}</a>
      <span class="collection-text">
        <a href="/media/${book.id}">${escapeHtml(book.title)}</a>
        <span class="muted small">${escapeHtml(year)}${escapeHtml(state)}</span>
      </span>
    </li>`
  }

  return `<aside class="collection-side panel book-series">
    <h2 style="margin: 0">${escapeHtml(seriesName)}</h2>
    <p class="muted small">${summary}</p>
    <form method="post" action="/books/series/request" class="collection-form" data-series-form>
      <input type="hidden" name="seriesId" value="${media.id}" />
      <input type="hidden" name="returnTo" value="/media/${media.id}" />
      <label class="switch-row">
        <input type="checkbox" data-select-all ${missing ? 'checked' : ''} />
        <span>Select all</span>
      </label>
      <div class="series-scroll"><ul class="collection-parts">${collection
        .map(row)
        .join('')}</ul></div>
      ${
        missing
          ? '<button class="btn" type="submit">Request selected</button>'
          : '<button class="btn" type="button" disabled>All books requested</button>'
      }
    </form>
  </aside>`
}

/**
 * Suggestions from the requests this account already made: other shelf rows by
 * the same authors, without the books asked for.
 */
function recommendBooks(items, userId) {
  const authors = new Set()
  const asked = []

  for (const request of store.listRequests({ userId })) {
    // The request row joins only the title, type and status, so the whole
    // record is read here for the author the suggestion follows.
    const media = store.getMedia(request.mediaId)
    if (!media || (media.mediaType !== MediaType.BOOK && media.mediaType !== MediaType.AUDIOBOOK)) continue
    asked.push(media)
    for (const name of String(media.author ?? '').split(',')) {
      const key = name.trim().toLowerCase()
      if (key) authors.add(key)
    }
  }

  if (authors.size === 0) return []

  return items.filter(
    (item) =>
      !asked.some((book) => sameBookWork(item, book)) &&
      String(item.author ?? '')
        .split(',')
        .some((name) => authors.has(name.trim().toLowerCase()))
  )
}

/** The left Browse column: the shelf sections first, then genres and authors.
 * Ebooks and audiobooks are separate sections here rather than tabs, so the
 * whole shelf matches the Discover frame.
 */
function booksNav(filters) {
  const link = (label, patch, active) =>
    `<a class="browse-link${active ? ' is-active' : ''}" href="${bookHref(filters, patch)}">${escapeHtml(label)}</a>`

  const sections = [
    ['Discover', { section: 'discover', type: 'all' }, filters.section === 'discover' && filters.type === 'all'],
    ['Ebooks', { section: 'discover', type: MediaType.BOOK }, filters.section === 'discover' && filters.type === MediaType.BOOK],
    ['Audiobooks', { section: 'discover', type: MediaType.AUDIOBOOK }, filters.section === 'discover' && filters.type === MediaType.AUDIOBOOK],
    ['Recommendations', { section: 'recommendations', type: 'all' }, filters.section === 'recommendations'],
    ['Requested', { section: 'requested', type: 'all' }, filters.section === 'requested'],
  ]
    .map(([label, patch, active]) => link(label, patch, active))
    .join('')

  return `<aside class="browse-nav">
    <div class="browse-head">
      <p class="browse-heading">Browse</p>
      <button class="panel-hide" type="button" data-panel="nav" aria-pressed="true" aria-label="Hide menu" title="Hide menu">${btnIcon('arrowLeft')}</button>
    </div>
    ${sections}
  </aside>`
}

/** The right Filters column, in the same rail the Discover browse pages use. */
function booksRail(filters, genres) {
  const options = (values, empty) => [['', empty], ...values.map((value) => [value, value])]
  const hidden = [
    filters.q ? `<input type="hidden" name="q" value="${escapeHtml(filters.q)}" />` : '',
    filters.section === 'recommendations' ? '<input type="hidden" name="section" value="recommendations" />' : '',
    filters.section === 'requested' ? '<input type="hidden" name="section" value="requested" />' : '',
    // A format section already shows one format, so the rail keeps it without
    // asking again; only Discover offers the choice.
    filters.type !== 'all' ? `<input type="hidden" name="type" value="${escapeHtml(filters.type)}" />` : '',
    filters.pages > 1 ? `<input type="hidden" name="pages" value="${filters.pages}" />` : '',
  ].join('')

  const years = `<div class="rail-field">
      <span>Released between</span>
      <div class="rail-years">
        <input type="number" name="from" inputmode="numeric" min="1000" max="2100" step="1" placeholder="From" aria-label="Released from year" value="${filters.from ?? ''}" />
        <span class="muted small">–</span>
        <input type="number" name="to" inputmode="numeric" min="1000" max="2100" step="1" placeholder="To" aria-label="Released up to year" value="${filters.to ?? ''}" />
      </div>
    </div>`

  return `<form class="filter-rail" method="get" action="/books" data-filter-form>
    ${hidden}
    <div class="rail-head">
      <strong>Filters</strong>
      <div class="rail-head-actions">
        <a class="rail-clear" href="/books">Clear all</a>
        <button class="panel-hide" type="button" data-panel="rail" aria-pressed="true" aria-label="Hide filters" title="Hide filters">${btnIcon('arrowRight')}</button>
      </div>
    </div>
    ${
      filters.type === 'all'
        ? railGroup(
            'Format',
            '',
            true,
            selectField(
              'type',
              '',
              [
                ['all', 'Ebooks and audiobooks'],
                [MediaType.BOOK, 'Ebooks'],
                [MediaType.AUDIOBOOK, 'Audiobooks'],
              ],
              filters.type
            )
          )
        : ''
    }
    <div class="rail-collections">${toggleField(
      'available',
      '1',
      'Available only',
      Boolean(filters.available)
    )}</div>
    ${railGroup(
      'Genre',
      filters.genre ? '1' : '',
      Boolean(filters.genre),
      selectField('genre', '', options(genres, 'All genres'), filters.genre)
    )}
    ${railGroup('Released between', filters.from || filters.to ? '1' : '', true, years)}
    ${railGroup(
      'Sort by',
      filters.sort !== 'release' ? '1' : '',
      true,
      selectField(
        'sort',
        '',
        [
          ['release', 'Newest release'],
          ['title', 'Title A–Z'],
          ['author', 'Author A–Z'],
        ],
        filters.sort
      )
    )}
    <button class="btn btn-sm rail-apply" type="submit">Apply filters</button>
  </form>`
}

/** The Books tab: shelf, search, filters and pages, like Discover for books. */
function booksBody({ items, filters, page, totalPages, enabled, configured, catalog = false, error = null, user = null, followedBooks = [] }) {
  const recommendations = filters.section === 'recommendations'
  const requested = filters.section === 'requested'
  const heading = recommendations
    ? 'Book recommendations'
    : requested
      ? 'Requested books'
      : filters.type === MediaType.BOOK
        ? 'Ebooks'
        : filters.type === MediaType.AUDIOBOOK
          ? 'Audiobooks'
          : 'Books'
  const narrowed = Boolean(filters.q || filters.author || filters.genre || filters.from || filters.to || filters.available)
  // A search without online access still filters the local shelf. Say plainly
  // that the online catalogue is off or failed instead of showing an empty
  // result with no explanation.
  const onlineNote = filters.q && (!catalog || error)
    ? error
      ? 'Online book search failed. Showing books already on your local shelf that match this search.'
      : 'Online book search is off. Showing books already on your local shelf that match this search.'
    : null

  const grid = items.length
    ? `<div class="books-grid">${items
        .map((item) => mediaCard(item, { returnTo: bookHref(filters), local: item, user }))
        .join('')}</div>`
    : `<p class="empty">${
        recommendations
          ? 'Request a book or audiobook and suggestions by the same author appear here.'
          : requested
            ? 'No requested books yet. Request a book or audiobook and it appears here.'
            : catalog
              ? error
                ? narrowed
                  ? 'No local book matches these filters. Online search could not add more results.'
                  : 'Online book search could not add books right now.'
                : narrowed
                  ? 'No book matches these filters.'
                  : 'Search Google Books above to fill the shelf.'
              : !enabled
                ? 'Books are not enabled. Turn on Readarr or Shelfarr in Settings → Integrations, or add a Google Books API key in Settings → General, to see the book shelf.'
                : !configured
                  ? 'The book application needs a URL and API key in Settings → Integrations.'
                  : narrowed
                    ? 'No book on the shelf matches these filters.'
                    : 'The shelf is empty. Add books in Readarr or Shelfarr, then run a sync.'
      }</p>`

  const hidden = bookQuery(filters)
  // A new search starts again at the first Google page.
  const hiddenFields = Object.entries(hidden)
    .filter(([name]) => name !== 'q' && name !== 'pages')
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(String(value))}" />`)
    .join('')

  return `<div class="books-page">
    <div class="page-head">
      <h1>${heading}</h1>
      <form class="search" method="get" action="/books" data-search-auto>
        <input type="search" name="q" value="${escapeHtml(filters.q)}" placeholder="Search title, author, ISBN or ASIN" aria-label="Search books by title, author, ISBN or ASIN" enterkeyhint="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
        ${hiddenFields}
        <button class="btn btn-ghost barcode-scan-btn" type="button" data-barcode-scan hidden aria-label="Scan a book barcode" title="Scan an ISBN barcode with the camera"><svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 8V6a2 2 0 0 1 2-2h3M20 8V6a2 2 0 0 0-2-2h-3M4 16v2a2 2 0 0 0 2 2h3M20 16v2a2 2 0 0 1-2 2h-3"/><path d="M7 9v6m3-6v6m4-6v6m3-6v6"/></svg>Scan barcode</button>
        <button class="btn btn-ghost" type="submit">Search</button>
        <button class="btn btn-ghost search-cancel" type="button" data-search-cancel hidden>Cancel</button>
        <span class="search-state" role="status" aria-live="polite" data-search-status hidden></span>
      </form>
    </div>
    ${alert({ error })}
    ${onlineNote ? `<p class="alert alert-warn">${escapeHtml(onlineNote)}</p>` : ''}
    ${
      followedBooks.length && !narrowed && !recommendations && !requested
        ? `<section class="follow-section">
            <h2 class="section-title">More from people you follow</h2>
            <div class="books-grid">${followedBooks
              .map((item) => mediaCard(item, { returnTo: bookHref(filters), local: item, user }))
              .join('')}</div>
          </section>`
        : ''
    }
    ${grid}
    ${pagination({ page, totalPages, basePath: '/books', params: bookQuery(filters), center: true })}
  </div>
  <dialog class="scan-dialog" data-barcode-dialog aria-label="Scan a book barcode">
    <div class="scan-frame">
      <video class="scan-video" data-barcode-video playsinline muted></video>
      <p class="muted small" data-barcode-status role="status" aria-live="polite">Hold the book's barcode in the frame.</p>
      <button class="btn btn-sm btn-ghost" type="button" data-barcode-close>Close</button>
    </div>
  </dialog>`
}

/** One book: the same frame as a film page, with the request and its siblings. */
function bookDetailBody({ user, media, related = [], editions = [], seriesName = null, shelf = [], notice, error }) {
  const profiles = activeServiceProfiles('readarr')
  const fallback = profiles.find((profile) => profile.isDefault) ?? profiles[0] ?? null
  const usesShelfarr = serviceSummary('shelfarr').enabled
  // Readarr may hold the book under its own title, without the series bracket
  // Google adds, so the library state comes from that copy when it exists.
  const state = bookState(media, shelf)
  const available = state.status === MediaStatus.AVAILABLE
  // Readarr can be monitoring a book on its own, with no Discovarr request:
  // both cases mean "already asked for", so neither offers the button again.
  const requested =
    state.active > 0 || state.status === MediaStatus.PROCESSING || state.status === MediaStatus.PENDING
  const year = formatDate(media.releaseDate)
  const external = externalBookUrl(media)
  const source = bookSourceName(media)
  const audio = media.mediaType === MediaType.AUDIOBOOK

  const facts = [
    ['Author', media.author, media.author ? authorHref(media.author) : null],
    ['Release date', year],
    ['Publisher', media.publisher],
    ['Pages', media.pageCount ? `${media.pageCount} pages` : ''],
    ['Genres', (media.genres ?? []).join(', ')],
    seriesName ? ['Series', seriesName] : null,
    media.catalogId ? ['Catalogue', source] : null,
    ['Library', `${MEDIA_STATUS_LABEL[state.status] ?? 'Unknown'}${requested ? ' · requested' : ''}`],
  ].filter((fact) => fact && fact[1])

  const sendButton =
    available && !audio
      ? kindleSendButton({ id: state.owned?.id ?? media.id, title: media.title }, `/media/${media.id}`, user)
      : ''
  // Every media page uses the same Request / Requested / Available words and
  // the same control sizes as the cards in Cinema.
  const action = available
    ? `<div class="media-actions detail-actions book-available-row"><span class="badge badge-available">Available</span>${sendButton}</div>`
    : requested
      ? '<div class="media-actions detail-actions"><span class="badge badge-pending">Requested</span></div>'
      : `<form method="post" action="/media/${media.id}/request" class="media-actions detail-actions request-actions">
          <input type="hidden" name="returnTo" value="/media/${media.id}" />
          <button class="btn btn-sm" type="submit">Request</button>
          <span class="muted small">${
            usesShelfarr
              ? `Shelfarr searches for the ${audio ? 'audiobook' : 'book'} and downloads it.`
              : audio
                ? 'An administrator adds the audiobook to the library.'
                : `Readarr monitors the book and searches for a release${
                    fallback ? ` with “${escapeHtml(fallback.name)}”` : ''
                  }.`
          }</span>
        </form>`

  // The series sits beside the book, like a film's collection beside a film.
  const series = seriesName ? seriesPanel({ media, seriesName, related, shelf }) : ''
  // No series in the title: the author's other books still follow, as cards.
  const more =
    !seriesName && related.length
      ? `<section class="book-more">
        <h2 class="section-title">More by ${
          media.author
            ? `<a class="inline-link" href="${escapeHtml(authorHref(media.author))}">${escapeHtml(media.author)}</a>`
            : 'this author'
        }</h2>
        <div class="books-grid">${related
          .map((item) => mediaCard(item, { returnTo: `/media/${media.id}`, local: item, user }))
          .join('')}</div>
      </section>`
      : ''

  // Every distinct edition of this work sits together at the bottom of the
  // page. Opening one shows its own details and what differs from the main one.
  const family = [media, ...editions]
  const primary = pickBookPrimary(family)
  const orderedEditions = [
    primary,
    ...family
      .filter((book) => book.id !== primary.id)
      .sort(
        (left, right) =>
          String(left.releaseDate ?? '').localeCompare(String(right.releaseDate ?? '')) ||
          Number(left.id) - Number(right.id)
      ),
  ]
  const comparing = primary.id !== media.id
  const editionSummary = comparing
    ? bookEditionSummary(media, primary)
    : bookEditionLabel(media)
      ? bookEditionSummary(media, null)
      : ''
  const editionNote = editionSummary
    ? `<section class="edition-summary panel">
        <p><strong>${comparing ? 'What is different:' : 'This edition:'}</strong> ${escapeHtml(editionSummary)}</p>
        ${
          comparing
            ? `<p class="muted small">Part of <a class="inline-link" href="/media/${primary.id}">${escapeHtml(
                primary.title
              )}</a>.</p>`
            : ''
        }
      </section>`
    : ''
  const editionSection =
    orderedEditions.length > 1
      ? `<section class="book-editions panel">
        <h2 class="section-title">Editions of this book</h2>
        <p class="muted small">Different editions share the same story. Open one to see its own cover, release date, pages and description.</p>
        <ul class="edition-list">${orderedEditions
          .map((book) => {
            const current = book.id === media.id
            const main = book.id === primary.id
            const status = bookState(book, shelf).status
            const done = bookOnShelf(book, shelf)
            const editionYear = String(book.releaseDate ?? '').slice(0, 4)
            const label = main ? 'Main edition' : bookEditionLabel(book) || 'Another edition'
            const pages = Number(book.pageCount) ? `${book.pageCount} pages` : ''
            const state =
              status === MediaStatus.AVAILABLE ? 'Available' : done ? 'Requested' : ''
            const meta = [
              label,
              book.mediaType === MediaType.AUDIOBOOK ? 'Audiobook' : '',
              editionYear,
              pages,
              state,
              current ? 'This edition' : '',
            ]
              .filter(Boolean)
              .join(' · ')
            const diff = main ? '' : bookEditionSummary(book, primary)
            const posterHtml = poster(book)
            return `<li class="collection-part${current ? ' is-current' : ''}">
              ${
                current
                  ? `<span class="collection-poster" aria-hidden="true">${posterHtml}</span>`
                  : `<a class="collection-poster" href="/media/${book.id}" aria-hidden="true" tabindex="-1">${posterHtml}</a>`
              }
              <span class="collection-text">
                ${current ? `<strong>${escapeHtml(book.title)}</strong>` : `<a href="/media/${book.id}">${escapeHtml(book.title)}</a>`}
                <span class="muted small">${escapeHtml(meta)}</span>
                ${diff ? `<span class="edition-diff muted small">${escapeHtml(diff)}</span>` : ''}
              </span>
            </li>`
          })
          .join('')}</ul>
      </section>`
      : ''

  const meta = [
    audio ? 'Audiobook' : 'Ebook',
    media.author
      ? `<a class="inline-link" href="${escapeHtml(authorHref(media.author))}">${escapeHtml(media.author)}</a>`
      : null,
    year ? year.slice(0, 4) : null,
  ]
    .filter(Boolean)
    .join(' · ')

  const watched = user ? store.isWatched(user.id, media.tmdbId, media.mediaType) : false
  const watchToggle = `<form method="post" action="/watchlist/toggle" class="watch-toggle">
      <input type="hidden" name="tmdbId" value="${escapeHtml(String(media.tmdbId))}" />
      <input type="hidden" name="mediaType" value="${escapeHtml(media.mediaType)}" />
      <input type="hidden" name="title" value="${escapeHtml(media.title)}" />
      <input type="hidden" name="posterPath" value="${escapeHtml(media.posterPath ?? '')}" />
      <input type="hidden" name="releaseDate" value="${escapeHtml(media.releaseDate ?? '')}" />
      <input type="hidden" name="returnTo" value="/media/${media.id}" />
      <button class="btn btn-sm btn-ghost" type="submit">${btnIcon(watched ? 'starFilled' : 'star')}${watched ? 'Saved to your watchlist' : 'Save to watchlist'}</button>
    </form>`

  return `<a class="back" href="/books">← Back to books</a>
    ${alert({ notice, error })}
    <div class="detail-wrap${series ? ' has-collection' : ''}">
      <div class="detail-main">
        <section class="detail">
          ${poster(media, 'poster-lg')}
          <div class="detail-body">
            <h1>${escapeHtml(media.title)}</h1>
            <p class="media-meta">${meta}</p>
            <p class="overview">${escapeHtml(media.overview || 'No description available yet.')}</p>
            ${
              facts.length
                ? `<dl class="facts">${facts
                    .map(
                      ([label, value, href]) =>
                        `<div class="fact"><dt>${escapeHtml(label)}</dt><dd>${
                          href
                            ? `<a class="inline-link" href="${escapeHtml(href)}">${escapeHtml(value)}</a>`
                            : escapeHtml(value)
                        }</dd></div>`
                    )
                    .join('')}</dl>`
                : ''
            }
            ${editionNote}
            ${action}
            ${watchToggle}
            ${
              external
                ? `<p class="muted small"><a class="inline-link" href="${escapeHtml(
                    external
                  )}" target="_blank" rel="noreferrer noopener">Open on ${escapeHtml(source)}</a></p>`
                : ''
            }
          </div>
        </section>
        ${more}
        ${editionSection}
      </div>
      ${series}
    </div>`
}

/**
 * The shared browse page for networks, studios and genre lists. The old pages
 * printed a wall of every logo or genre above the results; those lists now live
 * in the right-hand rail as toggles, so the grid gets the whole page.
 */
async function catalogueBody({ browse, basePath, mediaType, filters, page = 1, plex, user = null }) {
  const isMovie = mediaType === MediaType.MOVIE
  const label =
    browse === 'networks' ? 'Networks' : browse === 'studios' ? 'Studios' : isMovie ? 'Movie genres' : 'Series genres'

  if (!tmdbConfigured()) return discoverLayout(browse, browseUnavailable(label))

  const genres = await genreList(mediaType).catch(() => [])
  const types = contentTypeOptions(mediaType)

  // Networks and streaming services are two catalogues in TMDB, and the page
  // names whatever was picked from either, including ids only a live search
  // knows about.
  const studioBrands = isMovie
    ? studioOptions().filter((studio) => filters.studios.some((id) => String(id) === String(studio.id)))
    : []
  const networkBrands = isMovie ? [] : await resolveBrandNames('network', filters.networks)
  const serviceBrands = await resolveBrandNames('provider', filters.providers)
  const chosenNames = [...studioBrands, ...networkBrands, ...serviceBrands].map((brand) => brand.name)
  const genreNames = genres
    .filter((genre) => filters.genres.some((id) => String(id) === String(genre.id)))
    .map((genre) => genre.name)
  const typeNames = types.filter((type) => filters.kinds.includes(type.id)).map((type) => type.name)

  const leading = [...typeNames, ...genreNames]
  const noun = isMovie ? 'Films' : 'Series'
  const title = chosenNames.length ? chosenNames.join(' + ') : leading.length ? leading.join(' + ') : label
  const subtitle = chosenNames.length
    ? `${leading.length ? `${leading.join(' + ')} ${noun.toLowerCase()}` : noun} from ${chosenNames.join(', ')}.`
    : leading.length
      ? `${noun} in ${leading.join(' + ')}.`
      : `Every ${isMovie ? 'film' : 'series'} we can find, most popular first — narrow it with the panel on the right.`

  // A single studio or network brings its logo; a streaming service has none in
  // the provider catalogue, so its name carries the page instead.
  const brand = isMovie
    ? studioBrands[0] ?? null
    : networkBrands.length === 1 && !serviceBrands.length
      ? networkBrands[0]
      : null
  const logo = brand ? await (isMovie ? studioWithLogo : networkWithLogo)(brand) : null

  // The availability switch lists every downloaded title of this section from
  // the library itself, with the genre and year filters that local rows carry.
  const availableMode = Boolean(filters.available)
  const collectionMode = filters.collections && isMovie && !availableMode
  let result
  let scanned = null
  let collections = []
  let items
  let badges

  if (availableMode) {
    const matches = store
      .listMedia({ type: mediaType })
      .filter((item) => {
        if (item.status !== MediaStatus.AVAILABLE) return false
        if (genreNames.length && !genreNames.every((name) => (item.genres ?? []).includes(name))) {
          return false
        }
        const year = Number(String(item.releaseDate ?? '').slice(0, 4)) || null
        if (filters.from && (!year || year < filters.from)) return false
        if (filters.to && (!year || year > filters.to)) return false
        return true
      })
      .sort((left, right) =>
        String(right.releaseDate ?? '').localeCompare(String(left.releaseDate ?? ''))
      )
    const totalPages = Math.max(1, Math.ceil(matches.length / PER_PAGE))
    const currentPage = Math.min(page, totalPages)
    result = {
      items: matches.slice((currentPage - 1) * PER_PAGE, currentPage * PER_PAGE),
      page: currentPage,
      totalPages,
      totalResults: matches.length,
    }
    items = result.items
    badges = await cardLinks(items)
  } else {
    result = await discoverPage(mediaType, discoverQuery(mediaType, filters, filters.sort), {
      // The collections view fills its grid from several result pages, so it has
      // no pager of its own rather than reading the same films twice.
      page: collectionMode ? 1 : page,
      sort: filters.sort,
    })
    // TMDB cannot filter on collections, so the grid is built here: the films the
    // filters returned, grouped into the collections they belong to.
    const visible = filterDiscoverItems(result.items)
    scanned = collectionMode
      ? await scanCollections({
          mediaType,
          filters,
          first: visible,
          totalPages: result.totalPages,
        })
      : null
    collections = scanned?.collections ?? []
    items = collectionMode ? [] : visible
    // Play badges are resolved from the per-title cache under a short budget, so
    // a grid never waits on a slow service.
    badges = collectionMode ? new Map() : await cardLinks(items)
  }
  const collectionNote = collectionMode
    ? ` Only collections that match these filters, grouped from the top ${scanned.films} matches.`
    : ''
  const availableNote = availableMode ? ' Showing the titles already downloaded in your library.' : ''
  // How many titles TMDB actually has for these filters, so two pages read as
  // everything there is instead of a list that stopped early.
  const countNote = !availableMode && result.totalResults ? ` ${result.totalResults.toLocaleString('en-US')} in all.` : ''
  const subhead = `${subtitle}${collectionNote}${collectionMode ? '' : countNote}${availableNote}`

  const head = logo
    ? `<div class="brand-head">
        ${brandLogo(logo.name, logo.logoPath)}
        <div>
          <h1>${escapeHtml(title)}</h1>
          <p class="muted">${escapeHtml(subhead)}</p>
        </div>
      </div>`
    : `<div class="page-head">
        <div>
          <h1>${escapeHtml(title)}</h1>
          <p class="muted">${escapeHtml(subhead)}</p>
        </div>
      </div>`

  const grid = collectionMode
    ? collections.length
      ? `<div class="grid">${collections.map((collection) => collectionCard(collection)).join('')}</div>`
      : '<p class="empty">No collections match these filters.</p>'
    : mediaGrid(items, { returnTo: browseHref(basePath, filterParams(filters)), plex, badges, user })

  return discoverLayout(
    browse,
    `${head}
    ${grid}
    ${
      collectionMode
        ? ''
        : pagination({
            page: result.page,
            totalPages: result.totalPages,
            basePath,
            params: filterParams(filters),
          })
    }`,
    await filterRail({
      action: basePath,
      mediaType,
      filters,
      genres,
      networks: networkOptions(),
      // The printed services follow TMDB's order for the region, not a list of
      // ids typed into the app.
      providers: await providerChoices(),
      studios: studioOptions(),
      types,
      clearHref: basePath,
    })
  )
}

async function recommendationsBody({ user, plex }) {
  if (!tmdbConfigured()) return discoverLayout('recommendations', browseUnavailable('Recommendations'))

  const seeds = []
  const seen = new Set()
  const addSeed = (mediaType, tmdbId, title, why) => {
    if (!tmdbId || !title) return
    const key = `${mediaType}:${tmdbId}`
    if (seen.has(key)) return
    seen.add(key)
    seeds.push({ mediaType, tmdbId, title, why })
  }

  // The library speaks first: what a household actually watches says more about
  // its taste than what it once asked for. The watchlist and requests fill the
  // gaps while a library is still small.
  for (const media of store.listMedia({})) {
    if (media.status === MediaStatus.AVAILABLE) addSeed(media.mediaType, media.tmdbId, media.title, 'library')
  }
  for (const saved of store.listWatchlist(user.id)) {
    addSeed(saved.mediaType, saved.tmdbId, saved.title, 'watchlist')
  }
  for (const request of store.listRequests({ userId: user.id, take: 8 })) {
    if (request.media?.tmdbId) addSeed(request.media.mediaType, request.media.tmdbId, request.media.title, 'requested')
  }

  const chosen = seeds.slice(0, 3)
  const items = filterDiscoverItems(
    await recommendedTitles(chosen.map(({ mediaType, tmdbId }) => ({ mediaType, tmdbId })))
  )

  const titles = chosen.map((seed) => seed.title).join(', ')
  const reason = !chosen.length
    ? 'Popular titles to start with — request a few and this page follows your taste.'
    : chosen[0].why === 'library'
      ? `Because ${titles} ${chosen.length === 1 ? 'is' : 'are'} in your library.`
      : chosen[0].why === 'watchlist'
        ? `Because you saved ${titles}.`
        : `Because you requested ${titles}.`

  return discoverLayout(
    'recommendations',
    `<div class="page-head">
      <div>
        <h1>Recommendations</h1>
        <p class="muted">${escapeHtml(reason)}</p>
      </div>
    </div>
    ${mediaGrid(items, { returnTo: '/recommendations', plex, user })}`
  )
}

function formatDate(value) {
  return value ? String(value).slice(0, 10) : null
}

function initials(name) {
  return String(name ?? '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0] ?? '')
    .join('')
    .toUpperCase()
}

function artwork(path, size) {
  return `/img/${size}/${escapeHtml(String(path).replace(/^\//, ''))}`
}

function providerGroups(watch) {
  return [
    ['Streaming', watch.flatrate],
    ['Free', watch.free],
    ['Rent', watch.rent],
    ['Buy', watch.buy],
  ].filter(([, providers]) => providers.length > 0)
}

function watchPanel(details) {
  const watch = details?.watch
  if (!watch) return ''

  const groups = providerGroups(watch)

  return `<section class="panel">
    <h2 style="margin: 0">Where to watch</h2>
    ${
      groups.length
        ? groups
            .map(
              ([label, providers]) => `<div class="provider-group">
              <p class="muted small">${escapeHtml(label)}</p>
              <div class="providers">
                ${providers
                  .map(
                    (provider) => `<span class="provider" title="${escapeHtml(provider.name)}">
                      ${provider.logoPath ? `<img src="${artwork(provider.logoPath, 'w92')}" alt="" loading="lazy" />` : ''}
                      <span>${escapeHtml(provider.name)}</span>
                    </span>`
                  )
                  .join('')}
              </div>
            </div>`
            )
            .join('')
        : `<p class="muted small">No streaming, rental or purchase options listed for ${escapeHtml(watch.region)}.</p>`
    }
    <p class="muted small">Availability for ${escapeHtml(watch.region)} from JustWatch${
      watch.link
        ? ` · <a class="inline-link" href="${escapeHtml(watch.link)}" target="_blank" rel="noreferrer noopener">all options</a>`
        : ''
    }</p>
  </section>`
}

function castPanel(details) {
  if (!details?.cast?.length) return ''

  return `<section class="panel">
    <h2 style="margin: 0">Cast</h2>
    <div class="cast-grid">
      ${details.cast
        .map((member) => {
          // TMDB has no headshot for plenty of character actors, so those tiles
          // borrow a still from one of that person's own titles instead of
          // showing initials.
          const image = member.profilePath ?? member.artworkPath ?? null
          const borrowed = !member.profilePath && Boolean(member.artworkPath)
          return `<a class="cast" href="/person/${escapeHtml(member.id)}">
            ${
              image
                ? `<img class="cast-photo${borrowed ? ' cast-photo-borrowed' : ''}" src="${artwork(
                    image,
                    'w185'
                  )}" alt="" loading="lazy" />`
                : `<span class="cast-photo cast-photo-empty">${escapeHtml(initials(member.name))}</span>`
            }
            <strong>${escapeHtml(member.name)}</strong>
            ${member.character ? `<span class="muted small">${escapeHtml(member.character)}</span>` : ''}
          </a>`
        })
        .join('')}
    </div>
  </section>`
}

/** One person: photo, biography and every title they are credited in. */
function personBody({ person, page = 1, plex = {}, user = null }) {
  const totalPages = Math.max(1, Math.ceil(person.credits.length / PER_PAGE))
  const current = Math.min(page, totalPages)
  const credits = person.credits.slice((current - 1) * PER_PAGE, current * PER_PAGE)

  const born = [formatDate(person.birthday), person.placeOfBirth].filter(Boolean).join(' · ')
  const facts = [
    ['Known for', person.knownFor],
    ['Born', born || null],
    ['Died', formatDate(person.deathday)],
    ['Credits', person.credits.length ? `${person.credits.length} titles` : null],
  ].filter((fact) => fact[1])

  const biography = String(person.biography ?? '').trim()
  const bioHtml = biography
    ? biography
        .split(/\n{2,}/)
        .slice(0, 5)
        .map((paragraph) => `<p>${escapeHtml(paragraph.trim())}</p>`)
        .join('')
    : '<p class="muted">No biography for this person yet.</p>'

  return `<a class="back" href="/">← Back to discover</a>
    <section class="person-head">
      ${
        person.profilePath
          ? `<div class="person-photo"><img src="${artwork(person.profilePath, 'w300')}" alt="${escapeHtml(
              person.name
            )}" loading="lazy" /></div>`
          : `<div class="person-photo person-photo-empty">${escapeHtml(initials(person.name))}</div>`
      }
      <div class="person-info">
        <div class="person-title">
          <h1>${escapeHtml(person.name)}</h1>
          ${followButton(user, {
            kind: 'person',
            key: String(person.id),
            name: person.name,
            imagePath: person.profilePath ?? '',
            returnTo: `/person/${person.id}`,
          })}
        </div>
        ${
          facts.length
            ? `<dl class="facts">${facts
                .map(
                  ([label, value]) => `<div class="fact"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`
                )
                .join('')}</dl>`
            : ''
        }
        <div class="person-bio">${bioHtml}</div>
      </div>
    </section>
    <h2 class="section-title">Known for</h2>
    ${mediaGrid(credits, { returnTo: `/person/${person.id}`, plex })}
    ${pagination({ page: current, totalPages, basePath: `/person/${person.id}` })}`
}

function seasonEpisodeCount(season) {
  return Number(season.episodes ?? season.episodeCount ?? 0)
}

/**
 * One season row. The summary opens an episode list that is fetched the first
 * time the season is opened, and the checkbox (present only while the title can
 * still be requested) picks the season for the request.
 */
function seasonRow({ season, stored, tmdbId, pickable }) {
  const number = season.seasonNumber
  const available = stored?.status === MediaStatus.AVAILABLE
  const count = seasonEpisodeCount(season)
  const target = `/partial/tv/${escapeHtml(String(tmdbId))}/season/${escapeHtml(String(number))}`

  return `<div class="season-row">
    <details class="season-block" data-episodes="${target}">
      <summary>
        <span>${escapeHtml(season.name ?? `Season ${number}`)}</span>
        <span class="muted small">${count ? `${count} episodes` : 'Episode list'}</span>
      </summary>
      <div class="episode-list"><p class="muted small">Open the season to load its episodes.</p></div>
    </details>
    ${
      pickable
        ? `<label class="season-pick">
            <input type="checkbox" name="season" value="${escapeHtml(String(number))}" ${
              available ? 'disabled' : 'checked'
            } />
            <span>${available ? 'Available' : 'Include'}</span>
          </label>`
        : `<span class="season-pick">${stored ? statusBadge(stored.status) : ''}</span>`
    }
  </div>`
}

/** The other films of a collection, requestable from beside the title page. */
function collectionPanel(collection) {
  if (!collection?.parts?.length) return ''
  const count = collection.parts.length

  return `<aside class="collection-side panel">
    <h2 style="margin: 0">${escapeHtml(collection.name)}</h2>
    <p class="muted small">${count} film${count === 1 ? '' : 's'} in this collection · tick any you are missing</p>
    <form method="post" action="/collection/${escapeHtml(String(collection.id))}/request" class="collection-form">
      <input type="hidden" name="returnTo" value="${escapeHtml(collection.returnTo ?? '/')}" />
      <label class="switch-row"><input type="checkbox" data-collection-all checked /> <span>Select all</span></label>
      <ul class="collection-parts">
        ${collection.parts
          .map((part) => {
            const href = `/title/movie/${escapeHtml(String(part.tmdbId))}`
            const year = formatDate(part.releaseDate)
            const state = part.current
              ? ' · This title'
              : part.state === 'library'
                ? ' · Available'
                : part.state === 'requested'
                  ? ' · Requested'
                  : ''
            const locked = Boolean(part.state) || Boolean(part.current)
            return `<li class="collection-part${part.current ? ' is-current' : ''}">
              <input type="checkbox" name="tmdbId" value="${escapeHtml(String(part.tmdbId))}" ${
                locked ? 'disabled' : 'checked'
              } data-collection-part />
              <a class="collection-poster" href="${href}">
                ${
                  part.posterPath
                    ? `<img src="${artwork(part.posterPath, 'w92')}" alt="" loading="lazy" />`
                    : '<span class="collection-poster-empty" aria-hidden="true"></span>'
                }
              </a>
              <span class="collection-text">
                <a href="${href}">${escapeHtml(part.title)}</a>
                <span class="muted small">${escapeHtml(year ? year.slice(0, 4) : '')}${escapeHtml(state)}</span>
              </span>
            </li>`
          })
          .join('')}
      </ul>
      <button class="btn" type="submit">Request selected</button>
    </form>
  </aside>`
}

function detailBody({ user, media, details, notice, error, plex = null, remote = null, collection = null, trailer = null, streaming = [] }) {
  const entry = media ?? details
  const isTv = entry.mediaType === MediaType.TV
  const kind = isTv ? 'sonarr' : 'radarr'
  const profiles = activeServiceProfiles(kind)
  const storedSeasons = media ? store.listSeasons(media.id) : []
  const detailSeasons = (details?.seasons ?? []).map((season) => ({
    seasonNumber: season.seasonNumber,
    name: season.name ?? `Season ${season.seasonNumber}`,
    episodeCount: seasonEpisodeCount(season),
  }))
  const listedSeasons = detailSeasons.length
    ? detailSeasons
    : storedSeasons.map((season) => ({
        seasonNumber: season.seasonNumber,
        name: season.name,
        episodeCount: season.episodeCount,
      }))

  const totalEpisodes =
    details?.totalEpisodes ?? storedSeasons.reduce((sum, season) => sum + (season.episodeCount ?? 0), 0)
  const seasonCount =
    details?.totalSeasons ?? (storedSeasons.length || entry.seasonsCount || listedSeasons.length || null)

  const facts = [
    ['Release date', formatDate(entry.releaseDate)],
    isTv ? ['Seasons', seasonCount ? String(seasonCount) : null] : null,
    isTv ? ['Episodes', totalEpisodes ? String(totalEpisodes) : null] : null,
    isTv ? ['Last aired', formatDate(details?.lastAirDate)] : null,
    entry.runtime ? [isTv ? 'Episode runtime' : 'Runtime', `${entry.runtime} min`] : null,
    details?.rating ? ['Rating', `${details.rating}/10 from ${details.votes.toLocaleString('en-US')} votes`] : null,
    details?.releaseStatus ? ['Release status', details.releaseStatus] : null,
    entry.genres?.length ? ['Genres', entry.genres.join(', ')] : null,
    details?.directors?.length ? ['Director', details.directors.join(', ')] : null,
    details?.creators?.length ? ['Created by', details.creators.join(', ')] : null,
    details?.networks?.length ? ['Network', details.networks.join(', ')] : null,
    media
      ? ['Library', `${MEDIA_STATUS_LABEL[media.status] ?? 'Unknown'} · ${media.activeRequests} active request(s)`]
      : null,
  ].filter((fact) => fact && fact[1])

  const factsHtml = facts.length
    ? `<dl class="facts">${facts
        .map(([label, value]) => `<div class="fact"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`)
        .join('')}</dl>`
    : ''

  // Plex already holds the file even when the local row has not caught up, so
  // both count as "here" and neither offers a request again.
  const isAvailable = media?.status === MediaStatus.AVAILABLE || Boolean(plex)
  // Discovarr knows about its own active requests; Radarr/Sonarr know about
  // titles added straight in the download manager. Either one blocks a second
  // request instead of silently filing a duplicate.
  const requestedHere = (media?.activeRequests ?? 0) > 0
  const inService = remote?.found === true
  const blocked = !isAvailable && (requestedHere || inService)
  const pickable = isTv && !isAvailable && !blocked

  // The request dialog always says which profile the download will use: a menu
  // when there is a choice, a readout when the service has only one.
  const fallbackProfile = profiles.find((profile) => profile.isDefault) ?? profiles[0] ?? null
  const profilePicker =
    profiles.length > 1
      ? `<label class="request-profile">Quality profile
          <select name="profile">
            ${profiles
              .map(
                (profile, index) =>
                  `<option value="${index}" ${profile.isDefault ? 'selected' : ''}>${escapeHtml(profile.name)}${
                    profile.isDefault ? ' (default)' : ''
                  }</option>`
              )
              .join('')}
          </select>
        </label>`
      : `<div class="request-profile profile-readout">
          <span class="muted small">Quality profile</span>
          <strong>${escapeHtml(fallbackProfile?.name ?? 'Default')}</strong>
          ${
            fallbackProfile?.profileName
              ? `<span class="muted small">${escapeHtml(fallbackProfile.profileName)}</span>`
              : ''
          }
        </div>`

  const seasonRows = isTv
    ? listedSeasons
        .map((season) =>
          seasonRow({
            season,
            stored: storedSeasons.find((candidate) => candidate.seasonNumber === season.seasonNumber),
            tmdbId: entry.tmdbId,
            pickable,
          })
        )
        .join('')
    : ''

  const seasonsBlock = seasonRows
    ? `<section class="panel season-panel">
        <h2 style="margin: 0">Seasons</h2>
        ${
          pickable
            ? `<label class="switch-row">
                <input type="checkbox" name="allSeasons" value="on" checked data-season-all />
                <span>All seasons</span>
              </label>
              <div class="season-rows" data-season-list>${seasonRows}</div>`
            : `<div class="season-rows">${seasonRows}</div>`
        }
      </section>`
    : ''

  const plexRow = plex
    ? `<div class="plex-row">
        <span class="badge badge-available">On Plex</span>
        <a class="btn btn-sm btn-plex" href="${escapeHtml(plex.playUrl)}" target="_blank" rel="noreferrer noopener">${btnIcon('play')}Play on Plex</a>
        <span class="muted small">${escapeHtml(plex.library)}</span>
      </div>`
    : ''

  // The services this household already pays for, beside the Plex button: the
  // same play icon, opening the title on that service instead of in Plex. Empty
  // until services are ticked in settings.
  const streamingRow = streaming.length
    ? `<div class="play-row">${streaming
        .map(
          (service) =>
            `<a class="btn btn-sm btn-watch" href="${escapeHtml(service.url)}" target="_blank" rel="noreferrer noopener" title="Play ${escapeHtml(
              entry.title
            )} on ${escapeHtml(service.name)}" aria-label="Play ${escapeHtml(entry.title)} on ${escapeHtml(
              service.name
            )}">${btnIcon('play')}Play on ${escapeHtml(service.name)}</a>`
        )
        .join('')}</div>`
    : ''

  const quota = quotaSummary(user)[isTv ? 'tv' : 'movie']
  const quotaLine =
    quota.limit > 0 ? `<p class="muted small">${quota.used}/${quota.limit} requests used this month</p>` : ''

  let action

  if (isAvailable) {
    action = '<div class="media-actions detail-actions"><span class="badge badge-available">Available</span></div>'
  } else if (blocked) {
    const where = [
      requestedHere ? 'Requested in Discovarr' : null,
      inService ? `Already in ${isTv ? 'Sonarr' : 'Radarr'}` : null,
    ]
      .filter(Boolean)
      .join(' · ')

    action = `<div class="media-actions detail-actions">
      <span class="badge badge-pending">Requested</span>
      ${where ? `<span class="muted small">${escapeHtml(where)}</span>` : ''}
    </div>`
  } else {
    const formAction = media ? `/media/${media.id}/request` : '/media/import'
    // The configuration lives in a small dialog: seasons and quality profile are
    // only worth looking at once the request is actually being set up.
    action = `<div class="media-actions detail-actions"><div class="action-open">
      <button class="btn btn-sm" type="button" data-dialog-open="request-dialog">Request</button>
      ${quotaLine}
    </div></div>
    <dialog class="dialog request-dialog" id="request-dialog">
      <form method="post" action="${formAction}" class="stack">
        ${
          media
            ? `<input type="hidden" name="returnTo" value="/media/${media.id}" />`
            : `<input type="hidden" name="tmdbId" value="${escapeHtml(entry.tmdbId)}" />
               <input type="hidden" name="mediaType" value="${escapeHtml(entry.mediaType)}" />
               <input type="hidden" name="returnTo" value="/" />`
        }
        ${isTv ? '<input type="hidden" name="seasonsSubmitted" value="1" />' : ''}
        <div class="dialog-head">
          <h2>Request ${escapeHtml(entry.title)}</h2>
          <button class="icon-btn" type="button" data-dialog-close aria-label="Close">${btnIcon('close')}</button>
        </div>
        <p class="muted small">${
          isTv
            ? 'Pick the seasons to monitor and the quality profile the download should use.'
            : 'Pick the quality profile the download should use.'
        }</p>
        ${seasonsBlock}
        ${profilePicker}
        <div class="request-actions">
          <button class="btn" type="submit">Request</button>
          <button class="btn btn-ghost" type="button" data-dialog-close>Cancel</button>
        </div>
      </form>
    </dialog>`
  }

  const meta = [
    isTv ? 'Series' : 'Movie',
    formatDate(entry.releaseDate)?.slice(0, 4),
    entry.runtime ? `${entry.runtime} min` : null,
    ...(entry.genres ?? []),
  ]
    .filter(Boolean)
    .join(' · ')

  const returnHere = media ? `/media/${media.id}` : `/title/${entry.mediaType}/${entry.tmdbId}`
  const watched = store.isWatched(user?.id, entry.tmdbId, entry.mediaType)
  const watchToggle = `<form method="post" action="/watchlist/toggle" class="watch-toggle">
      <input type="hidden" name="tmdbId" value="${escapeHtml(entry.tmdbId)}" />
      <input type="hidden" name="mediaType" value="${escapeHtml(entry.mediaType)}" />
      <input type="hidden" name="title" value="${escapeHtml(entry.title)}" />
      <input type="hidden" name="posterPath" value="${escapeHtml(entry.posterPath ?? '')}" />
      <input type="hidden" name="releaseDate" value="${escapeHtml(entry.releaseDate ?? '')}" />
      <input type="hidden" name="returnTo" value="${escapeHtml(returnHere)}" />
      <button class="btn btn-sm btn-ghost" type="submit">${btnIcon(watched ? 'starFilled' : 'star')}${watched ? 'Saved to your watchlist' : 'Save to watchlist'}</button>
    </form>`

  const backdropPath = entry.backdropPath ?? details?.backdropPath ?? null
  // The title's own artwork, blurred far enough that it reads as a tint of the
  // page rather than a picture competing with the poster.
  const backdrop = backdropPath
    ? `<div class="detail-backdrop" aria-hidden="true" style="background-image: url('${artwork(
        backdropPath,
        'w780'
      )}')"></div>`
    : ''

  // The title page gets the same muted inline trailer the hero uses, with its
  // own sound toggle. The still artwork stays behind it until the video loads.
  const trailerKey = trailerKeyOf(trailer)
  const trailerArtPath = backdropPath ?? entry.posterPath ?? details?.posterPath ?? null
  const trailerArt = trailerArtPath ? artwork(trailerArtPath, backdropPath ? 'w780' : 'w500') : null
  const detailTrailer = trailerKey
    ? `<div class="detail-trailer" data-detail-trailer>
        ${trailerArt ? `<div class="detail-trailer-art" aria-hidden="true" style="background-image: url('${escapeHtml(trailerArt)}')"></div>` : ''}
        ${trailerIframe({ key: trailerKey, title: entry.title ?? 'Title', className: 'detail-video', attr: 'data-detail-video' })}
        <div class="detail-trailer-shade" aria-hidden="true"></div>
        <button class="btn btn-sm btn-ghost detail-sound" type="button" data-detail-sound aria-pressed="false">${btnIcon('muted')}Sound off</button>
      </div>`
    : ''

  return `${backdrop}
    <a class="back" href="/">← Back to discover</a>
    ${alert({ notice, error })}
    <div class="detail-wrap${collection?.parts?.length ? ' has-collection' : ''}">
      <div class="detail-main">
        ${detailTrailer}
        <section class="detail">
          ${poster({ ...entry, posterPath: entry.posterPath ?? details?.posterPath ?? null }, 'poster-lg')}
          <div class="detail-body">
            <h1>${escapeHtml(entry.title)}</h1>
            ${details?.tagline ? `<p class="tagline">${escapeHtml(details.tagline)}</p>` : ''}
            <p class="media-meta">${escapeHtml(meta)}</p>
            <p class="overview">${escapeHtml(entry.overview || details?.overview || 'No description available yet.')}</p>
            ${factsHtml}
            ${plexRow}
            ${streamingRow}
            ${pickable ? '' : seasonsBlock}
            ${action}
            ${watchToggle}
            ${
              trailer
                ? `<p><a class="btn btn-sm btn-ghost" href="${escapeHtml(trailer.url)}" target="_blank" rel="noreferrer noopener">${btnIcon('play')}Watch trailer</a></p>`
                : ''
            }
          </div>
        </section>
        ${castPanel(details)}
        ${watchPanel(details)}
        ${
          details
            ? `<p class="muted small">Metadata from TMDB.${
                collection
                  ? ` · <a href="/collection/${collection.id}">All ${collection.parts.length} films in ${escapeHtml(
                      collection.name
                    )}</a>`
                  : ''
              }</p>`
            : ''
        }
      </div>
      ${collectionPanel(collection)}
    </div>`
}

/**
 * The rest of a film's collection, with anything already held locally marked so
 * the panel only offers what is actually missing.
 */
async function loadCollection(details, mediaType, currentTmdbId, returnTo) {
  if (mediaType !== MediaType.MOVIE || !details?.collection?.id) return null

  try {
    const collection = await collectionDetails(details.collection.id)
    // The whole collection, so the panel reads as one set: the film on screen is
    // marked rather than left out.
    const parts = collection.parts.map((part) => ({
      ...part,
      current: Number(part.tmdbId) === Number(currentTmdbId),
      state: partState(part.tmdbId),
    }))

    return { ...collection, parts, returnTo }
  } catch {
    return null
  }
}

/** 'library', 'requested' or null for one film of a collection. */
function partState(tmdbId) {
  const local = store.getMediaByTmdb(Number(tmdbId), MediaType.MOVIE)
  if (!local) return null
  if (local.status === MediaStatus.AVAILABLE) return 'library'

  const active = store
    .listRequestsForMedia(local.id)
    .some((request) => ACTIVE_REQUEST_STATUSES.includes(request.status))
  return active ? 'requested' : null
}

/**
 * The season picker sends "all seasons" or a list of ticked ones. null means
 * everything, which is what the request service defaults to.
 */
function seasonSelection(body) {
  if (body.allSeasons === 'on' || body.allSeasons === '1') return null
  if (!body.seasonsSubmitted) return null
  const raw = body.season === undefined ? [] : [].concat(body.season)
  return raw.map(Number).filter((number) => Number.isInteger(number))
}

function episodesHtml(season) {
  const head = season.overview ? `<p class="muted small">${escapeHtml(season.overview)}</p>` : ''
  const episodes = season.episodes.length
    ? season.episodes
        .map(
          (episode) => `<article class="episode">
            <div class="episode-head">
              <strong>${escapeHtml(String(episode.number))}. ${escapeHtml(episode.name)}</strong>
              <span class="muted small">${escapeHtml(episode.airDate ? formatDate(episode.airDate) : 'Unaired')}${
                episode.runtime ? ` · ${episode.runtime} min` : ''
              }</span>
            </div>
            <p class="episode-overview">${escapeHtml(episode.overview || 'No description yet.')}</p>
          </article>`
        )
        .join('')
    : '<p class="muted small">No episodes listed for this season.</p>'

  return `${head}${episodes}`
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

function watchlistBody({ items, type = 'all', notice, error, user = null }) {
  const isBook = (item) => item.mediaType === MediaType.BOOK || item.mediaType === MediaType.AUDIOBOOK
  const shown =
    type === 'books' ? items.filter(isBook) : type === 'media' ? items.filter((item) => !isBook(item)) : items

  // A saved catalogue book may be held by Readarr under its own title, so the
  // shelf is read once to find that copy.
  const shelf = shown.some(isBook)
    ? mergeBookShelf([
        ...store.listMedia({ type: MediaType.BOOK }),
        ...store.listMedia({ type: MediaType.AUDIOBOOK }),
      ])
    : []

  const cards = shown.map((item) => {
    const book = isBook(item)
    const local = item.local?.id ? store.getMedia(item.local.id) : null
    const active = local
      ? store.listRequestsForMedia(local.id).filter((request) => request.status === 1 || request.status === 2)
      : []
    const state = local && book ? bookState(local, shelf) : null
    const status = state?.status ?? local?.status

    const year = item.releaseDate ? item.releaseDate.slice(0, 4) : ''
    const meta = `${book ? (item.mediaType === MediaType.AUDIOBOOK ? 'Audiobook' : 'Ebook') : item.mediaType === 'tv' ? 'Series' : 'Film'}${
      year ? ` · ${year}` : ''
    }${status === MediaStatus.AVAILABLE ? ' · Available' : ''}`

    // A book has no TMDB page, so it opens its own shelf row; a film without a
    // local row still has the TMDB-backed title page.
    const href = local ? `/media/${local.id}` : book ? null : `/title/${item.mediaType}/${item.tmdbId}`
    const preview = book
      ? ''
      : previewAttrs({
          mediaType: item.mediaType,
          tmdbId: item.tmdbId,
          title: item.title,
          meta,
          posterPath: item.posterPath ?? local?.posterPath ?? null,
        })

    return `<div class="watch-row">
      ${poster({ ...(local ?? {}), title: item.title, posterPath: item.posterPath ?? local?.posterPath ?? null })}
      <div class="watch-body">
        ${
          href
            ? `<a class="media-title" href="${href}"${preview}>${escapeHtml(item.title)}</a>`
            : `<span class="media-title">${escapeHtml(item.title)}</span>`
        }
        <p class="media-meta">${escapeHtml(meta)}</p>
        <div class="media-actions">${requestAction(
          item,
          local
            ? {
                ...local,
                status,
                activeRequests: Math.max(local.activeRequests ?? 0, active.length, state?.active ?? 0),
              }
            : null,
          '/watchlist',
          null,
          user
        )}</div>
      </div>
      <form method="post" action="/watchlist/toggle">
        <input type="hidden" name="tmdbId" value="${escapeHtml(String(item.tmdbId))}" />
        <input type="hidden" name="mediaType" value="${escapeHtml(item.mediaType)}" />
        <input type="hidden" name="title" value="${escapeHtml(item.title)}" />
        <input type="hidden" name="returnTo" value="/watchlist${type === 'all' ? '' : `?type=${type}`}" />
        <button class="btn btn-sm btn-ghost" type="submit">Remove</button>
      </form>
    </div>`
  })

  const tab = (label, value) =>
    `<a class="watch-tab${type === value ? ' is-active' : ''}" href="/watchlist${
      value === 'all' ? '' : `?type=${value}`
    }">${label}</a>`

  return `<div class="page-head">
      <div>
        <h1>Watchlist</h1>
        <p class="muted">Titles saved for later, newest first.</p>
      </div>
    </div>
    ${alert({ notice, error })}
    <div class="watch-tabs">${tab('All', 'all')}${tab('Media', 'media')}${tab('Books', 'books')}</div>
    ${
      cards.length
        ? `<div class="watch-list">${cards.join('')}</div>`
        : `<p class="empty">${
            type === 'books'
              ? 'No books saved yet. Open a book and press <strong>Save to watchlist</strong>.'
              : type === 'media'
                ? 'No films or series saved yet.'
                : 'Nothing saved yet. Open a title and press <strong>Save to watchlist</strong>.'
          }</p>`
    }`
}

/** The month a ?month=YYYY-MM parameter points at; anything odd falls back to today. */
function monthBounds(value, now = new Date()) {
  const match = /^(\d{4})-(\d{1,2})$/.exec(String(value ?? ''))
  let year = now.getUTCFullYear()
  let month = now.getUTCMonth()

  if (match) {
    year = Number(match[1])
    month = Number(match[2]) - 1
  }

  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 0 || month > 11) {
    year = now.getUTCFullYear()
    month = now.getUTCMonth()
  }

  const start = new Date(Date.UTC(year, month, 1))
  const end = new Date(Date.UTC(year, month + 1, 0))

  return { year, month, start, end, key: `${year}-${String(month + 1).padStart(2, '0')}` }
}

function shiftMonth(key, delta) {
  const [year, month] = key.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1 + delta, 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

function monthName(key, { short = false } = {}) {
  const [year, month] = key.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleString('en-GB', {
    month: short ? 'short' : 'long',
    year: short ? undefined : 'numeric',
    timeZone: 'UTC',
  })
}

function activityBody({ user, canManage, retry, queue, maxAttempts, notice, error }) {
  const waiting = retry.filter((request) => (request.attempts ?? 0) < maxAttempts)
  const exhausted = retry.filter((request) => (request.attempts ?? 0) >= maxAttempts)

  const requestRow = (request) => `<tr>
      <td data-label="Title">${escapeHtml(request.media?.title ?? `Request #${request.id}`)}<span class="muted small"> · #${request.id}</span></td>
      <td data-label="Requested by">${escapeHtml(request.requester?.username ?? '—')}</td>
      <td data-label="Attempts">${request.attempts ?? 0}</td>
      <td data-label="Next attempt">${
        request.nextRetryAt
          ? escapeHtml(String(request.nextRetryAt).replace('T', ' ').slice(0, 16))
          : '<span class="muted">not scheduled</span>'
      }</td>
      <td class="muted small" data-label="Last error">${escapeHtml(String(request.note ?? '').slice(0, 180) || '—')}</td>
    </tr>`

  const requestTable = (rows, empty) =>
    rows.length
      ? `<table class="table">
          <thead><tr><th>Title</th><th>Requested by</th><th>Attempts</th><th>Next attempt</th><th>Last error</th></tr></thead>
          <tbody>${rows.map(requestRow).join('')}</tbody>
        </table>`
      : `<p class="muted small">${empty}</p>`

  const queueTable = (service) => `<section class="panel">
      <h2 style="margin: 0">${escapeHtml(service.label)} queue</h2>
      ${
        service.error
          ? `<p class="muted small">${escapeHtml(service.error)}</p>`
          : service.items.length
            ? `<table class="table">
                <thead><tr><th>Title</th><th>Status</th><th>Progress</th><th>Finishes</th></tr></thead>
                <tbody>${service.items
                  .map(
                    (item) => `<tr>
                      <td data-label="Title">${escapeHtml(item.title)}</td>
                      <td data-label="Status">${escapeHtml(String(item.status))}</td>
                      <td data-label="Progress">${item.progress === null ? '—' : `${item.progress}%`}</td>
                      <td data-label="Finishes">${item.eta ? escapeHtml(String(item.eta).replace('T', ' ').slice(0, 16)) : '—'}</td>
                    </tr>`
                  )
                  .join('')}</tbody>
              </table>`
            : '<p class="muted small">Nothing queued.</p>'
      }
    </section>`

  return `<div class="page-head">
      <div>
        <h1>Activity</h1>
        <p class="muted">Sent to your download client and what happened next.</p>
      </div>
    </div>
    ${alert({ notice, error })}

    <section class="panel">
      <h2 style="margin: 0">Waiting for another attempt</h2>
      <p class="muted small">Retried automatically after the backoff, up to ${maxAttempts} attempt(s).</p>
      ${requestTable(waiting, 'Nothing is waiting to be retried.')}
    </section>

    <section class="panel">
      <h2 style="margin: 0">Gave up</h2>
      <p class="muted small">Out of attempts. Retry one by hand from the Requests page once the service is healthy.</p>
      ${requestTable(exhausted, 'No request has run out of attempts.')}
    </section>

    ${canManage ? queue.map(queueTable).join('') : ''}`
}

function calendarChip(item) {
  const isBook = item.mediaType === MediaType.BOOK || item.mediaType === MediaType.AUDIOBOOK
  const kind =
    item.mediaType === MediaType.TV
      ? 'Series'
      : item.mediaType === MediaType.AUDIOBOOK
        ? 'Audiobook'
        : isBook
          ? 'Book'
          : 'Film'
  const href = item.localId ? `/media/${item.localId}` : `/title/${item.mediaType}/${item.tmdbId}`
  // Books are not on TMDB, so a hover card would look up the wrong title.
  const preview = isBook
    ? ''
    : previewAttrs({
        mediaType: item.mediaType,
        tmdbId: item.tmdbId,
        title: item.title,
        meta: `${kind}${item.inLibrary ? ' · Available' : ' · Requested'}`,
        posterPath: item.posterPath ?? null,
      })
  const state = item.inLibrary ? ' · Available' : item.requested ? ' · Requested' : isBook ? ' · Not in library' : ' · Requested'

  return `<a class="cal-item cal-item-${isBook ? 'book' : item.mediaType === MediaType.TV ? 'tv' : 'movie'}${
    item.inLibrary ? ' is-library' : ''
  }" href="${href}"${preview} title="${escapeHtml(`${item.title} · ${kind}`)}">${escapeHtml(item.title)}</a>`
}

/**
 * What belongs on a household calendar: titles already in the library, and
 * titles somebody asked for. TMDB's whole release slate is noise next to that.
 */
function calendarScope() {
  const scope = new Map()

  for (const media of store.listMedia({})) {
    if (!media.tmdbId) continue
    const requested = store
      .listRequestsForMedia(media.id)
      .some((request) => request.status === 1 || request.status === 2 || request.status === 5)
    const available = media.status === MediaStatus.AVAILABLE
    // Books carry their own release date, so a book that is not out yet still
    // belongs on the month it arrives, whether or not anyone asked for it.
    const isBook = media.mediaType === MediaType.BOOK || media.mediaType === MediaType.AUDIOBOOK
    if (!available && !requested && !isBook) continue
    scope.set(`${media.mediaType}:${media.tmdbId}`, { localId: media.id, inLibrary: available, requested })
  }

  return scope
}

/** TMDB's month listing, narrowed to that scope, plus local titles it missed. */
function calendarEntries(items, scope, month) {
  const seen = new Set()
  const entries = []

  for (const item of items) {
    const key = `${item.mediaType}:${item.tmdbId}`
    const entry = scope.get(key)
    if (!entry || seen.has(key)) continue
    seen.add(key)
    entries.push({ ...item, ...entry })
  }

  for (const [key, entry] of scope) {
    if (seen.has(key)) continue
    const media = store.getMedia(entry.localId)
    const day = media?.releaseDate ? String(media.releaseDate).slice(0, 10) : null
    if (!day || !day.startsWith(month.key)) continue
    entries.push({
      tmdbId: media.tmdbId,
      mediaType: media.mediaType,
      title: media.title,
      releaseDate: day,
      posterPath: media.posterPath ?? null,
      ...entry,
    })
  }

  return entries.sort((left, right) => String(left.releaseDate).localeCompare(String(right.releaseDate)))
}

/** "Fri 6 Mar", for the phone agenda's day headings. */
function agendaDayLabel(iso) {
  const date = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
}

/** A month grid: one box per day, with what releases that day inside it. */
function calendarBody({ items, month, notice, error }) {
  const byDay = new Map()
  for (const item of items) {
    const day = item.releaseDate ? String(item.releaseDate).slice(0, 10) : null
    if (!day || !day.startsWith(month.key)) continue
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push(item)
  }

  const today = new Date().toISOString().slice(0, 10)
  const lead = (month.start.getUTCDay() + 6) % 7
  const total = month.end.getUTCDate()
  const cells = []

  for (let blank = 0; blank < lead; blank += 1) {
    cells.push('<div class="cal-cell is-blank" aria-hidden="true"></div>')
  }

  for (let day = 1; day <= total; day += 1) {
    const iso = `${month.key}-${String(day).padStart(2, '0')}`
    const entries = byDay.get(iso) ?? []
    const shown = entries.slice(0, 3)

    cells.push(`<div class="cal-cell${iso === today ? ' is-today' : ''}${entries.length ? ' has-releases' : ''}">
        <span class="cal-day">${day}</span>
        <div class="cal-items">${shown.map((item) => calendarChip(item)).join('')}${
          entries.length > shown.length ? `<span class="cal-more">+${entries.length - shown.length} more</span>` : ''
        }</div>
      </div>`)
  }

  while (cells.length % 7 !== 0) {
    cells.push('<div class="cal-cell is-blank" aria-hidden="true"></div>')
  }

  const count = [...byDay.values()].reduce((total, entries) => total + entries.length, 0)
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

  // The same month as a list, for phones. A seven-column grid gives each title
  // about 45px; this keeps every entry full width and every tap thumb-sized.
  const agendaDays = [...byDay.entries()].sort(([left], [right]) => left.localeCompare(right))
  const agenda = agendaDays.length
    ? `<ol class="cal-agenda">${agendaDays
        .map(
          ([iso, entries]) => `<li>
              <h3 class="cal-agenda-day${iso === today ? ' is-today' : ''}"><time datetime="${iso}">${escapeHtml(
                agendaDayLabel(iso)
              )}</time></h3>
              <div class="cal-items">${entries.map((item) => calendarChip(item)).join('')}</div>
            </li>`
        )
        .join('')}</ol>`
    : '<ol class="cal-agenda"><li class="cal-agenda-empty muted">Nothing releases this month, and nothing in your library, requests or book shelf is due.</li></ol>'

  return `<div class="page-head">
      <div>
        <h1>Calendar</h1>
        <p class="muted">${count} release(s) in ${escapeHtml(monthName(month.key))} — your library, your requests, and every book on the shelf.</p>
      </div>
      <div class="cal-nav">
        <a class="btn btn-sm btn-ghost" href="/calendar?month=${shiftMonth(month.key, -1)}">${btnIcon('arrowLeft')}${escapeHtml(
          monthName(shiftMonth(month.key, -1), { short: true })
        )}</a>
        <a class="btn btn-sm" href="/calendar">Today</a>
        <a class="btn btn-sm btn-ghost" href="/calendar?month=${shiftMonth(month.key, 1)}">${escapeHtml(
          monthName(shiftMonth(month.key, 1), { short: true })
        )}${btnIcon('arrowRight')}</a>
      </div>
    </div>
    ${alert({ notice, error })}
    <div class="cal-grid">
      ${weekdays.map((name) => `<div class="cal-weekday">${name}</div>`).join('')}
      ${cells.join('')}
    </div>
    ${agenda}`
}

/** Local state of one collection part, for the collection page's tick boxes. */
function collectionPartState(tmdbId) {
  const local = store.getMediaByTmdb(tmdbId, MediaType.MOVIE)
  if (!local) return { state: 'unknown', label: 'Not requested', blocked: false }
  if (local.status === MediaStatus.AVAILABLE) return { state: 'available', label: 'Available', blocked: true }

  const active = store
    .listRequestsForMedia(local.id)
    .filter((request) => request.status === 1 || request.status === 2)

  if (active.length) return { state: 'pending', label: 'Requested', blocked: true }
  return { state: 'unknown', label: '', blocked: false }
}

function collectionPageBody({ collection, parts, notice, error }) {
  const inLibrary = parts.filter((part) => part.state === 'available').length

  const rows = parts
    .map(
      (part) => `<label class="collection-page-row${part.blocked ? ' is-blocked' : ''}">
        <input type="checkbox" name="tmdbId" value="${escapeHtml(part.tmdbId)}" ${part.blocked ? 'disabled' : 'checked'} />
        ${poster(part, 'poster-sm')}
        <span class="collection-page-text">
          <strong>${escapeHtml(part.title)}</strong>
          <span class="muted small">${part.releaseDate ? escapeHtml(part.releaseDate.slice(0, 4)) : 'No date'}${
            part.voteAverage ? ` · ${escapeHtml(String(part.voteAverage))}/10` : ''
          }</span>
          ${part.label ? `<span class="badge badge-${part.state}">${escapeHtml(part.label)}</span>` : ''}
        </span>
      </label>`
    )
    .join('')

  return `<a class="back" href="/">← Back to discover</a>
    ${alert({ notice, error })}
    <div class="page-head">
      <div>
        <h1>${escapeHtml(collection.name)}</h1>
        <p class="muted">${parts.length} film(s) · ${inLibrary} in your library</p>
      </div>
    </div>
    <form method="post" action="/collection/${escapeHtml(collection.id)}/request" class="stack panel">
      <input type="hidden" name="returnTo" value="/collection/${escapeHtml(collection.id)}" />
      <div class="collection-page-list">${rows}</div>
      <button class="btn" type="submit">Request selected films</button>
      <p class="muted small">Films already in the library or already requested stay unticked.</p>
    </form>`
}

/** A Request button on a follow notification, when the title is not in hand yet. */
function notificationAction(item, user) {
  if (item.kind !== 'follow' || !item.href) return ''

  const direct = String(item.href).match(/^\/media\/(\d+)/)
  const remote = String(item.href).match(/^\/title\/(movie|tv)\/(\d+)/)
  let media = null
  let action = ''
  let hidden = ''

  if (direct) {
    media = store.getMedia(Number(direct[1]))
    if (media) action = `/media/${media.id}/request`
  } else if (remote) {
    media = store.getMediaByTmdb(Number(remote[2]), remote[1])
    if (media) {
      action = `/media/${media.id}/request`
    } else {
      action = '/media/import'
      hidden = `<input type="hidden" name="mediaType" value="${escapeHtml(remote[1])}" /><input type="hidden" name="tmdbId" value="${escapeHtml(remote[2])}" />`
    }
  }

  if (!action) return ''
  if (media?.status === MediaStatus.AVAILABLE) {
    return '<span class="badge badge-available">Available</span>'
  }
  const active =
    media &&
    (media.activeRequests > 0 ||
      media.status === MediaStatus.PENDING ||
      media.status === MediaStatus.PROCESSING ||
      media.status === MediaStatus.PARTIALLY_AVAILABLE)
  if (active) return '<span class="badge badge-pending">Requested</span>'

  return `<form method="post" action="${escapeHtml(action)}" class="notification-request">
      ${hidden}
      <input type="hidden" name="returnTo" value="/notifications" />
      <button class="btn btn-sm" type="submit">Request</button>
    </form>`
}

function notificationsBody({ items, notice, error, user = null }) {
  const list = items.length
    ? `<div class="notification-list">${items
        .map(
          (item) => `<article class="notification${item.readAt ? '' : ' is-unread'}">
            <div class="notification-head">
              <strong>${escapeHtml(item.title)}</strong>
              <span class="muted small">${escapeHtml(item.createdAt.slice(0, 16).replace('T', ' '))}</span>
            </div>
            ${item.body ? `<p class="muted small">${escapeHtml(item.body)}</p>` : ''}
            <div class="notification-actions">
              ${item.href ? `<a class="small" href="${escapeHtml(item.href)}">Open the title →</a>` : ''}
              ${notificationAction(item, user)}
            </div>
          </article>`
        )
        .join('')}</div>`
    : '<p class="empty">Nothing yet. Approvals, declines, titles arriving and follow updates will show up here.</p>'

  return `<div class="page-head">
      <div>
        <h1>Notifications</h1>
        <p class="muted">Updates about your own requests and people you follow.</p>
      </div>
      ${
        items.some((item) => !item.readAt)
          ? '<form method="post" action="/notifications/read"><button class="btn btn-sm btn-ghost" type="submit">Mark all read</button></form>'
          : ''
      }
    </div>
    ${alert({ notice, error })}
    ${list}`
}

function requestsBody({ user, result, filter, notice, error }) {
  const filters = [
    ['all', 'All'],
    ['pending', 'Pending'],
    ['approved', 'Approved'],
    ['failed', 'Failed'],
    ['completed', 'Completed'],
    ['declined', 'Declined'],
  ]

  const tabs = filters
    .map(
      ([key, label]) =>
        `<a class="tab ${filter === key ? 'is-active' : ''}" href="/requests${key === 'all' ? '' : `?filter=${key}`}">${label}</a>`
    )
    .join('')

  const { canManageRequests } = userPermissions(user)
  const returnTo = `/requests${filter === 'all' ? '' : `?filter=${filter}`}`

  const bulkBar = canManageRequests
    ? `<form id="bulk" method="post" action="/requests/bulk" class="bulk-bar">
        <span class="muted small">With selected:</span>
        <button class="btn btn-sm" type="submit" name="action" value="approve">Approve</button>
        <button class="btn btn-sm btn-ghost" type="submit" name="action" value="retry">Retry failed</button>
        <button class="btn btn-sm btn-ghost" type="submit" name="action" value="decline">Decline</button>
        <button class="btn btn-sm btn-danger" type="submit" name="action" value="delete">Delete</button>
        <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}" />
      </form>`
    : ''

  const list = result.results.length
    ? `<div class="request-list">${result.results
        .map((request) => requestCard(request, { canManage: canManageRequests, bulk: canManageRequests }))
        .join('')}</div>`
    : '<p class="empty">No requests here yet.</p>'

  return `<div class="page-head">
      <div>
        <h1>Requests</h1>
        <p class="muted">${canManageRequests ? 'Every request across the library.' : 'Requests you have made.'}</p>
      </div>
    </div>
    ${alert({ notice, error })}
    <div class="tabs">${tabs}</div>
    ${bulkBar}
    ${list}
    ${pagination({ page: result.page, totalPages: result.totalPages, basePath: '/requests', params: { filter: filter === 'all' ? '' : filter } })}`
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

function accountBody({ user, quota, follows = [], notice, error }) {
  const followRows = follows
    .map(
      (follow) => `<form method="post" action="/follows/${follow.id}/settings" class="follow-manage-row">
        <div class="follow-manage-who">
          ${
            follow.imagePath
              ? `<img class="person-avatar" src="${escapeHtml(artwork(follow.imagePath, 'w185'))}" alt="" loading="lazy" />`
              : `<span class="person-avatar">${escapeHtml(initials(follow.name))}</span>`
          }
          <span class="person-card-text"><strong>${escapeHtml(follow.name)}</strong><span class="muted small">${follow.kind === 'author' ? 'Author' : 'Actor'}${
            follow.lastCheckedAt ? ` · Last checked ${escapeHtml(follow.lastCheckedAt.slice(0, 16).replace('T', ' '))}` : ''
          }</span></span>
        </div>
        <label>Notify me
          <select name="mode">
            <option value="upcoming"${follow.mode === 'upcoming' ? ' selected' : ''}>Upcoming and new only</option>
            <option value="all"${follow.mode === 'all' ? ' selected' : ''}>All new finds</option>
          </select>
        </label>
        <label class="checkbox"><input type="checkbox" name="autoRequest" value="1"${follow.autoRequest ? ' checked' : ''} /> <span>Request new titles automatically</span></label>
        <div class="request-actions">
          <button class="btn btn-sm" type="submit">Save follow</button>
          <button class="btn btn-sm btn-danger" type="submit" formaction="/follows/${follow.id}/delete" formnovalidate>Unfollow</button>
        </div>
      </form>`
    )
    .join('')

  return `<h1>Account</h1>
    ${alert({ notice, error })}
    <section class="panel">
      <p><strong>${escapeHtml(user.username)}</strong> <span class="muted">${escapeHtml(user.email)}</span></p>
      <p class="muted small">Monthly quotas: movies ${quota.movie.used}/${quota.movie.limit || '∞'} · series ${quota.tv.used}/${quota.tv.limit || '∞'}</p>
    </section>

    <section class="panel following-panel" id="following">
      <h2 style="margin: 0">Following</h2>
      <p class="muted small">Authors and actors you follow. The Followed Authors & Actors job checks them for new books, films and series. Automatic requests still need the right request permission and follow admin approval unless your account can auto-approve.</p>
      ${followRows || '<p class="empty">You do not follow anyone yet. Use Follow on an author or actor page or a search result.</p>'}
    </section>

    <form method="post" action="/account/kindle-email" class="stack panel">
      <h2 style="margin: 0">Kindle email</h2>
      <p class="muted small">Add the email address for your Kindle. Each account can save one address. Books you send go only to this address. The admin can see it and pick it when sending.</p>
      <label>Kindle email
        <input type="email" name="kindleEmail" value="${escapeHtml(user.kindleEmail ?? '')}" placeholder="you@kindle.com" inputmode="email" autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </label>
      <div class="request-actions">
        <button class="btn btn-sm" type="submit">Save Kindle email</button>
        ${
          user.kindleEmail
            ? '<button class="btn btn-sm btn-danger" type="submit" name="clear" value="1" formnovalidate>Remove email</button>'
            : ''
        }
      </div>
    </form>

    <form method="post" action="/account/password" class="stack panel">
      <h2 style="margin: 0">Change password</h2>
      <label>Current password <input type="password" name="currentPassword" required autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
      <label>New password <input type="password" name="newPassword" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
      <button class="btn btn-sm" type="submit">Update password</button>
      <p class="muted small">Changing your password signs out your other sessions.</p>
    </form>

    <form method="post" action="/account/notifications" class="stack panel">
      <h2 style="margin: 0">Notifications</h2>
      <p class="muted small">The bell in the header always shows your own updates. Email and push are optional.</p>
      <label class="checkbox">
        <input type="checkbox" name="notifyEmail" ${user.notifyEmail ? 'checked' : ''} />
        <span>Also email me (needs SMTP configured by an administrator)</span>
      </label>
      <fieldset class="plain">
        <legend class="muted small">Tell me when</legend>
        <label class="checkbox"><input type="checkbox" name="events" value="1" ${(user.notifyEvents ?? 0) & 1 ? 'checked' : ''} /> <span>My request is approved</span></label>
        <label class="checkbox"><input type="checkbox" name="events" value="2" ${(user.notifyEvents ?? 0) & 2 ? 'checked' : ''} /> <span>My request is declined</span></label>
        <label class="checkbox"><input type="checkbox" name="events" value="4" ${(user.notifyEvents ?? 0) & 4 ? 'checked' : ''} /> <span>A title I asked for becomes available</span></label>
        <label class="checkbox"><input type="checkbox" name="events" value="8" ${(user.notifyEvents ?? 0) & 8 ? 'checked' : ''} /> <span>A request of mine fails to send</span></label>
        <label class="checkbox"><input type="checkbox" name="events" value="16" ${(user.notifyEvents ?? 0) & 16 ? 'checked' : ''} /> <span>New books or titles from authors and actors I follow</span></label>
      </fieldset>
      <label>Follow emails
        <select name="followMode">
          <option value="instant"${(user.notifyFollowMode ?? 'instant') !== 'daily' ? ' selected' : ''}>One email for each new item</option>
          <option value="daily"${(user.notifyFollowMode ?? 'instant') === 'daily' ? ' selected' : ''}>One daily summary</option>
        </select>
      </label>
      <p class="muted small">Follow emails use the SMTP settings and need “New books or titles from authors and actors I follow” ticked above.</p>
      <button class="btn btn-sm" type="submit">Save notification preferences</button>
    </form>

    ${pushCard(user, store.listPushSubscriptions(user.id))}

    <section class="panel">
      <h2 style="margin: 0">Appearance</h2>
      <p class="muted small">Saved to your account, so a phone and a desktop signed in as you match. Change it on one and refresh the other.</p>
      ${themeSelect({ label: 'Theme' })}
    </section>

`
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerPageRoutes(router) {
  router.get('/setup', ({ req, res, url }) => {
    if (store.countUsers() > 0) return redirect(res, currentUser(req) ? '/' : '/login')

    sendHtml(
      res,
      200,
      setupPage({
        appName: appName(),
        error: url.searchParams.get('err'),
        values: {},
        plex: plexLoginEnabled(),
      })
    )
  })

  router.post('/setup', async ({ req, res }) => {
    if (store.countUsers() > 0) return redirect(res, '/login')

    const body = await readBody(req)

    try {
      const user = createFirstAdmin({ email: body.email, username: body.username, password: body.password })
      const token = createSession(user.id)
      redirect(res, withMessage('/', 'notice', `Welcome, ${user.username}`), {
        'set-cookie': sessionCookie(token, req),
      })
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      sendHtml(
        res,
        error.status,
        setupPage({
          appName: appName(),
          error: error.message,
          values: { email: body.email ?? '', username: body.username ?? '' },
          plex: plexLoginEnabled(),
        })
      )
    }
  })

  router.get('/login', ({ req, res, url }) => {
    if (store.countUsers() === 0) return redirect(res, '/setup')
    if (currentUser(req)) return redirect(res, '/')

    sendHtml(
      res,
      200,
      loginPage({
        error: url.searchParams.get('err'),
        notice: url.searchParams.get('notice'),
        plex: plexLoginEnabled(),
      })
    )
  })

  router.post('/login', async ({ req, res }) => {
    const body = await readBody(req)
    const identifier = body.username ?? body.email ?? ''
    const user = store.findUserByLogin(identifier)

    if (!user || !(await verifyPassword(String(body.password ?? ''), user.passwordHash))) {
      const limit = recordFailedLogin(req, identifier)

      // What the log needs to answer "who was locked out, and why".
      store.recordAudit(null, limit.allowed ? 'auth.login_failed' : 'auth.login_locked', String(identifier).slice(0, 120))

      return redirect(
        res,
        `/login?err=${encodeURIComponent(
          limit.allowed ? 'Incorrect username or password' : `Too many attempts. Try again in ${limit.retryAfterSeconds}s.`
        )}`
      )
    }

    clearLoginAttempts(req, identifier)
    const token = createSession(user.id)
    // Every successful sign-in opens Discover.
    redirect(res, '/', { 'set-cookie': sessionCookie(token, req) })
  })

  // Plex sign-in: plex.tv holds the pin, then returns the browser here. One
  // profile signs straight in; several ask which one this account belongs to.
  router.get('/auth/plex', async ({ req, res }) => {
    if (!plexLoginEnabled()) {
      return redirect(res, `/login?err=${encodeURIComponent('Signing in with Plex is turned off')}`)
    }

    try {
      const pin = await createPlexPin()
      const forwardUrl = `${requestOrigin(req)}/auth/plex/callback`

      redirect(res, plexAuthUrl({ ...pin, forwardUrl }), {
        'set-cookie': shortLivedCookie(PLEX_PIN_COOKIE, `${pin.id}:${pin.code}`, req),
      })
    } catch (error) {
      redirect(res, `/login?err=${encodeURIComponent(error.message)}`)
    }
  })

  router.get('/auth/plex/callback', async ({ req, res, url }) => {
    const stored = String(parseCookies(req.headers.cookie)[PLEX_PIN_COOKIE] ?? '')
    const [pinId, pinCode] = stored.split(':')

    if (!pinId || !pinCode) {
      return redirect(res, `/login?err=${encodeURIComponent('That Plex sign-in expired. Start again.')}`)
    }

    try {
      let token = url.searchParams.get('authToken') ?? null
      // Plex normally has the token already when it forwards the browser back;
      // the poll covers an account that was slower to confirm.
      for (let attempt = 0; attempt < 4 && !token; attempt += 1) {
        token = await plexPinToken(pinId, pinCode)
        if (!token) await new Promise((resolve) => setTimeout(resolve, 600))
      }

      if (!token) {
        return redirect(
          res,
          `/login?err=${encodeURIComponent('Plex did not confirm the sign-in. Try again.')}`
        )
      }

      const profiles = await plexProfiles(token)

      // A lone profile with a home PIN still gets the picker, because that PIN
      // is the only thing standing between two people in a household.
      if (profiles.length > 1 || profiles.some((entry) => entry.protected)) {
        return sendHtml(res, 200, plexProfilePage({ profiles }), {
          'set-cookie': shortLivedCookie(PLEX_TOKEN_COOKIE, token, req),
        })
      }

      const profile = profiles[0] ?? null
      const profileToken = profile ? await plexSwitchProfile(token, profile.uuid).catch(() => token) : token

      await finishPlexSignIn({ req, res, token: profileToken, profile })
    } catch (error) {
      redirect(res, `/login?err=${encodeURIComponent(error.message)}`)
    }
  })

  router.post('/auth/plex/profile', async ({ req, res }) => {
    const token = String(parseCookies(req.headers.cookie)[PLEX_TOKEN_COOKIE] ?? '')
    const body = await readBody(req)
    const uuid = String(body.uuid ?? '')

    if (!token) {
      return redirect(res, `/login?err=${encodeURIComponent('That Plex sign-in expired. Start again.')}`)
    }
    if (!uuid) {
      return redirect(res, `/login?err=${encodeURIComponent('Pick a Plex profile')}`)
    }

    let profile = { uuid, title: 'Plex user', protected: false }
    try {
      const profiles = await plexProfiles(token)
      profile = profiles.find((entry) => entry.uuid === uuid) ?? profile

      const pin = String(body[`pin-${uuid}`] ?? '').trim()
      if (profile.protected && !/^\d{4}$/.test(pin)) {
        return sendHtml(
          res,
          200,
          plexProfilePage({ profiles, error: `Enter the 4-digit PIN for ${profile.title}` })
        )
      }

      const profileToken = await plexSwitchProfile(token, uuid, profile.protected ? pin : '')

      await finishPlexSignIn({ req, res, token: profileToken, profile })
    } catch (error) {
      // A wrong PIN deserves the picker again, not the sign-in page.
      if (profile.protected && (error.status === 401 || error.status === 403)) {
        try {
          const profiles = await plexProfiles(token)
          return sendHtml(
            res,
            200,
            plexProfilePage({ profiles, error: `That PIN is not right for ${profile.title}` })
          )
        } catch {
          // a Plex outage falls through to the sign-in page below
        }
      }
      redirect(res, `/login?err=${encodeURIComponent(error.message)}`)
    }
  })

  router.post('/logout', ({ req, res }) => {
    endSession(req)
    redirect(res, '/login', { 'set-cookie': clearedSessionCookie() })
  })

  router.get('/', async ({ req, res, url }) => {
    const user = pageUser(req, res, '/')
    if (!user) return

    const requestedType = parseType(url.searchParams.get('type'))
    const query = url.searchParams.get('q') ?? ''
    const page = pageNumber(url.searchParams.get('page'))
    const filters = filtersFromParams(url.searchParams)
    const plex = await plexEntries()
    const configured = tmdbConfigured()
    // A filtered view needs one media type: the tab in the URL, or the one the
    // filters imply (networks are television, studios are films).
    const mediaType =
      requestedType === MediaType.MOVIE || requestedType === MediaType.TV
        ? requestedType
        : filters.networks.length > 0 && filters.studios.length === 0
          ? MediaType.TV
          : MediaType.MOVIE

    let source = 'local'
    let currentPage = page
    let totalPages = 1
    let items = []
    let collections = null
    let filtered = false
    let error = url.searchParams.get('err')
    // The availability switch lists every downloaded title of the section,
    // taken from the library itself instead of one page of TMDB results.
    const availableOnly = Boolean(filters.available) && !query

    if (availableOnly) {
      filtered = true
      const matches = store
        .listMedia({ type: mediaType })
        .filter((item) => item.status === MediaStatus.AVAILABLE)
        .filter((item) => {
          const year = Number(String(item.releaseDate ?? '').slice(0, 4)) || null
          if (filters.from && (!year || year < filters.from)) return false
          if (filters.to && (!year || year > filters.to)) return false
          return true
        })
        .sort((left, right) => String(right.releaseDate ?? '').localeCompare(String(left.releaseDate ?? '')))
      totalPages = Math.max(1, Math.ceil(matches.length / PER_PAGE))
      currentPage = Math.min(page, totalPages)
      items = matches
        .slice((currentPage - 1) * PER_PAGE, currentPage * PER_PAGE)
        .map((item) => ({ item, local: item }))
    }

    if (!availableOnly && configured && !query && hasFilters(filters)) {
      try {
        const collectionMode = filters.collections && mediaType === MediaType.MOVIE
        const result = await discoverPage(mediaType, discoverQuery(mediaType, filters, filters.sort), {
          page: collectionMode ? 1 : page,
          sort: filters.sort,
        })
        source = 'tmdb'
        filtered = true
        currentPage = Math.min(result.page, result.totalPages)
        totalPages = result.totalPages
        const visible = filterDiscoverItems(result.items)
        // The switch shows the collections themselves, filled from the first
        // pages of results, not one card per film.
        collections = collectionMode
          ? (
              await scanCollections({
                mediaType,
                filters,
                first: visible,
                totalPages: result.totalPages,
              })
            ).collections
          : null
        items = collections
          ? []
          : visible.map((item) => ({ item, local: store.getMediaByTmdb(item.tmdbId, item.mediaType) }))
      } catch (tmdbError) {
        error = `TMDB unavailable: ${tmdbError.message}`
      }
    }

    // One search box finds films, series, books and audiobooks. An ISBN or
    // ASIN search shows only the book it names, like the Books page.
    const unifiedSearch = Boolean(query) && requestedType === 'all'
    const identifier = unifiedSearch ? parseBookIdentifier(query) : null
    let identifierIds = null
    if (unifiedSearch && bookCatalogConfigured()) {
      const imported = await importBookCatalog({ query }).catch(() => null)
      if (identifier) identifierIds = new Set(imported?.ids ?? [])
    }
    const bookMatches = unifiedSearch
      ? groupBookEditions(
          filterBooks(
            mergeBookShelf([
              ...getCatalog({ type: MediaType.BOOK, userId: user.id }),
              ...getCatalog({ type: MediaType.AUDIOBOOK, userId: user.id }),
            ]),
            {
              q: query,
              type: 'all',
              available: false,
              author: '',
              genre: '',
              from: null,
              to: null,
              sort: 'release',
            },
            identifierIds
          )
        )
      : []
    const bookItems = unifiedSearch ? bookMatches.slice(0, 8).map((item) => ({ item, local: item })) : []
    const authors = unifiedSearch ? matchingAuthors(query, bookMatches) : []
    let people = []
    if (unifiedSearch && configured) {
      people = await searchPeople(query).catch(() => [])
    }

    if (!filtered) {
      const identifierOnly = Boolean(identifier && identifierIds && identifierIds.size)
      if (identifierOnly) {
        items = bookItems
        source = 'local'
        totalPages = 1
        currentPage = 1
      } else {
        const local = getCatalog({ type: requestedType, query, userId: user.id })
        // Discover is films and series. A book has its own page and a book field
        // must never reach the film grid, even when the local catalog is the
        // source because TMDB is not configured. A search is the exception:
        // it mixes book and film results in the one grid.
        const filmLocal = local.filter(
          (item) => item.mediaType === MediaType.MOVIE || item.mediaType === MediaType.TV
        )
        items = (unifiedSearch
          ? filmLocal
          : requestedType === 'all'
            ? filmLocal
            : local
        ).map((item) => ({ item, local: item }))
        if (unifiedSearch) items = [...bookItems, ...items]

        // Books have no TMDB feed: their list is the Readarr shelf, already in
        // the local catalog above.
        if (configured && requestedType !== MediaType.BOOK && requestedType !== MediaType.AUDIOBOOK) {
          try {
            const found = query
              ? await searchPage(query, requestedType, page)
              : await trendingPage(requestedType, page)
            source = 'tmdb'
            totalPages = found.totalPages
            currentPage = Math.min(found.page, found.totalPages)
            const visible = query ? found.items : filterDiscoverItems(found.items)
            const filmItems = visible.map((item) => ({
              item,
              local: store.getMediaByTmdb(item.tmdbId, item.mediaType),
            }))
            items = unifiedSearch && page === 1 ? [...bookItems, ...filmItems] : filmItems
            // Seeded rows have no artwork; the first browse fills it in from TMDB so
            // posters keep working on later visits without another lookup.
            for (const { item, local } of filmItems) {
              if (local && !local.posterPath && item.posterPath) {
                store.setMediaArtwork(local.id, item.posterPath, item.backdropPath ?? null)
              }
            }
          } catch (tmdbError) {
            source = 'local'
            error = `TMDB unavailable, showing the local catalog: ${tmdbError.message}`
            const fallback = getCatalog({ type: requestedType, query, userId: user.id })
            const filmFallback = fallback.filter(
              (item) => item.mediaType === MediaType.MOVIE || item.mediaType === MediaType.TV
            )
            items = (unifiedSearch ? filmFallback : fallback).map((item) => ({ item, local: item }))
            if (unifiedSearch) items = [...bookItems, ...items]
          }
        }

        if (source === 'local') {
          totalPages = Math.max(1, Math.ceil(items.length / PER_PAGE))
          currentPage = Math.min(page, totalPages)
          items = items.slice((currentPage - 1) * PER_PAGE, currentPage * PER_PAGE)
        }
      }
    }

    // Titles from people this account follows get their own shelf on the home
    // page. Titles already in the main grid stay out of it.
    let followedItems = []
    if (!filtered && !query && currentPage === 1 && configured) {
      const mainKeys = new Set(items.map(({ item }) => `${item.mediaType}:${item.tmdbId}`))
      followedItems = (await followedPersonTitles(user.id, 16))
        .filter((item) => !mainKeys.has(`${item.mediaType}:${item.tmdbId}`))
        .slice(0, 12)
        .map((item) => ({
          item,
          local: store.getMediaByTmdb(item.tmdbId, item.mediaType),
        }))
    }

    // Card badges come from the per-title cache under a short budget: a slow
    // service costs the grid a badge rather than the page.
    const badges = await cardLinks([...items, ...followedItems].map(({ item }) => item))

    // Hero trailers load only for the few titles the carousel can show, and
    // stay cached so each Discover visit does not ask TMDB again.
    const heroCandidates =
      !filtered && !query && currentPage === 1 && source === 'tmdb'
        ? heroPicks(items).map(({ item }) => item)
        : []
    const trailers = new Map()
    if (heroCandidates.length) {
      const found = await Promise.all(
        heroCandidates.map((item) => trailerFor(item.mediaType, item.tmdbId))
      )
      heroCandidates.forEach((item, index) => {
        if (found[index]?.key) trailers.set(cardKey(item.mediaType, item.tmdbId), found[index])
      })
    }

    render(res, 200, {
      title: 'Discover',
      user,
      active: 'discover',
      body: discoverBody({
        user,
        type: filtered ? mediaType : requestedType,
        query,
        source,
        items,
        page: currentPage,
        totalPages,
        error,
        plex,
        filtered,
        filters,
        collections,
        badges,
        trailers,
        authors,
        people,
        followedItems,
      }),
    })
  })

  // The book shelf: Readarr's library plus the Google Books catalogue. It has
  // its own page because Discover is a TMDB feed and books are not on TMDB.
  router.get('/books', async ({ req, res, url }) => {
    const user = pageUser(req, res, '/books')
    if (!user) return

    const readarr = serviceSummary('readarr')
    const shelfarr = serviceSummary('shelfarr')
    const catalog = bookCatalogConfigured()
    const filters = bookFilters(url)
    const page = pageNumber(url.searchParams.get('page'))

    // No Readarr needed: Google Books and Apple Books fill the shelf. A
    // catalogue that cannot answer still leaves the shelf readable. An ISBN
    // or ASIN search keeps only the rows that import matched.
    let catalogError = null
    let identifierIds = null
    if (catalog) {
      const result = await importBookCatalog({ query: filters.q, pages: filters.pages })
      catalogError = result.errors[0] ?? null
      if (parseBookIdentifier(filters.q)) identifierIds = new Set(result.ids)
    }

    const all = mergeBookShelf([
      ...getCatalog({ type: MediaType.BOOK, userId: user.id }),
      ...getCatalog({ type: MediaType.AUDIOBOOK, userId: user.id }),
    ])
    const scoped = filters.type === 'all' ? all : all.filter((item) => item.mediaType === filters.type)
    const followedNames = followedAuthorNames(user.id)
    const followedBooks = followedNames.size
      ? groupBookEditions(
          all.filter((item) =>
            String(item.author ?? '')
              .split(/[,;]/)
              .some((name) => followedNames.has(name.trim().toLowerCase()))
          )
        ).slice(0, 8)
      : []
    // Recommendations follow the authors this account already asked for.
    // Requested keeps only books with an open request or an active download.
    const isRequested = (item) => {
      const state = bookState(item, all)
      return (
        state.active > 0 ||
        state.status === MediaStatus.PENDING ||
        state.status === MediaStatus.PROCESSING ||
        state.status === MediaStatus.PARTIALLY_AVAILABLE
      )
    }
    const shelf =
      filters.section === 'recommendations'
        ? recommendBooks(scoped, user.id)
        : filters.section === 'requested'
          ? scoped.filter(isRequested)
          : scoped
    const filtered = groupBookEditions(filterBooks(shelf, filters, identifierIds))
    // Two rows of covers fill the window: the grid asks for twelve, and the
    // pager moves through the rest.
    const totalPages = Math.max(1, Math.ceil(filtered.length / BOOK_PER_PAGE))
    const currentPage = Math.min(page, totalPages)
    const genres = [...new Set(scoped.flatMap((item) => item.genres ?? []))].sort((left, right) =>
      left.localeCompare(right)
    )

    render(res, 200, {
      title: filters.section === 'recommendations' ? 'Book recommendations' : 'Books',
      user,
      active: 'books',
      body: layoutWithNav(
        booksNav(filters),
        booksBody({
          items: filtered.slice((currentPage - 1) * BOOK_PER_PAGE, currentPage * BOOK_PER_PAGE),
          filters,
          page: currentPage,
          totalPages,
          enabled: readarr.enabled || shelfarr.enabled,
          configured: (readarr.enabled && readarr.configured) || (shelfarr.enabled && shelfarr.configured),
          catalog,
          error: catalogError,
          user,
          followedBooks,
        }),
        booksRail(filters, genres)
      ),
    })
  })

  // An author page: every book of one author on the shelf, filled from the
  // catalogue when the shelf does not hold them yet.
  router.get('/books/author', async ({ req, res, url }) => {
    const user = pageUser(req, res, '/books')
    if (!user) return

    const name = String(url.searchParams.get('name') ?? '').trim().slice(0, 120)
    if (!name) return redirect(res, '/books')

    if (bookCatalogConfigured()) {
      await importBookCatalog({ query: `inauthor:"${name}"`, pages: 2 }).catch(() => null)
    }

    const wanted = name.toLowerCase()
    function loadAuthorBooks() {
      const shelf = mergeBookShelf([
        ...getCatalog({ type: MediaType.BOOK, userId: user.id }),
        ...getCatalog({ type: MediaType.AUDIOBOOK, userId: user.id }),
      ])
      return groupBookEditions(
        shelf.filter((item) =>
          String(item.author ?? '')
            .split(/[,;]/)
            .some((author) => author.trim().toLowerCase() === wanted)
        )
      ).sort((left, right) => String(right.releaseDate ?? '').localeCompare(String(left.releaseDate ?? '')))
    }

    let books = loadAuthorBooks()
    // A catalogue that does not answer its author field still gets the plain
    // name search before the page gives up.
    if (!books.length && bookCatalogConfigured()) {
      await importBookCatalog({ query: name, pages: 1 }).catch(() => null)
      books = loadAuthorBooks()
    }

    const page = pageNumber(url.searchParams.get('page'))
    const totalPages = Math.max(1, Math.ceil(books.length / BOOK_PER_PAGE))
    const currentPage = Math.min(page, totalPages)
    const returnTo = `/books/author?name=${encodeURIComponent(name)}`

    render(res, 200, {
      title: name,
      user,
      active: 'books',
      body: `<div class="books-page">
        <a class="back" href="/books">← Back to books</a>
        <div class="page-head author-head">
          <div>
            <h1>${escapeHtml(name)}</h1>
            <p class="muted">Author · ${books.length} book${books.length === 1 ? '' : 's'}</p>
          </div>
          ${followButton(user, { kind: 'author', key: name, name, returnTo })}
        </div>
        ${
          books.length
            ? `<div class="books-grid">${books
                .slice((currentPage - 1) * BOOK_PER_PAGE, currentPage * BOOK_PER_PAGE)
                .map((item) => mediaCard(item, { returnTo, local: item, user }))
                .join('')}</div>`
            : '<p class="empty">No books by this author on the shelf yet.</p>'
        }
        ${pagination({
          page: currentPage,
          totalPages,
          basePath: '/books/author',
          params: { name },
          center: true,
        })}
      </div>`,
    })
  })

  // Suggestions for the Discover box. The form still submits normally, so a
  // failure here just means no dropdown.
  // The live half of the brand search: a network or studio the hand-written
  // list does not carry, looked up in TMDB's own catalogue.
  router.get('/search/brands', async ({ req, res, url }) => {
    if (!currentUser(req)) {
      sendJson(res, 401, { items: [] })
      return
    }

    const requested = url.searchParams.get('kind')
    const kind = requested === 'studio' || requested === 'provider' ? requested : 'network'
    const query = String(url.searchParams.get('q') ?? '').trim().slice(0, 80)

    try {
      const items = await searchBrands(kind, query)
      sendJson(res, 200, { items })
    } catch {
      sendJson(res, 200, { items: [] })
    }
  })

  router.get('/api/v1/kindle/status', ({ req, res, url }) => {
    const user = requireUser(req)
    const mediaId = Number(url.searchParams.get('mediaId') ?? url.searchParams.get('media'))
    if (!Number.isInteger(mediaId) || mediaId <= 0) {
      return sendJson(res, 400, { error: 'A book id is required' })
    }
    sendJson(res, 200, kindleSendState(mediaId, user), { 'cache-control': 'private, no-store' })
  })

  router.get('/search/suggest', async ({ req, res, url }) => {
    const user = currentUser(req)
    if (!user) {
      sendJson(res, 401, { results: [] })
      return
    }

    const query = (url.searchParams.get('q') ?? '').trim()
    const type = parseType(url.searchParams.get('type'))
    if (query.length < 2) {
      sendJson(res, 200, { results: [] })
      return
    }

    const bookType = type === MediaType.BOOK || type === MediaType.AUDIOBOOK
    const identifier = parseBookIdentifier(query)
    let identifierIds = null
    if (bookCatalogConfigured() && (bookType || type === 'all')) {
      const imported = await importBookCatalog({ query }).catch(() => null)
      if (identifier) identifierIds = imported?.ids ?? []
    }

    const shelfAll = groupBookEditions([
      ...getCatalog({ type: MediaType.BOOK, userId: user.id }),
      ...getCatalog({ type: MediaType.AUDIOBOOK, userId: user.id }),
    ])
    const matchesQuery = (item) =>
      textMatchesQuery(
        [item.title, item.author, item.overview, item.publisher, ...(item.genres ?? [])].join(' '),
        query
      )
    const shelfMatches = shelfAll.filter(matchesQuery)
    // Local titles still answer a suggestion when TMDB is off or slow.
    const localMatches = groupBookEditions(
      getCatalog({ type, userId: user.id }).filter(matchesQuery)
    )
    let found = []
    if (bookType) {
      found = identifierIds
        ? groupBookEditions(getCatalogByIds(identifierIds, { type, userId: user.id }))
        : shelfMatches.filter((item) => item.mediaType === type)
    } else if (identifier && identifierIds) {
      // An ISBN or ASIN names a book, so it does not query the film catalogue.
      found = groupBookEditions(getCatalogByIds(identifierIds, { type: 'all', userId: user.id }))
    } else if (tmdbConfigured()) {
      try {
        found = await searchTmdb(query, type)
      } catch {
        found = []
      }
      if (type === 'all') {
        const combined = []
        const seen = new Set()
        for (const entry of [...localMatches, ...found]) {
          const key = `${entry.mediaType}:${entry.tmdbId}`
          if (seen.has(key)) continue
          seen.add(key)
          combined.push(entry)
        }
        found = combined
      }
    }
    if (!found.length) {
      if (identifierIds) {
        found = getCatalogByIds(identifierIds, { type, userId: user.id })
      } else if (bookType) {
        found = shelfMatches.filter((item) => item.mediaType === type)
      } else {
        found = localMatches
      }
      if (bookType) found = groupBookEditions(found)
    }

    const shelfBooks = type === 'all' ? shelfMatches : []
    const authors = type === 'all' ? matchingAuthors(query, shelfBooks) : []
    const people = type === 'all' && tmdbConfigured() ? await searchPeople(query).catch(() => []) : []

    const authorResults = authors.map((author) => ({
      title: author.name,
      href: authorHref(author.name),
      posterPath: null,
      meta: `Author · ${author.count} book${author.count === 1 ? '' : 's'}`,
      available: false,
    }))
    const peopleResults = people.map((person) => ({
      title: person.name,
      href: `/person/${person.id}`,
      posterPath: person.profilePath,
      meta: `${departmentLabel(person.department)}${person.knownFor ? ` · ${person.knownFor}` : ''}`,
      available: false,
    }))
    const titleResults = found.slice(0, 8).map((item) => {
      const local = item.tmdbId ? store.getMediaByTmdb(item.tmdbId, item.mediaType) : null
      const year = String(item.releaseDate ?? '').slice(0, 4)
      return {
        title: item.title,
        href: local ? `/media/${local.id}` : `/title/${item.mediaType}/${item.tmdbId}`,
        posterPath: local?.posterPath ?? item.posterPath ?? null,
        meta: `${
          item.mediaType === MediaType.TV
            ? 'Series'
            : item.mediaType === MediaType.BOOK
              ? 'Book'
              : item.mediaType === MediaType.AUDIOBOOK
                ? 'Audiobook'
                : 'Movie'
        }${year ? ` · ${year}` : ''}`,
        available: local?.status === MediaStatus.AVAILABLE,
      }
    })
    const results = [...authorResults, ...peopleResults, ...titleResults].slice(0, 10)

    sendJson(res, 200, { results }, { 'cache-control': 'private, no-store' })
  })

  router.get('/networks', async ({ req, res, url }) => {
    const user = pageUser(req, res)
    if (!user) return

    render(res, 200, {
      title: 'Networks',
      user,
      active: 'discover',
      body: await catalogueBody({
        browse: 'networks',
        basePath: '/networks',
        mediaType: MediaType.TV,
        filters: filtersFromParams(url.searchParams),
        page: pageNumber(url.searchParams.get('page')),
        plex: await plexEntries(),
        user,
      }),
    })
  })

  router.get('/studios', async ({ req, res, url }) => {
    const user = pageUser(req, res)
    if (!user) return

    render(res, 200, {
      title: 'Studios',
      user,
      active: 'discover',
      body: await catalogueBody({
        browse: 'studios',
        basePath: '/studios',
        mediaType: MediaType.MOVIE,
        filters: filtersFromParams(url.searchParams),
        page: pageNumber(url.searchParams.get('page')),
        plex: await plexEntries(),
        user,
      }),
    })
  })

  router.get('/genres/:mediaType', async ({ req, res, url, params }) => {
    const user = pageUser(req, res)
    if (!user) return

    const mediaType =
      params.mediaType === MediaType.MOVIE || params.mediaType === MediaType.TV ? params.mediaType : null
    if (!mediaType) throw new HttpError(404, 'Unknown genre list')

    render(res, 200, {
      title: mediaType === MediaType.MOVIE ? 'Movie Genres' : 'Series Genres',
      user,
      active: 'discover',
      body: await catalogueBody({
        browse: mediaType === MediaType.MOVIE ? 'movie-genres' : 'tv-genres',
        basePath: `/genres/${mediaType}`,
        mediaType,
        filters: filtersFromParams(url.searchParams),
        page: pageNumber(url.searchParams.get('page')),
        plex: await plexEntries(),
        user,
      }),
    })
  })

  router.get('/person/:id', async ({ req, res, url, params }) => {
    const user = pageUser(req, res)
    if (!user) return

    const id = Number(params.id)
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'Person not found')

    if (!tmdbConfigured()) {
      return render(res, 200, {
        title: 'Person',
        user,
        active: 'discover',
        body: `<a class="back" href="/">← Back to discover</a>
          <h1>Person</h1>
          <p class="muted">This page is built from TMDB metadata. Add an API key under
            <a class="inline-link" href="/settings?tab=general">Settings → General</a>.</p>`,
      })
    }

    try {
      const person = await personDetails(id)
      render(res, 200, {
        title: person.name,
        user,
        active: 'discover',
        body: personBody({
          person,
          page: pageNumber(url.searchParams.get('page')),
          plex: await plexEntries(),
          user,
        }),
      })
    } catch (error) {
      render(res, 502, {
        title: 'Person unavailable',
        user,
        active: 'discover',
        body: `<h1>Person unavailable</h1><p class="muted">${escapeHtml(error.message)}</p><a class="back" href="/">← Back to discover</a>`,
      })
    }
  })

  router.get('/recommendations', async ({ req, res }) => {
    const user = pageUser(req, res)
    if (!user) return

    render(res, 200, {
      title: 'Recommendations',
      user,
      active: 'discover',
      body: await recommendationsBody({ user, plex: await plexEntries() }),
    })
  })

  /** TMDB detail for the title page; null when TMDB is off or unreachable. */
  async function loadTitleDetails(mediaType, tmdbId) {
    if (!tmdbConfigured()) return null
    try {
      return await titleDetails(mediaType, Number(tmdbId))
    } catch {
      return null
    }
  }

  router.get('/media/:id', async ({ req, res, url, params }) => {
    const user = pageUser(req, res)
    if (!user) return

    try {
      const media = getMediaDetail(Number(params.id), user.id)

      // A book has no TMDB page, Plex match or collection. Its own page shows
      // what Readarr or the catalogue knows, and the one action that fits it.
      if (media.mediaType === MediaType.BOOK || media.mediaType === MediaType.AUDIOBOOK) {
        // The series search fills the shelf with the whole run first, so the
        // block under the book lists every volume, not only the rows an
        // earlier Browse page happened to import.
        const { seriesName, related, editions, shelf } = await loadBookSeries(media, user.id)
        return render(res, 200, {
          title: media.title,
          user,
          active: 'books',
          body: bookDetailBody({
            user,
            media,
            seriesName,
            related,
            editions,
            shelf,
            notice: url.searchParams.get('notice'),
            error: url.searchParams.get('err'),
          }),
        })
      }

      const details = await loadTitleDetails(media.mediaType, media.tmdbId)
      const streaming = await serviceLinks({ tmdbId: media.tmdbId, title: media.title })
      const kind = media.mediaType === MediaType.MOVIE ? 'radarr' : 'sonarr'
      const remote = await serviceLookup(kind, media.tmdbId)
      const collection = await loadCollection(details, media.mediaType, media.tmdbId, `/media/${media.id}`)
      render(res, 200, {
        title: media.title,
        user,
        active: 'discover',
        body: detailBody({
          user,
          media,
          details,
          notice: url.searchParams.get('notice'),
          error: url.searchParams.get('err'),
          plex: plexEntryFor(await plexEntries(), media.mediaType, media.tmdbId),
          streaming,
          remote,
          collection,
          trailer: await trailerFor(media.mediaType, media.tmdbId),
        }),
      })
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      render(res, error.status, {
        title: 'Not found',
        user,
        body: `<h1>Not found</h1><p class="muted">${escapeHtml(error.message)}</p><a class="back" href="/">← Back to discover</a>`,
      })
    }
  })

  // A title found on TMDB has no local row until someone requests it; this page
  // shows the full metadata either way.
  router.get('/title/:mediaType/:tmdbId', async ({ req, res, url, params }) => {
    const user = pageUser(req, res)
    if (!user) return

    const mediaType =
      params.mediaType === MediaType.TV || params.mediaType === MediaType.MOVIE ? params.mediaType : null
    const tmdbId = Number(params.tmdbId)

    if (!mediaType || !Number.isInteger(tmdbId) || tmdbId <= 0) throw new HttpError(404, 'Title not found')

    const local = store.getMediaByTmdb(tmdbId, mediaType)
    if (local) return redirect(res, `/media/${local.id}`)

    try {
      const details = await titleDetails(mediaType, tmdbId)
      const streaming = await serviceLinks({ tmdbId, title: details?.title })
      const remote = await serviceLookup(mediaType === MediaType.MOVIE ? 'radarr' : 'sonarr', tmdbId)
      const collection = await loadCollection(details, mediaType, tmdbId, `/title/${mediaType}/${tmdbId}`)
      render(res, 200, {
        title: details?.title ?? 'Title',
        user,
        active: 'discover',
        body: detailBody({
          user,
          media: null,
          details,
          notice: url.searchParams.get('notice'),
          error: url.searchParams.get('err'),
          plex: plexEntryFor(await plexEntries(), mediaType, tmdbId),
          streaming,
          remote,
          collection,
          trailer: await trailerFor(mediaType, tmdbId),
        }),
      })
    } catch (error) {
      render(res, 502, {
        title: 'Title unavailable',
        user,
        active: 'discover',
        body: `<h1>Title unavailable</h1><p class="muted">${escapeHtml(error.message)}</p><a class="back" href="/">← Back to discover</a>`,
      })
    }
  })

  router.post('/media/:id/request', async ({ req, res, params }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, `/media/${params.id}`)

    try {
      const seasonNumbers = seasonSelection(body)

      await requestMedia({
        mediaId: Number(params.id),
        userId: user.id,
        seasonNumbers,
        qualityProfileId: body.qualityProfile ? Number(body.qualityProfile) : null,
        profileIndex: body.profile !== undefined && body.profile !== '' ? Number(body.profile) : null,
      })
      // Sent by the page itself: answer it there, so the dialog closes and the
      // title page stays put instead of reloading under the click.
      if (formDone(req, res)) return
      redirect(res, withMessage(returnTo, 'notice', 'Request submitted'))
    } catch (error) {
      if (formDone(req, res, error)) return
      failure(res, returnTo, error)
    }
  })

  // Sends one available ebook to the default Kindle email address. The
  // pending, sent and failed states are logged and land in notifications.
  router.post('/media/:id/send-kindle', async ({ req, res, params }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, `/media/${params.id}`)

    try {
      const result = queueBookEmail(Number(params.id), user, { email: body.recipient })
      redirect(res, withMessage(returnTo, 'notice', `Sending “${result.title}” to ${result.recipient}…`))
    } catch (error) {
      failure(res, returnTo, error)
    }
  })

  // A series page asks for several volumes at once: the ticked ones, or the
  // whole run. Every book still files its own request, so permissions and the
  // request quota apply to each one.
  router.post('/books/series/request', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, '/books')
    const source = Number(body.seriesId)

    try {
      let ids = [].concat(body.ids ?? []).map(Number).filter((id) => Number.isInteger(id) && id > 0)

      if (body.all === '1') {
        const media = Number.isInteger(source) ? getMediaDetail(source, user.id) : null
        if (!media) throw new HttpError(400, 'Unknown book')
        const { related } = await loadBookSeries(media, user.id)
        // Only the collection on screen: a 2026 reprint asks for its own set.
        ids = bookCollection(media, related)
          .filter((book) => book.id !== media.id && !bookOnShelf(book))
          .map((book) => book.id)
      }

      ids = [...new Set(ids)]
      if (!ids.length) throw new HttpError(400, 'Choose at least one book')

      let sent = 0
      let lastError = null
      for (const mediaId of ids) {
        try {
          await requestMedia({ mediaId, userId: user.id })
          sent += 1
        } catch (error) {
          lastError = error
        }
      }

      if (!sent) throw lastError ?? new HttpError(400, 'No request was filed')
      redirect(
        res,
        withMessage(returnTo, 'notice', `${sent} of ${ids.length} book${ids.length === 1 ? '' : 's'} requested`)
      )
    } catch (error) {
      failure(res, returnTo, error)
    }
  })

  router.post('/media/import', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, '/')

    try {
      await requestMedia({
        mediaType: body.mediaType,
        tmdbId: Number(body.tmdbId),
        userId: user.id,
        seasonNumbers: seasonSelection(body),
        profileIndex: body.profile !== undefined && body.profile !== '' ? Number(body.profile) : null,
      })
      // A card asked from a grid stays on that grid: the answer goes back to
      // the grid itself rather than to the requests page.
      if (formDone(req, res)) return
      redirect(res, withMessage(returnTo, 'notice', 'Request submitted'))
    } catch (error) {
      if (formDone(req, res, error)) return
      failure(res, returnTo, error)
    }
  })

  router.post('/media/:id/available', ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'You cannot mark titles available')

    try {
      markAvailable(Number(params.id), actor)
      redirect(res, withMessage('/requests', 'notice', 'Marked as available'))
    } catch (error) {
      failure(res, '/requests', error)
    }
  })

  // A season's episodes are fetched by the series page when the season is
  // opened, so a twenty-season show asks TMDB for one list, not twenty.
  router.get('/partial/tv/:tmdbId/season/:seasonNumber', async ({ req, res, params }) => {
    const user = pageUser(req, res)
    if (!user) return

    const tmdbId = Number(params.tmdbId)
    const seasonNumber = Number(params.seasonNumber)
    if (!Number.isInteger(tmdbId) || !Number.isInteger(seasonNumber)) throw new HttpError(400, 'Unknown season')

    try {
      sendHtml(res, 200, episodesHtml(await seasonDetails(tmdbId, seasonNumber)))
    } catch (error) {
      const message = error instanceof HttpError ? error.message : 'Episodes could not be loaded'
      sendHtml(res, 200, `<p class="muted small">${escapeHtml(message)}</p>`)
    }
  })

  // Requesting from the collection panel files one request per ticked film; a
  // film that is already there is reported instead of failing the whole batch.
  router.post('/collection/:id/request', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, '/')
    const ids = [...new Set([].concat(body.tmdbId ?? []).map(Number))].filter(
      (id) => Number.isInteger(id) && id > 0
    )

    if (ids.length === 0) {
      redirect(res, withMessage(returnTo, 'err', 'Pick at least one film'))
      return
    }

    let done = 0
    let skipped = 0

    for (const tmdbId of ids) {
      try {
        await requestMedia({ mediaType: MediaType.MOVIE, tmdbId, userId: user.id, seasonNumbers: null })
        done += 1
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        skipped += 1
      }
    }

    const message = `${done} film${done === 1 ? '' : 's'} requested${skipped ? ` · ${skipped} skipped` : ''}`
    redirect(res, withMessage(returnTo, done ? 'notice' : 'err', message))
  })

  router.post('/watchlist/toggle', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, '/watchlist')

    const tmdbId = Number(body.tmdbId)
    // Books keep a negative catalogue id, so zero is the only bad value here.
    const mediaType = [MediaType.MOVIE, MediaType.TV, MediaType.BOOK, MediaType.AUDIOBOOK].includes(body.mediaType)
      ? body.mediaType
      : MediaType.MOVIE

    if (!Number.isInteger(tmdbId) || tmdbId === 0) {
      return redirect(res, withMessage(returnTo, 'err', 'Unknown title'))
    }

    const result = store.toggleWatchlist(user.id, {
      tmdbId,
      mediaType,
      title: String(body.title ?? 'Untitled'),
      posterPath: String(body.posterPath ?? '') || null,
      releaseDate: String(body.releaseDate ?? '') || null,
    })

    redirect(
      res,
      withMessage(returnTo, 'notice', result.added ? 'Saved to your watchlist' : 'Removed from your watchlist')
    )
  })

  router.get('/watchlist', ({ req, res, url }) => {
    const user = pageUser(req, res)
    if (!user) return

    const requested = url.searchParams.get('type')
    const type = requested === 'media' || requested === 'books' ? requested : 'all'

    render(res, 200, {
      title: 'Watchlist',
      user,
      active: 'watchlist',
      body: watchlistBody({
        items: store.listWatchlist(user.id),
        type,
        notice: url.searchParams.get('notice'),
        error: url.searchParams.get('err'),
        user,
      }),
    })
  })

  // The hover card asks about one title at a time. Metadata only, and only for a
  // signed-in member, so it cannot be used as an open TMDB proxy.
  router.get('/preview/:mediaType/:tmdbId', async ({ req, res, params }) => {
    if (!currentUser(req)) return sendJson(res, 401, { error: 'Sign in first' })

    const mediaType = parseType(params.mediaType)
    if (mediaType === 'all' || !/^\d+$/.test(String(params.tmdbId))) {
      return sendJson(res, 400, { error: 'Unknown title' })
    }

    const tmdbId = Number(params.tmdbId)
    const local = store.getMediaByTmdb(tmdbId, mediaType)
    let details = null
    try {
      details = await tmdbDetails(mediaType, tmdbId)
    } catch {
      details = null
    }

    const active = local
      ? store.listRequestsForMedia(local.id).filter((request) => request.status === 1 || request.status === 2)
      : []
    const status = local?.status === MediaStatus.AVAILABLE ? 'Available' : active.length ? 'Requested' : ''
    const year = String(details?.releaseDate ?? local?.releaseDate ?? '').slice(0, 4)

    sendJson(res, 200, {
      title: details?.title ?? local?.title ?? '',
      meta: [mediaType === MediaType.TV ? 'Series' : 'Film', year || null, status || null]
        .filter(Boolean)
        .join(' · '),
      overview: details?.overview ?? local?.overview ?? '',
      posterPath: details?.posterPath ?? local?.posterPath ?? null,
    })
  })

  // Calendar apps cannot send headers or cookies, so the feed accepts a token in
  // the query string, where it ends up in logs, history and shared phones. That
  // is why it must be a calendar-scoped token: leaking one exposes this feed and
  // nothing else, whereas an API token in the same place exposes the account.
  // A header still works, for anything that can send one.
  // Installed to a home screen, the app should not open as a bookmark with a
  // URL bar. The worker has no fetch handler: nothing is cached, so nothing can
  // go stale; it exists to show push notifications.
  router.get('/manifest.webmanifest', ({ res }) => {
    const name = appName()
    const manifest = {
      name,
      short_name: name.length > 12 ? name.slice(0, 12) : name,
      description: 'Request films and series once, from one page.',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#0c0e14',
      theme_color: '#0c0e14',
      // Chrome only offers the install prompt when the manifest names both a
      // 192px and a 512px icon. The 192 was the only size, so Add to Home
      // Screen never appeared.
      icons: [
        { src: '/favicon-midnight.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }
    const body = Buffer.from(JSON.stringify(manifest))
    res.writeHead(200, {
      'content-type': 'application/manifest+json; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-cache',
    })
    res.end(body)
  })

  router.get('/calendar.ics', async ({ req, res, url }) => {
    const token = url.searchParams.get('token')
    const user = currentUser(req) ?? (token ? userForApiToken(token, { scope: TokenScope.CALENDAR }) : null)

    if (!user) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      return res.end('A calendar token is required: Settings → General → Your API tokens → Create calendar link.')
    }

    let items = []
    try {
      items = await loadUpcoming({ days: 120, limit: 200 })
    } catch {
      items = []
    }

    // The feed follows the page: only titles in the library or asked for, plus
    // the subscriber's own watchlist.
    const scope = calendarScope()
    const watchlist = store.listWatchlist(user.id).map((entry) => ({ ...entry, watchlist: true }))
    const followed = items
      .filter((item) => scope.has(`${item.mediaType}:${item.tmdbId}`))
      .map((item) => ({ ...item, ...scope.get(`${item.mediaType}:${item.tmdbId}`) }))

    // TMDB never lists a book. The shelf's own release dates fill the window.
    const first = new Date().toISOString().slice(0, 10)
    const last = new Date(Date.now() + 120 * 86_400_000).toISOString().slice(0, 10)
    const local = [...scope.values()]
      .map((entry) => {
        const media = store.getMedia(entry.localId)
        return media ? { ...media, ...entry } : null
      })
      .filter((media) => {
        if (!media?.releaseDate) return false
        const day = String(media.releaseDate).slice(0, 10)
        return day >= first && day <= last
      })

    const body = buildReleaseCalendar({ appName: appName(), items: [...watchlist, ...followed, ...local] })

    res.writeHead(200, {
      'content-type': 'text/calendar; charset=utf-8',
      'content-disposition': 'inline; filename="discovarr.ics"',
      'cache-control': 'no-store',
    })
    res.end(body)
  })

  router.get('/activity', async ({ req, res, url }) => {
    const user = pageUser(req, res)
    if (!user) return

    const canManage = hasPermission(user, Permission.MANAGE_SETTINGS)
    const maxAttempts = Number(store.getSetting('requests.maxAttempts') ?? 3)

    render(res, 200, {
      title: 'Activity',
      user,
      active: 'activity',
      body: activityBody({
        user,
        canManage,
        retry: store.listRetryQueue(canManage ? {} : { userId: user.id }),
        maxAttempts,
        queue: canManage ? await downloadQueue({ limit: 15 }) : [],
        notice: url.searchParams.get('notice'),
        error: url.searchParams.get('err'),
      }),
    })
  })

  router.get('/calendar', async ({ req, res, url }) => {
    const user = pageUser(req, res)
    if (!user) return

    const month = monthBounds(url.searchParams.get('month'))
    let items = []
    let error = url.searchParams.get('err')

    try {
      items = await loadUpcoming({
        from: month.start.toISOString().slice(0, 10),
        until: month.end.toISOString().slice(0, 10),
        limit: 200,
      })
    } catch (failure) {
      error = failure instanceof HttpError ? failure.message : 'The calendar could not be loaded'
    }

    items = calendarEntries(items, calendarScope(), month)

    render(res, 200, {
      title: 'Calendar',
      user,
      active: 'calendar',
      body: calendarBody({ items, month, notice: url.searchParams.get('notice'), error }),
    })
  })

  router.get('/collection/:id', async ({ req, res, params, url }) => {
    const user = pageUser(req, res)
    if (!user) return

    try {
      const collection = await collectionDetails(Number(params.id))
      const parts = collection.parts.map((part) => ({ ...part, ...collectionPartState(part.tmdbId) }))

      render(res, 200, {
        title: collection.name,
        user,
        active: 'discover',
        body: collectionPageBody({
          collection,
          parts,
          notice: url.searchParams.get('notice'),
          error: url.searchParams.get('err'),
        }),
      })
    } catch (error) {
      render(res, 502, {
        title: 'Collection unavailable',
        user,
        active: 'discover',
        body: `<h1>Collection unavailable</h1><p class="muted">${escapeHtml(error.message)}</p><a class="back" href="/">← Back to discover</a>`,
      })
    }
  })

  router.post('/requests/bulk', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'You cannot manage requests')
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, '/requests')
    const action = String(body.action ?? '')
    const ids = [...new Set([].concat(body.ids ?? []).map(Number))].filter(
      (id) => Number.isInteger(id) && id > 0
    )

    if (ids.length === 0) return redirect(res, withMessage(returnTo, 'err', 'Tick at least one request first'))

    if (!['approve', 'decline', 'retry', 'delete'].includes(action)) {
      return redirect(res, withMessage(returnTo, 'err', 'Unknown bulk action'))
    }

    let done = 0
    const problems = []

    for (const id of ids) {
      try {
        if (action === 'approve') await approveRequest(id, actor)
        else if (action === 'retry') await retryRequest(id, actor)
        else if (action === 'decline') declineRequest(id, actor)
        else deleteRequest(id, actor)
        done += 1
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        problems.push(`#${id}: ${error.message}`)
      }
    }

    const label = { approve: 'approved', decline: 'declined', retry: 'retried', delete: 'deleted' }[action]
    const message = `${done} request${done === 1 ? '' : 's'} ${label}${
      problems.length ? ` · ${problems.join('; ')}` : ''
    }`

    redirect(res, withMessage(returnTo, problems.length ? 'err' : 'notice', message))
  })

  router.get('/requests', ({ req, res, url }) => {
    const user = pageUser(req, res, '/requests')
    if (!user) return

    const filter = url.searchParams.get('filter') ?? 'all'
    const result = listRequestsFor(user, filter, {
      page: Number(url.searchParams.get('page') ?? 1),
      take: 12,
    })

    render(res, 200, {
      title: 'Requests',
      user,
      active: 'requests',
      body: requestsBody({
        user,
        result,
        filter,
        notice: url.searchParams.get('notice'),
        error: url.searchParams.get('err'),
      }),
    })
  })

  router.post('/requests/:id/approve', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'You cannot approve requests')

    try {
      const request = await approveRequest(Number(params.id), actor)
      const message =
        request.status === 4
          ? String(request.note ?? 'Dispatch failed: see the request note')
          : 'Request approved'
      redirect(res, withMessage('/requests', request.status === 4 ? 'err' : 'notice', message))
    } catch (error) {
      failure(res, '/requests', error)
    }
  })

  router.post('/requests/:id/decline', ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'You cannot decline requests')

    try {
      declineRequest(Number(params.id), actor)
      redirect(res, withMessage('/requests', 'notice', 'Request declined'))
    } catch (error) {
      failure(res, '/requests', error)
    }
  })

  router.post('/requests/:id/retry', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_REQUESTS, 'You cannot retry requests')

    try {
      await retryRequest(Number(params.id), actor)
      redirect(res, withMessage('/requests', 'notice', 'Retried'))
    } catch (error) {
      failure(res, '/requests', error)
    }
  })

  router.post('/requests/:id/delete', ({ req, res, params }) => {
    const user = requireUser(req)

    try {
      deleteRequest(Number(params.id), user)
      redirect(res, withMessage('/requests', 'notice', 'Request removed'))
    } catch (error) {
      failure(res, '/requests', error)
    }
  })

  router.get('/notifications', ({ req, res, url }) => {
    const user = pageUser(req, res)
    if (!user) return

    render(res, 200, {
      title: 'Notifications',
      user,
      active: 'notifications',
      body: notificationsBody({
        items: store.listNotifications(user.id),
        notice: url.searchParams.get('notice'),
        error: url.searchParams.get('err'),
        user,
      }),
    })
  })

  router.post('/notifications/read', ({ req, res }) => {
    const user = requireUser(req)
    store.markNotificationsRead(user.id)
    redirect(res, withMessage('/notifications', 'notice', 'All notifications marked read'))
  })

    // Clearing is the bell menu's own action, so it works as a plain form post and
  // needs no script to empty the panel. It returns to the page the bell was on:
  // emptying a list is not a reason to leave the shelf you were reading.
  router.post('/notifications/clear', async ({ req, res }) => {
    const user = requireUser(req)
    store.clearNotifications(user.id)

    // The bell clears in place when script is available, so the page and its
    // scroll position do not move.
    if (wantsJson(req)) {
      sendJson(res, 200, { ok: true })
      return
    }

    // A form post without script carries the current page in returnTo. Older
    // browsers fall back to the referer, and the Discover page is the last resort.
    const body = await readBody(req).catch(() => ({}))
    let back = safeReturn(body.returnTo, '')
    if (!back) {
      try {
        const referer = new URL(String(req.headers.referer ?? ''))
        if (referer.pathname.startsWith('/')) back = `${referer.pathname}${referer.search}`
      } catch {
        // No referer, or one that is not a URL: the Discover page is a safe home.
      }
    }

    redirect(res, back || '/')
  })

  router.get('/account', ({ req, res, url }) => {
    const user = pageUser(req, res, '/account')
    if (!user) return

    render(res, 200, {
      title: 'Account',
      user,
      active: 'account',
      body: accountBody({
        user,
        quota: quotaSummary(user),
        follows: store.listFollowsForUser(user.id),
        notice: url.searchParams.get('notice'),
        error: url.searchParams.get('err'),
      }),
    })
  })

  router.post('/settings/tokens', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)
    const scope = [TokenScope.CALENDAR, TokenScope.TV].includes(body.scope) ? body.scope : TokenScope.API
    const name =
      String(body.name ?? '').trim().slice(0, 60) ||
      (scope === TokenScope.CALENDAR ? 'Calendar feed' : scope === TokenScope.TV ? 'TV token' : 'API token')

    const token = `dcv_${randomBytes(24).toString('base64url')}`
    store.createApiToken({
      userId: actor.id,
      name,
      prefix: token.slice(0, 10),
      tokenHash: hashApiToken(token),
      scope,
    })
    store.recordAudit(actor.id, 'account.token_created', name)

    // Shown once, on the response to the creation itself, so it never appears
    // in a redirect URL or a log line.
    renderSettings(res, actor, { tab: 'general', newToken: token, newTokenScope: scope, notice: 'Token created' })
  })

  router.post('/settings/tokens/:id/delete', ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const removed = store.deleteApiToken(Number(params.id), actor.id)
    store.recordAudit(actor.id, 'account.token_revoked', String(params.id))

    redirect(
      res,
      withMessage('/settings?tab=general', removed ? 'notice' : 'err', removed ? 'Token revoked' : 'Token not found')
    )
  })

  router.post('/follows/toggle', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const returnTo = safeReturn(body.returnTo, '/')
    const kind = body.kind === 'author' || body.kind === 'person' ? body.kind : ''
    const key = followKey(kind, body.key)

    try {
      if (!kind || !key) throw new HttpError(400, 'Unknown follow request')
      const result = await toggleFollow(user, {
        kind,
        key,
        name: body.name,
        imagePath: body.imagePath,
        mode: body.mode,
        autoRequest: body.autoRequest,
      })
      const name = result.follow?.name ?? (String(body.name ?? '').trim() || 'this person')
      redirect(
        res,
        withMessage(returnTo, 'notice', result.following ? `Following ${name}` : `Unfollowed ${name}`)
      )
    } catch (error) {
      failure(res, returnTo, error)
    }
  })

  router.post('/follows/:id/settings', async ({ req, res, params }) => {
    const user = requireUser(req)
    const body = await readBody(req)

    try {
      const follow = updateFollow(user, Number(params.id), {
        mode: body.mode,
        autoRequest: body.autoRequest !== undefined,
      })
      redirect(
        res,
        `/account?notice=${encodeURIComponent(`Saved follow for ${follow.name}`)}#following`
      )
    } catch (error) {
      failure(res, '/account', error)
    }
  })

  router.post('/follows/:id/delete', ({ req, res, params }) => {
    const user = requireUser(req)
    try {
      const follow = unfollowById(user, Number(params.id))
      redirect(
        res,
        `/account?notice=${encodeURIComponent(`Unfollowed ${follow.name}`)}#following`
      )
    } catch (error) {
      failure(res, '/account', error)
    }
  })

  router.post('/account/kindle-email', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const clear = body.clear !== undefined || String(body.kindleEmail ?? '').trim() === ''

    try {
      setAccountKindleEmail(user, clear ? '' : body.kindleEmail, user)
      redirect(res, withMessage('/account', 'notice', clear ? 'Kindle email removed' : 'Kindle email saved'))
    } catch (error) {
      failure(res, '/account', error)
    }
  })

  router.post('/account/notifications', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)

    try {
      updateNotifications(user, {
        notifyEmail: body.notifyEmail !== undefined,
        events: body.events,
        followMode: body.followMode,
      })
      redirect(res, withMessage('/account', 'notice', 'Notification preferences saved'))
    } catch (error) {
      failure(res, '/account', error)
    }
  })

  router.post('/account/password', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)

    try {
      const result = await changePassword(user, body.currentPassword, body.newPassword, sessionToken(req))
      redirect(res, withMessage('/account', 'notice', `Password updated (${result.revoked} other session(s) signed out)`))
    } catch (error) {
      failure(res, '/account', error)
    }
  })

  // The appearance picker posts here instead of reloading, so the choice is on
  // the account before the next page is drawn anywhere else.
  router.post('/account/theme', async ({ req, res }) => {
    const user = requireUser(req)
    const body = await readBody(req)
    const theme = String(body.theme ?? '').trim()

    if (!THEME_NAMES.includes(theme)) throw new HttpError(400, 'Unknown theme')

    store.updateUserTheme(user.id, theme)
    store.recordAudit(user.id, 'account.theme', theme)
    res.writeHead(204, { 'cache-control': 'no-store' })
    res.end()
  })

  router.get('/settings/backup', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot download a backup')

    const snapshot = store.snapshotDatabase()
    store.recordAudit(actor.id, 'settings.backup_downloaded', `${snapshot.length} bytes`)

    res.writeHead(200, {
      'content-type': 'application/vnd.sqlite3',
      'content-disposition': `attachment; filename="discovarr-${new Date().toISOString().slice(0, 10)}.sqlite"`,
      'cache-control': 'no-store',
      'content-length': snapshot.length,
    })
    res.end(snapshot)
  })

  // One of the snapshots already on the server, by name. The name is checked
  // against the pattern the app writes, so it cannot point anywhere else.
  router.get('/settings/backup/:name', ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot download a backup')
    const backup = readBackup(params.name)

    if (!backup) throw new HttpError(404, 'That snapshot is not on this server')

    store.recordAudit(actor.id, 'settings.backup_downloaded', `${params.name} (${backup.bytes.length} bytes)`)

    res.writeHead(200, {
      'content-type': 'application/vnd.sqlite3',
      'content-disposition': `attachment; filename="${params.name}"`,
      'cache-control': 'no-store',
      'content-length': backup.bytes.length,
    })
    res.end(backup.bytes)
  })

  router.post('/settings/backup/now', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot take a backup')

    try {
      const result = runScheduledBackup({ force: true, actorId: actor.id })
      redirect(res, withMessage('/settings?tab=tasks', 'notice', `Snapshot ${result.name} written`))
    } catch (error) {
      redirect(res, withMessage('/settings?tab=tasks', 'err', error.message))
    }
  })

  /**
   * Two ways in: a plain form that names a snapshot already on the server, and
   * an upload, which arrives as the raw file because a browser cannot put a
   * multi-megabyte binary into a form field.
   */
  router.post('/settings/backup/restore', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot restore a backup')
    const type = String(req.headers['content-type'] ?? '')
    const uploaded = type.includes('application/vnd.sqlite3') || type.includes('application/octet-stream')

    if (uploaded) {
      try {
        if (String(req.headers['x-restore-confirm'] ?? '') !== 'RESTORE') {
          throw new HttpError(400, 'Type RESTORE to confirm')
        }

        const bytes = await readRawBody(req, config.restoreMaxBytes)
        const result = restoreFromBytes(bytes, { actorId: actor.id })
        sendJson(res, 200, { ok: true, source: result.source, safety: result.safety })
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 400
        sendJson(res, status >= 500 ? 500 : status, { error: error.message })
      }
      return
    }

    try {
      const body = await readBody(req)
      if (String(body.confirm ?? '').trim().toUpperCase() !== 'RESTORE') {
        throw new HttpError(400, 'Type RESTORE to confirm that the database should be replaced')
      }

      const file = backupPath(body.name)
      if (!file) throw new HttpError(404, 'That snapshot is not on this server')

      const result = restoreFromFile(file, { actorId: actor.id })
      redirect(
        res,
        withMessage(
          '/settings?tab=tasks',
          'notice',
          `Restored ${result.source}. The database it replaced was saved first, as ${result.safety}.`
        )
      )
    } catch (error) {
      redirect(res, withMessage('/settings?tab=tasks', 'err', error.message))
    }
  })

  /** The Plex libraries for the Integrations toggles, never a hard failure. */
  async function settingsPlexLibraries() {
    const saved = store.getSettings()
    if (!String(saved['plex.url'] ?? '').trim() || !String(saved['plex.token'] ?? '').trim()) return []
    try {
      return await listPlexLibraries()
    } catch {
      return []
    }
  }

  /** The settings page in one call, so POST handlers can answer without a redirect. */
  async function renderSettings(res, actor, { tab, notice = null, error = null, tokens = null, newToken = null, newTokenScope }) {
    // The General tab prints the region's streaming services as checkboxes, so
    // the catalogue is warmed here and the settings body reads it without
    // waiting on TMDB of its own.
    await providerChoices(40).catch(() => [])
    render(res, 200, {
      title: 'Settings',
      user: actor,
      active: 'settings',
      body: settingsBody({
        newTokenScope,
        user: actor,
        settings: store.getSettings(),
        users: store.listUsers(),
        audit: store.listAudit(30),
        options: await loadOptionsForPage(),
        plexLibraries: tab === 'integrations' ? await settingsPlexLibraries() : [],
        tab,
        tokens: tokens ?? store.listApiTokens(actor.id),
        newToken,
        notice,
        error,
      }),
    })
  }

  router.get('/settings', async ({ req, res, url }) => {
    const user = pageUser(req, res, '/settings')
    if (!user) return

    if (!hasPermission(user, Permission.MANAGE_SETTINGS)) {
      return redirect(res, withMessage('/', 'err', 'You cannot change settings'))
    }

    const tab = url.searchParams.get('tab') ?? 'general'
    render(res, 200, {
      title: 'Settings',
      user,
      active: 'settings',
      body: settingsBody({
        user,
        settings: store.getSettings(),
        users: store.listUsers(),
        audit: store.listAudit(30),
        options: await loadOptionsForPage(),
        plexLibraries: tab === 'integrations' ? await settingsPlexLibraries() : [],
        tokens: store.listApiTokens(user.id),
        tab,
        notice: url.searchParams.get('notice'),
        error: url.searchParams.get('err'),
      }),
    })
  })

  router.post('/settings', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)

    try {
      updateSettings(settingsFromBody(body), actor)
      if (
        body.plexUrl !== undefined ||
        body.plexToken !== undefined ||
        body.plexEnabledSubmitted !== undefined ||
        body.plexLibrariesSubmitted !== undefined
      ) {
        forgetPlex()
      }
      const tab = SETTINGS_TABS.some(([key]) => key === body.settingsTab) ? body.settingsTab : 'general'
      redirect(res, withMessage(`/settings?tab=${tab}`, 'notice', 'Settings saved'))
    } catch (error) {
      failure(res, '/settings', error)
    }
  })

  router.post('/settings/books/recipients', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)

    try {
      const recipient = addBookRecipient(
        {
          email: body.email,
          label: body.label,
          makeDefault: body.makeDefault !== undefined,
        },
        actor
      )
      redirect(res, withMessage('/settings?tab=books', 'notice', `Added ${recipient.email}`))
    } catch (error) {
      failure(res, '/settings?tab=books', error)
    }
  })

  router.post('/settings/books/recipients/default', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)

    try {
      setDefaultBookRecipient(body.email, actor)
      redirect(res, withMessage('/settings?tab=books', 'notice', `Default email is now ${String(body.email ?? '').trim().toLowerCase()}`))
    } catch (error) {
      failure(res, '/settings?tab=books', error)
    }
  })

  router.post('/settings/books/recipients/remove', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)

    try {
      removeBookRecipient(body.email, actor)
      redirect(res, withMessage('/settings?tab=books', 'notice', 'Email address removed'))
    } catch (error) {
      failure(res, '/settings?tab=books', error)
    }
  })

  router.post('/settings/books/sends/:id/retry', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')

    try {
      const result = retryBookEmail(Number(params.id), actor)
      redirect(res, withMessage('/settings?tab=books', 'notice', `Sending “${result.title}” to ${result.recipient}…`))
    } catch (error) {
      failure(res, '/settings?tab=books', error)
    }
  })

  router.post('/settings/test/:kind', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)
    // The Books panel tests whichever app its form picked.
    const kind = params.kind === 'book' ? bookAppFromBody(body) : params.kind

    if (!['sonarr', 'radarr', 'readarr', 'shelfarr', 'plex', 'mail', 'booksmail', 'googlebooks'].includes(kind)) {
      return redirect(res, withMessage('/settings', 'err', 'Unknown service'))
    }

    try {
      updateSettings(settingsFromBody(body), actor)
      if (kind === 'plex') forgetPlex()
      else if (!['mail', 'booksmail'].includes(kind)) forgetServiceOptions(kind)
    } catch (error) {
      return failure(res, '/settings', error)
    }

    if (kind === 'booksmail') {
      const settings = store.getSettings()
      const page = {
        user: actor,
        settings,
        users: store.listUsers(),
        audit: store.listAudit(30),
        options: await loadOptionsForPage(),
        tab: 'books',
      }

      try {
        const result = await sendTestBookEmail(body.testEmail, actor)
        return render(res, 200, {
          title: 'Settings',
          user: actor,
          active: 'settings',
          body: settingsBody({ ...page, notice: result.detail, error: null }),
        })
      } catch (error) {
        return render(res, 200, {
          title: 'Settings',
          user: actor,
          active: 'settings',
          body: settingsBody({ ...page, notice: null, error: `Mail test failed: ${error.message}` }),
        })
      }
    }

    if (kind === 'mail') {
      const settings = store.getSettings()
      const body = {
        user: actor,
        settings,
        users: store.listUsers(),
        audit: store.listAudit(30),
        options: await loadOptionsForPage(),
        tab: 'notifications',
      }

      try {
        const result = await sendTestMail(actor.email)
        return render(res, 200, {
          title: 'Settings',
          user: actor,
          active: 'settings',
          body: settingsBody({ ...body, notice: result.detail, error: null }),
        })
      } catch (error) {
        return render(res, 200, {
          title: 'Settings',
          user: actor,
          active: 'settings',
          body: settingsBody({ ...body, notice: null, error: `Mail test failed: ${error.message}` }),
        })
      }
    }

    if (kind === 'plex') {
      const plexResult = await testPlexConnection()

      return render(res, 200, {
        title: 'Settings',
        user: actor,
        active: 'settings',
        body: settingsBody({
          user: actor,
          settings: store.getSettings(),
          users: store.listUsers(),
          audit: store.listAudit(30),
          options: await loadOptionsForPage(),
          plexLibraries: await settingsPlexLibraries(),
          tab: 'integrations',
          notice: plexResult.ok ? plexResult.detail : null,
          error: plexResult.ok ? null : plexResult.error,
        }),
      })
    }

    // Shelfarr has no /system/status either; the token is tested on the list
    // of requests it can see.
    if (kind === 'shelfarr') {
      const shelfarrResult = await testShelfarrConnection()
      return render(res, 200, {
        title: 'Settings',
        user: actor,
        active: 'settings',
        body: settingsBody({
          user: actor,
          settings: store.getSettings(),
          users: store.listUsers(),
          audit: store.listAudit(30),
          options: await loadOptionsForPage(),
          plexLibraries: await settingsPlexLibraries(),
          tab: 'integrations',
          notice: shelfarrResult.ok ? shelfarrResult.detail : null,
          error: shelfarrResult.ok ? null : shelfarrResult.error,
        }),
      })
    }

    // The Google Books key is tested on its own: there is no /system/status.
    if (kind === 'googlebooks') {
      const catalogResult = await testBookCatalog()
      return render(res, 200, {
        title: 'Settings',
        user: actor,
        active: 'settings',
        body: settingsBody({
          user: actor,
          settings: store.getSettings(),
          users: store.listUsers(),
          audit: store.listAudit(30),
          options: await loadOptionsForPage(),
          tokens: store.listApiTokens(actor.id),
          tab: 'general',
          notice: catalogResult.ok ? catalogResult.detail : null,
          error: catalogResult.ok ? null : catalogResult.error,
        }),
      })
    }

    const result = await testServiceConnection(kind)

    // A working connection means the folders and profiles can be pulled in the
    // same click, instead of asking for a second "load" round trip.
    const options = result.ok ? await loadOptionsForPage({ fresh: true, kinds: [kind] }) : {}
    const loaded = options[kind] ?? null
    if (loaded) applyFirstServiceDefaults(kind, loaded, actor)

    const loadedDetail = loaded
      ? ` · ${loaded.rootFolders.length} root folder(s) and ${loaded.qualityProfiles.length} profile(s) loaded`
      : ''

    render(res, 200, {
      title: 'Settings',
      user: actor,
      active: 'settings',
      body: settingsBody({
        user: actor,
        settings: store.getSettings(),
        users: store.listUsers(),
        audit: store.listAudit(30),
        options,
        plexLibraries: await settingsPlexLibraries(),
        tab: 'integrations',
        notice: result.ok ? `${result.detail}${loadedDetail}` : null,
        error: result.ok ? null : result.error,
      }),
    })
  })

  router.post('/settings/options/:kind', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)
    const kind = params.kind === 'book' ? bookAppFromBody(body) : params.kind

    if (!['sonarr', 'radarr', 'readarr', 'shelfarr'].includes(kind)) {
      return redirect(res, withMessage('/settings', 'err', 'Unknown service'))
    }

    try {
      updateSettings(settingsFromBody(body), actor)
    } catch (error) {
      return failure(res, '/settings', error)
    }

    if (kind === 'shelfarr') {
      return render(res, 200, {
        title: 'Settings',
        user: actor,
        active: 'settings',
        body: settingsBody({
          user: actor,
          settings: store.getSettings(),
          users: store.listUsers(),
          audit: store.listAudit(30),
          options: null,
          plexLibraries: await settingsPlexLibraries(),
          tab: 'integrations',
          notice: 'Shelfarr keeps its own folders, so there is nothing to load.',
          error: null,
        }),
      })
    }

    try {
      forgetServiceOptions(kind)
      const loaded = await loadServiceOptions(kind, { fresh: true })
      const options = { [kind]: loaded }
      applyFirstServiceDefaults(kind, loaded, actor)
      render(res, 200, {
        title: 'Settings',
        user: actor,
        active: 'settings',
        body: settingsBody({
          user: actor,
          settings: store.getSettings(),
          users: store.listUsers(),
          audit: store.listAudit(30),
          options,
          plexLibraries: await settingsPlexLibraries(),
          tab: 'integrations',
          notice: `Loaded ${loaded.rootFolders.length} root folder(s) and ${loaded.qualityProfiles.length} profile(s)`,
          error: null,
        }),
      })
    } catch (error) {
      render(res, 200, {
        title: 'Settings',
        user: actor,
        active: 'settings',
        body: settingsBody({
          user: actor,
          settings: store.getSettings(),
          users: store.listUsers(),
          audit: store.listAudit(30),
          options: null,
          plexLibraries: await settingsPlexLibraries(),
          tab: 'integrations',
          notice: null,
          error: error.message,
        }),
      })
    }
  })

  router.post('/settings/profiles/:kind/add', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')

    if (!['sonarr', 'radarr', 'readarr'].includes(params.kind)) {
      return redirect(res, withMessage('/settings?tab=integrations', 'err', 'Unknown service'))
    }

    const body = await readBody(req)

    try {
      addServiceProfile(
        params.kind,
        {
          name: body.name,
          qualityProfile: body.profileSelect,
          rootFolder: body.rootFolder,
          isDefault: body.makeDefault !== undefined,
        },
        actor
      )
      redirect(
        res,
        withMessage('/settings?tab=integrations', 'notice', `Profile "${String(body.name ?? '').trim()}" added`)
      )
    } catch (error) {
      failure(res, '/settings?tab=integrations', error)
    }
  })

  router.post('/settings/profiles/:kind/edit', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')

    if (!['sonarr', 'radarr', 'readarr'].includes(params.kind)) {
      return redirect(res, withMessage('/settings?tab=integrations', 'err', 'Unknown service'))
    }

    const body = await readBody(req)

    try {
      editServiceProfile(
        params.kind,
        body.originalName,
        {
          name: body.name,
          qualityProfile: body.profileSelect,
          rootFolder: body.rootFolder,
          isDefault: body.makeDefault !== undefined,
        },
        actor
      )
      redirect(
        res,
        withMessage('/settings?tab=integrations', 'notice', `Profile "${String(body.name ?? '').trim()}" saved`)
      )
    } catch (error) {
      failure(res, '/settings?tab=integrations', error)
    }
  })

  router.post('/settings/profiles/:kind/default', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')

    if (!['sonarr', 'radarr', 'readarr'].includes(params.kind)) {
      return redirect(res, withMessage('/settings?tab=integrations', 'err', 'Unknown service'))
    }

    const body = await readBody(req)

    try {
      setDefaultServiceProfile(params.kind, body.name, actor)
      redirect(res, withMessage('/settings?tab=integrations', 'notice', 'Default profile updated'))
    } catch (error) {
      failure(res, '/settings?tab=integrations', error)
    }
  })

  router.post('/settings/profiles/:kind/delete', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')

    if (!['sonarr', 'radarr', 'readarr'].includes(params.kind)) {
      return redirect(res, withMessage('/settings?tab=integrations', 'err', 'Unknown service'))
    }

    const body = await readBody(req)

    try {
      removeServiceProfile(params.kind, body.name, actor)
      redirect(res, withMessage('/settings?tab=integrations', 'notice', `Profile "${body.name}" removed`))
    } catch (error) {
      failure(res, '/settings?tab=integrations', error)
    }
  })

  router.post('/settings/sync', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot run a sync')

    try {
      const result = await syncLibrary({ actorId: actor.id })
      const message = result.ok
        ? `Sync finished: ${result.summary.updated} updated, ${result.summary.completed} completed`
        : `Sync had errors: ${result.summary.errors.join(' | ')}`
      redirect(res, withMessage('/settings?tab=tasks', result.ok ? 'notice' : 'err', message))
    } catch (error) {
      failure(res, '/settings', error)
    }
  })

  router.post('/settings/cache/prune', ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const settings = store.getSettings()

    const result = pruneCache({
      maxMb: Number(settings['cache.maxMb'] ?? 500),
      maxAgeDays: Number(settings['cache.maxAgeDays'] ?? 60),
    })

    store.recordAudit(
      actor.id,
      'settings.cache_pruned',
      `${result.removed} file(s), ${formatBytes(result.bytes)} freed`
    )
    redirect(
      res,
      withMessage(
        '/settings?tab=tasks',
        'notice',
        result.removed
          ? `Removed ${result.removed} cached image(s), freeing ${formatBytes(result.bytes)}`
          : 'The cache is already within its limits'
      )
    )
  })

  router.post('/settings/jobs/:id', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)

    try {
      const job = scheduleJob(
        params.id,
        {
          minutes: body.jobMinutes,
          enabled: body.jobEnabledSubmitted !== undefined ? body.jobEnabled !== undefined : true,
        },
        actor
      )
      redirect(res, withMessage('/settings?tab=tasks', 'notice', `${job.name} schedule saved`))
    } catch (error) {
      redirect(res, withMessage('/settings?tab=tasks', 'err', error.message))
    }
  })

  router.post('/settings/jobs/:id/run', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot run a job')
    const job = getJob(params.id)
    if (!job) return redirect(res, withMessage('/settings?tab=tasks', 'err', 'Unknown job'))

    const result = await runJob(params.id, { actorId: actor.id })
    const message = result.ok
      ? `${job.name} finished${result.detail ? `: ${result.detail}` : ''}`
      : `${job.name} failed${result.detail || result.error ? `: ${result.detail || result.error}` : ''}`
    redirect(res, withMessage('/settings?tab=tasks', result.ok ? 'notice' : 'err', message))
  })

  router.post('/settings/cache/:id/flush', ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    let message

    if (params.id === 'images') {
      const result = clearCache()
      message = `Flushed ${result.removed} artwork image(s)`
    } else if (flushCache(params.id)) {
      message = 'Cache flushed'
    } else {
      return redirect(res, withMessage('/settings?tab=tasks', 'err', 'Unknown cache'))
    }

    store.recordAudit(actor.id, 'settings.cache_flushed', params.id)
    redirect(res, withMessage('/settings?tab=tasks', 'notice', message))
  })

  router.get('/settings/export', ({ req, res, url }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const includeSecrets = url.searchParams.get('secrets') === '1'
    const settings = store.getSettings()

    store.recordAudit(actor.id, 'settings.exported', includeSecrets ? 'including secrets' : 'secrets redacted')

    sendJson(
      res,
      200,
      {
        app: 'discovarr',
        version: BUILD_VERSION,
        exportedAt: new Date().toISOString(),
        settings: includeSecrets ? settings : redactSettings(settings),
      },
      { 'content-disposition': 'attachment; filename="discovarr-settings.json"' }
    )
  })

  router.post('/settings/import', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_SETTINGS, 'You cannot change settings')
    const body = await readBody(req)

    try {
      const result = importSettings([].concat(body.payload ?? '')[0])
      store.recordAudit(actor.id, 'settings.imported', `${result.applied} key(s)`)
      redirect(
        res,
        withMessage(
          '/settings?tab=tasks',
          'notice',
          `Imported ${result.applied} setting(s)${
            result.ignored.length ? ` · ignored ${result.ignored.length} unknown key(s)` : ''
          }`
        )
      )
    } catch (error) {
      failure(res, '/settings?tab=tasks', error)
    }
  })

  router.post('/settings/users', async ({ req, res }) => {
    const actor = requirePermission(req, Permission.MANAGE_USERS, 'You cannot manage users')
    const body = await readBody(req)

    try {
      const created = createUserByAdmin(
        {
          email: body.email,
          username: body.username,
          password: body.password,
          role: body.role,
          permissions: DEFAULT_USER_PERMISSIONS,
        },
        actor
      )
      redirect(res, withMessage('/settings?tab=users', 'notice', `Created user ${created.username}`))
    } catch (error) {
      failure(res, '/settings', error)
    }
  })

  router.post('/settings/users/:id', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_USERS, 'You cannot manage users')

    if (Number(params.id) === actor.id) {
      return redirect(res, withMessage('/settings?tab=users', 'err', 'Use the Account page to change your own details'))
    }

    const body = await readBody(req)

    try {
      const updated = updateUserByAdmin(
        Number(params.id),
        {
          role: body.role,
          permissions: body.role === Role.ADMIN ? ALL_PERMISSIONS : permissionsFromBody(body),
          quotaMovie: body.quotaMovie,
          quotaTv: body.quotaTv,
        },
        actor
      )
      redirect(res, withMessage('/settings?tab=users', 'notice', `Updated ${updated.username}`))
    } catch (error) {
      failure(res, '/settings', error)
    }
  })

  router.post('/settings/users/:id/delete', async ({ req, res, params }) => {
    const actor = requirePermission(req, Permission.MANAGE_USERS, 'You cannot manage users')

    try {
      const removed = deleteUserByAdmin(Number(params.id), actor)
      redirect(res, withMessage('/settings?tab=users', 'notice', `Deleted ${removed.username}`))
    } catch (error) {
      failure(res, '/settings?tab=users', error)
    }
  })
}

import { DEFAULT_USER_PERMISSIONS } from './constants.js'
