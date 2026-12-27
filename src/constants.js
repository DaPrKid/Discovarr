export const APP_VERSION = '2.4.0'

// Lifecycle values mirror the enums Seerr uses, so the API and database stay
// familiar to anyone coming from that codebase.
export const MediaType = Object.freeze({
  MOVIE: 'movie',
  TV: 'tv',
  // Books come from a Readarr library, not TMDB. Discovarr mirrors that shelf
  // and asks Readarr to monitor a missing book; it does not invent metadata.
  BOOK: 'book',
  AUDIOBOOK: 'audiobook',
})

export const MediaRequestStatus = Object.freeze({
  PENDING: 1,
  APPROVED: 2,
  DECLINED: 3,
  FAILED: 4,
  COMPLETED: 5,
})

export const REQUEST_STATUS_LABEL = Object.freeze({
  1: 'Pending',
  2: 'Approved',
  3: 'Declined',
  4: 'Failed',
  5: 'Completed',
})

export const MediaStatus = Object.freeze({
  UNKNOWN: 1,
  PENDING: 2,
  PROCESSING: 3,
  PARTIALLY_AVAILABLE: 4,
  AVAILABLE: 5,
  BLOCKLISTED: 6,
  DELETED: 7,
})

export const MEDIA_STATUS_LABEL = Object.freeze({
  1: 'Unknown',
  2: 'Requested',
  3: 'Processing',
  4: 'Partly available',
  5: 'Available',
  6: 'Blocklisted',
  7: 'Deleted',
})

export const Role = Object.freeze({
  ADMIN: 'admin',
  USER: 'user',
})

// Granular abilities, additive like Seerr's permission bitmask. Administrators
// implicitly hold every permission.
export const Permission = Object.freeze({
  REQUEST_MOVIE: 1,
  REQUEST_TV: 2,
  REQUEST_BOOK: 64,
  AUTO_APPROVE: 4,
  MANAGE_REQUESTS: 8,
  MANAGE_USERS: 16,
  MANAGE_SETTINGS: 32,
})

export const PERMISSION_LABELS = Object.freeze({
  [Permission.REQUEST_MOVIE]: 'Request movies',
  [Permission.REQUEST_TV]: 'Request series',
  [Permission.REQUEST_BOOK]: 'Request books',
  [Permission.AUTO_APPROVE]: 'Auto-approve own requests',
  [Permission.MANAGE_REQUESTS]: 'Approve and decline requests',
  [Permission.MANAGE_USERS]: 'Manage users',
  [Permission.MANAGE_SETTINGS]: 'Change settings',
})

export const DEFAULT_USER_PERMISSIONS =
  Permission.REQUEST_MOVIE | Permission.REQUEST_TV | Permission.REQUEST_BOOK
export const ALL_PERMISSIONS = Object.values(Permission).reduce((all, flag) => all | flag, 0)

// Every persisted setting must appear here: the store rejects unknown keys.
export const SETTING_DEFAULTS = Object.freeze({
  'app.name': 'Discovarr',
  // A failed dispatch is retried in the background this many times before the
  // request is left for an administrator with its error.
  'requests.maxAttempts': '3',

  'tmdb.apiKey': '',
  // Where-to-watch region for the title page (ISO 3166-1 alpha-2).
  'tmdb.region': 'US',
  // The streaming services this household subscribes to, as TMDB provider ids.
  // Ticked ones get a play button on the titles they carry.
  'tmdb.services': '',

  'services.sonarr.enabled': 'false',
  'services.sonarr.url': '',
  'services.sonarr.apiKey': '',
  'services.sonarr.rootFolder': '',
  'services.sonarr.qualityProfileId': '',
  'services.sonarr.qualityProfileName': '',
  // Legacy single default plus "id|name" extra profiles, still read so an
  // install from before named profiles keeps working.
  'services.sonarr.qualityProfiles': '',
  // Named profiles: JSON [{ name, profileId, profileName, rootFolder, isDefault }].
  'services.sonarr.profiles': '',
  'services.radarr.enabled': 'false',
  'services.radarr.url': '',
  'services.radarr.apiKey': '',
  'services.radarr.rootFolder': '',
  'services.radarr.qualityProfileId': '',
  'services.radarr.qualityProfileName': '',
  'services.radarr.qualityProfiles': '',
  'services.radarr.profiles': '',

  // Readarr holds the book shelf. Discovarr mirrors its /api/v1/book list and
  // monitors a book there on approval; it never writes its own book metadata.
  'services.readarr.enabled': 'false',
  'services.readarr.url': '',
  'services.readarr.apiKey': '',
  'services.readarr.rootFolder': '',
  'services.readarr.qualityProfileId': '',
  'services.readarr.qualityProfileName': '',
  'services.readarr.qualityProfiles': '',
  'services.readarr.profiles': '',

  // Shelfarr runs the book download itself. When it has a URL and an API
  // token, an approved book request becomes a Shelfarr request instead of a
  // Readarr monitor change; the Readarr settings above stay for servers that
  // accept writes.
  'services.shelfarr.enabled': 'false',
  'services.shelfarr.url': '',
  'services.shelfarr.apiKey': '',
  // Libraries selected for the library sync: Readarr root folders, or the
  // Shelfarr media types. Empty means every library.
  'services.readarr.libraries': '',
  'services.shelfarr.libraries': '',

  // The book catalogue without Readarr. A Google Books key fills the Books tab
  // with books and audiobooks; the audiobook half comes from Apple Books,
  // because the Google Books API does not list audiobook editions.
  'books.googleApiKey': '',
  // The app the single Books settings panel shows: 'readarr' or 'shelfarr'.
  'books.app': 'readarr',
  // Sending an available ebook to a Kindle email address. Each account keeps
  // one address on its user row; this shared list of { email, label, isDefault }
  // is the extra admin list in Settings → Books. The admin sees the shared
  // list and every account address, and can switch between them.
  'books.email.enabled': 'false',
  'books.email.recipients': '[]',
  // Send a book to the requester's own Kindle email as soon as the book
  // becomes available in the library sync.
  'books.email.auto': 'false',
  // Optional folder Discovarr can read. It maps Readarr's book paths when the
  // two containers see the book library under different mount points.
  'books.email.folder': '',

  'plex.enabled': 'false',
  'plex.url': '',
  'plex.token': '',
  // Signing in with a Plex account, and the id plex.tv knows this install by.
  // Off until an administrator turns it on: any Plex account completes that
  // flow, so it is an open sign-up rather than a private door.
  'plex.login': 'false',
  'plex.clientId': '',
  // Copy a Plex profile's watchlist into the local one the first time it signs in.
  'plex.importWatchlist': 'true',
  // Plex section keys selected for the library sync. Empty means every
  // movie and show library.
  'plex.libraries': '',

  // Discover choices: display language, the region and original languages
  // used for browsing, and the switches that hide titles from discover pages.
  'discover.displayLanguage': 'en',
  'discover.region': '',
  'discover.languages': '',
  'discover.hideAvailable': 'false',
  'discover.hideBlocklisted': 'false',
  'discover.hideRequested': 'false',

  // Blocklist scanning by keyword tag.
  'blocklist.region': '',
  'blocklist.languages': '',
  'blocklist.tags': '',
  'blocklist.limitPerTag': '50',

  // Job schedules and last runs, stored as one JSON object keyed by job id.
  'jobs.config': '{}',

  'sync.intervalMinutes': '30',

  // Artwork cache limits, applied on a schedule and on demand. 0 disables
  // either rule, so the cache can grow unbounded if that is what you want.
  'cache.maxMb': '500',
  'cache.maxAgeDays': '60',

  'notifications.webhookUrl': '',

  'smtp.enabled': 'false',
  'smtp.host': '',
  'smtp.port': '587',
  // 'starttls' (587), 'ssl' (465) or 'none' for a relay on the same host.
  'smtp.security': 'starttls',
  'smtp.user': '',
  'smtp.password': '',
  'smtp.from': '',
  'smtp.fromName': 'Discovarr',
  // Off only for a relay on the same network with a self-signed certificate.
  'smtp.verifyTls': 'true',
  'notifications.onRequest': 'true',
  'notifications.onApproval': 'true',
  'notifications.onAvailable': 'true',
  // A dispatch that failed: its own switch, so muting it keeps approvals on.
  'notifications.onFailure': 'true',

  // Snapshots of the database itself, written next to it. Daily, a week of
  // them, plus any taken by hand; 0 for the interval switches them off.
  'backup.intervalDays': '7',
  'backup.keep': '7',
  // When the last automatic snapshot was written, in ISO form. Empty until the
  // first one, which is also what makes a fresh install wait for the timer
  // rather than back up during its first request.
  'backup.lastRun': '',
})

export const ACTIVE_REQUEST_STATUSES = Object.freeze([
  MediaRequestStatus.PENDING,
  MediaRequestStatus.APPROVED,
])

// Long enough that a leaked hash is not worth a wordlist. NIST's floor.
export const MIN_PASSWORD_LENGTH = 8

// Calendar clients can only pass a credential in the URL, so a feed token is
// scoped to /calendar.ics: a leaked subscription link is not an account key.
// A TV token is for a device that keeps its credential in plain storage: it
// browses and files requests, but cannot change the account it belongs to.
export const TokenScope = Object.freeze({
  API: 'api',
  CALENDAR: 'calendar',
  TV: 'tv',
})

// Scopes that sign a request in as its user over the normal API. A calendar
// token is deliberately absent: it only ever opens the feed.
export const API_TOKEN_SCOPES = Object.freeze([TokenScope.API, TokenScope.TV])
