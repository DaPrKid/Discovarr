import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { config } from './config.js'
import {
  ALL_PERMISSIONS,
  DEFAULT_USER_PERMISSIONS,
  MediaRequestStatus,
  MediaStatus,
  MediaType,
  Role,
  SETTING_DEFAULTS,
} from './constants.js'
import { hashPassword } from './passwords.js'

mkdirSync(dirname(config.databaseFile), { recursive: true })

export const db = new DatabaseSync(config.databaseFile)
db.exec('PRAGMA journal_mode = WAL;')
db.exec('PRAGMA foreign_keys = ON;')

// Read before the schema below creates anything: a brand-new file is set up in
// one go rather than walked through every migration, and says so in the log.
const freshDatabase = !db
  .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'users'")
  .get()

/**
 * Runs a group of statements as one unit. node:sqlite ships no transaction
 * helper, so multi-step writes could stop halfway and leave a title flagged
 * "processing" with no request behind it. A nested call joins the outer
 * transaction instead of failing on a second BEGIN.
 */
let transactionDepth = 0

export function withTransaction(work) {
  if (transactionDepth > 0) return work()

  db.exec('BEGIN IMMEDIATE')
  transactionDepth += 1

  try {
    const result = work()
    if (result && typeof result.then === 'function') {
      throw new Error('withTransaction() must not wrap an async function')
    }
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // SQLite may already have rolled back; the original error is the useful one.
    }
    throw error
  } finally {
    transactionDepth -= 1
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tmdb_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    title TEXT NOT NULL,
    overview TEXT NOT NULL DEFAULT '',
    release_date TEXT,
    genres TEXT NOT NULL DEFAULT '[]',
    runtime INTEGER,
    seasons_count INTEGER,
    status INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE (tmdb_id, media_type)
  );

  CREATE TABLE IF NOT EXISTS seasons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media (id) ON DELETE CASCADE,
    season_number INTEGER NOT NULL,
    name TEXT NOT NULL,
    episode_count INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 1,
    UNIQUE (media_id, season_number)
  );

  CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media (id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    status INTEGER NOT NULL DEFAULT 1,
    seasons TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_requests_media ON requests (media_id);
  CREATE INDEX IF NOT EXISTS idx_requests_user ON requests (user_id);
  CREATE INDEX IF NOT EXISTS idx_seasons_media ON seasons (media_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log (created_at);
`)

function columnNames(table, schema = 'main') {
  return db
    .prepare(`PRAGMA ${schema}.table_info(${table})`)
    .all()
    .map((row) => row.name)
}

/** Adding a column only when an older database is missing it. */
function ensureColumn(table, column, definition) {
  if (!columnNames(table).includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    href TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id);

  CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL DEFAULT 'api',
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE IF NOT EXISTS watchlist (
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    tmdb_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    title TEXT NOT NULL,
    poster_path TEXT,
    release_date TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, tmdb_id, media_type)
  );

  /* One row per browser or installed app that asked for push. The endpoint is
     the whole capability to reach that device, so it is treated as a secret. */
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    failures INTEGER NOT NULL DEFAULT 0
  );

  /* The VAPID key pair. Kept out of the settings table on purpose: that table
     is rendered on the settings page and returned by the settings API. */
  CREATE TABLE IF NOT EXISTS push_keys (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions (user_id);
`)

// ---------------------------------------------------------------------------
// Schema migrations
// ---------------------------------------------------------------------------

/**
 * The database carries its own schema number, so an install knows which steps
 * it still needs rather than re-deriving that from a pile of column probes.
 * Every step below also runs on a database from before this scheme existed
 * (which reads as version 0) and is written to be safe to re-run, because those
 * installs already hold most of these columns.
 */
export const SCHEMA_VERSION = 13

const MIGRATIONS = [
  [
    1,
    'artwork and sync columns',
    () => {
      ensureColumn('media', 'poster_path', 'TEXT')
      ensureColumn('media', 'backdrop_path', 'TEXT')
      ensureColumn('media', 'external_id', 'INTEGER')
      ensureColumn('media', 'synced_at', 'TEXT')
    },
  ],
  [
    2,
    'user permissions and quotas',
    () => {
      ensureColumn('users', 'permissions', 'INTEGER NOT NULL DEFAULT 0')
      ensureColumn('users', 'quota_movie', 'INTEGER NOT NULL DEFAULT 0')
      ensureColumn('users', 'quota_tv', 'INTEGER NOT NULL DEFAULT 0')
    },
  ],
  [
    3,
    'request profiles and retry bookkeeping',
    () => {
      // The quality profile a request was filed with, so a dispatch honours the
      // choice made on the request form instead of always using the default.
      ensureColumn('requests', 'quality_profile_id', 'INTEGER')
      ensureColumn('requests', 'quality_profile_name', 'TEXT')
      // How many dispatches have failed and when the next attempt is due.
      ensureColumn('requests', 'attempts', 'INTEGER NOT NULL DEFAULT 0')
      ensureColumn('requests', 'next_retry_at', 'TEXT')
      // The queue finds due retries by these two columns, so the index is
      // created here, after the column it needs exists.
      db.exec('CREATE INDEX IF NOT EXISTS idx_requests_retry ON requests (status, next_retry_at)')
    },
  ],
  [
    4,
    'user notification choices and Plex identity',
    () => {
      // Whether to also send email, and which events matter (1 approved,
      // 2 declined, 4 available).
      ensureColumn('users', 'notify_email', 'INTEGER NOT NULL DEFAULT 0')
      ensureColumn('users', 'notify_events', 'INTEGER NOT NULL DEFAULT 7')
      // The plex.tv account a sign-in is tied to, so later sign-ins reopen the
      // same Discovarr account instead of making another one.
      ensureColumn('users', 'plex_id', 'TEXT')
    },
  ],
  [
    5,
    'theme on the account',
    () => {
      // Kept on the account so every device paints the same theme instead of
      // each browser remembering its own.
      ensureColumn('users', 'theme', 'TEXT')
    },
  ],
  [
    6,
    'token scope',
    () => {
      // Tokens created before calendar feeds were scoped authenticate the API,
      // so the column starts at 'api' and older installs keep working.
      ensureColumn('api_tokens', 'scope', "TEXT NOT NULL DEFAULT 'api'")
    },
  ],
  [
    7,
    'book author',
    () => {
      // A book card and the Books filter rail name the author, which no film or
      // series has. Older rows keep the empty default.
      ensureColumn('media', 'author', "TEXT NOT NULL DEFAULT ''")
    },
  ],
  [
    8,
    'catalogue id',
    () => {
      // The Google Books volume id or the Apple Books collection id. It is the
      // link back to the book itself, which a hashed numeric id cannot carry.
      ensureColumn('media', 'catalog_id', "TEXT NOT NULL DEFAULT ''")
    },
  ],
  [
    9,
    'book details',
    () => {
      // A book page names its publisher and how many pages it has; films and
      // series have neither, so the columns start empty.
      ensureColumn('media', 'publisher', "TEXT NOT NULL DEFAULT ''")
      ensureColumn('media', 'page_count', 'INTEGER')
    },
  ],
  [
    10,
    'Kindle send history',
    () => {
      // One row per Send to Kindle attempt. The book page and the Books
      // settings tab read the latest state from here, and a failed row can be
      // retried after the user has fixed the cause.
      db.exec(`
        CREATE TABLE IF NOT EXISTS kindle_sends (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER,
          media_id INTEGER,
          title TEXT NOT NULL,
          recipient TEXT NOT NULL,
          filename TEXT NOT NULL DEFAULT '',
          size INTEGER NOT NULL DEFAULT 0,
          format TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          error TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_kindle_sends_media ON kindle_sends (media_id);
        CREATE INDEX IF NOT EXISTS idx_kindle_sends_created ON kindle_sends (created_at);
      `)
    },
  ],
  [
    11,
    'account Kindle email',
    () => {
      // Each account keeps one Kindle address for Send to Kindle. The admin
      // sees every account's address and can pick between them.
      ensureColumn('users', 'kindle_email', "TEXT NOT NULL DEFAULT ''")
    },
  ],
  [
    12,
    'followed authors and actors',
    () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS follows (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          follow_key TEXT NOT NULL,
          name TEXT NOT NULL,
          image_path TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          UNIQUE (user_id, kind, follow_key)
        );
        CREATE INDEX IF NOT EXISTS idx_follows_kind_key ON follows (kind, follow_key);
        CREATE TABLE IF NOT EXISTS follow_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          follow_id INTEGER NOT NULL REFERENCES follows (id) ON DELETE CASCADE,
          item_key TEXT NOT NULL,
          title TEXT NOT NULL,
          href TEXT NOT NULL DEFAULT '',
          release_date TEXT NOT NULL DEFAULT '',
          media_type TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          UNIQUE (follow_id, item_key)
        );
      `)
    },
  ],
  [
    13,
    'follow options, daily email digest and follow email mode',
    () => {
      // Per-follow choices: notify only for upcoming/new items or for all new
      // finds, and optionally request the title automatically while it is new.
      ensureColumn('follows', 'mode', "TEXT NOT NULL DEFAULT 'upcoming'")
      ensureColumn('follows', 'auto_request', 'INTEGER NOT NULL DEFAULT 0')
      ensureColumn('follows', 'last_checked_at', "TEXT NOT NULL DEFAULT ''")
      // 'instant' mails each new item; 'daily' holds them for the daily digest.
      ensureColumn('users', 'notify_follow_mode', "TEXT NOT NULL DEFAULT 'instant'")
      db.exec(`
        CREATE TABLE IF NOT EXISTS follow_digest (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          href TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_follow_digest_user ON follow_digest (user_id);
      `)
    },
  ],
]

export function schemaVersion() {
  return Number(db.prepare('PRAGMA user_version').get().user_version ?? 0)
}

function applyMigrations() {
  const current = schemaVersion()

  if (current > SCHEMA_VERSION) {
    console.warn(
      `[discovarr] this database is schema ${current} but this version of Discovarr only knows ${SCHEMA_VERSION}; upgrade the app instead of running it against a newer database`
    )
    return
  }

  if (current === SCHEMA_VERSION) return

  // Every step that is still missing runs in one transaction with the version
  // bump, so a crash halfway leaves the database exactly where it started and
  // the next start tries again.
  withTransaction(() => {
    for (const [version, , up] of MIGRATIONS) {
      if (version > current) up()
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  })

  console.log(
    freshDatabase
      ? `[discovarr] created database schema ${SCHEMA_VERSION}`
      : `[discovarr] migrated database from schema ${current} to ${SCHEMA_VERSION}`
  )
}

applyMigrations()


// Usernames identify an account on the sign-in form, so they are unique
// regardless of case. Older databases may hold duplicates, which makes the
// index impossible; that is logged rather than fatal.
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users (username COLLATE NOCASE)')
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_plex ON users (plex_id)')
} catch {
  console.warn('[discovarr] duplicate usernames exist, so the unique username index was skipped')
}

const timestamp = () => new Date().toISOString()

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

function mapUser(row) {
  if (!row) return null
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    role: row.role,
    permissions: row.permissions ?? 0,
    quotaMovie: row.quota_movie ?? 0,
    quotaTv: row.quota_tv ?? 0,
    notifyEmail: row.notify_email === 1,
    notifyEvents: row.notify_events ?? 7,
    notifyFollowMode: row.notify_follow_mode ?? 'instant',
    kindleEmail: row.kindle_email ?? '',
    plexId: row.plex_id ?? null,
    theme: row.theme ?? null,
    createdAt: row.created_at,
    passwordHash: row.password_hash,
  }
}

export function countUsers() {
  return db.prepare('SELECT COUNT(*) AS count FROM users').get().count
}

export function findUserByEmail(email) {
  return mapUser(db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(String(email)))
}

export function findUserByUsername(username) {
  return mapUser(db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(String(username).trim()))
}

/** Sign-in lookup: the username or the email address both identify an account. */
export function findUserByLogin(identifier) {
  const value = String(identifier ?? '').trim()
  if (!value) return null

  return mapUser(
    db
      .prepare('SELECT * FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)')
      .get(value, value)
  )
}

export function findUserById(id) {
  return mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)))
}

export function findUserByPlexId(plexId) {
  const value = String(plexId ?? '').trim()
  if (!value) return null
  return mapUser(db.prepare('SELECT * FROM users WHERE plex_id = ?').get(value))
}

export function linkUserPlex(id, plexId) {
  db.prepare('UPDATE users SET plex_id = ? WHERE id = ?').run(String(plexId ?? ''), Number(id))
  return findUserById(id)
}

export function listUsers() {
  return db.prepare('SELECT * FROM users ORDER BY username').all().map(mapUser)
}

export function createUser({ email, username, password, role = Role.USER, permissions = DEFAULT_USER_PERMISSIONS }) {
  const info = db
    .prepare(
      'INSERT INTO users (email, username, password_hash, role, created_at, permissions) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(String(email).toLowerCase(), username, hashPassword(password), role, timestamp(), permissions)

  return findUserById(Number(info.lastInsertRowid))
}

export function updateUser(id, { role, permissions, quotaMovie, quotaTv }) {
  db.prepare('UPDATE users SET role = ?, permissions = ?, quota_movie = ?, quota_tv = ? WHERE id = ?').run(
    role,
    Number(permissions) || 0,
    Number(quotaMovie) || 0,
    Number(quotaTv) || 0,
    Number(id)
  )
  return findUserById(id)
}

export function updateUserNotifications(id, { notifyEmail = false, notifyEvents = 7, followMode = 'instant' } = {}) {
  db.prepare('UPDATE users SET notify_email = ?, notify_events = ?, notify_follow_mode = ? WHERE id = ?').run(
    notifyEmail ? 1 : 0,
    Number(notifyEvents) || 0,
    followMode === 'daily' ? 'daily' : 'instant',
    Number(id)
  )
  return findUserById(id)
}

/** The one Kindle address saved on an account; '' removes it. */
export function updateUserKindleEmail(id, email) {
  db.prepare('UPDATE users SET kindle_email = ? WHERE id = ?').run(String(email ?? '').trim().toLowerCase(), Number(id))
  return findUserById(id)
}

/** The theme a person chose; null means they have never picked one. */
export function updateUserTheme(id, theme) {
  const value = theme ? String(theme) : null
  db.prepare('UPDATE users SET theme = ? WHERE id = ?').run(value, Number(id))
  return findUserById(id)
}

export function updateUserPassword(id, password) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), Number(id))
}

/** Removes an account. Sessions, requests, tokens and watchlist follow by cascade. */
export function deleteUser(id) {
  db.prepare('DELETE FROM users WHERE id = ?').run(Number(id))
}

// ---------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------

function mapMedia(row) {
  if (!row) return null
  return {
    id: row.id,
    tmdbId: row.tmdb_id,
    mediaType: row.media_type,
    title: row.title,
    overview: row.overview,
    author: row.author ?? '',
    publisher: row.publisher ?? '',
    pageCount: row.page_count ?? null,
    releaseDate: row.release_date,
    genres: JSON.parse(row.genres ?? '[]'),
    runtime: row.runtime,
    seasonsCount: row.seasons_count,
    status: row.status,
    posterPath: row.poster_path ?? null,
    backdropPath: row.backdrop_path ?? null,
    externalId: row.external_id ?? null,
    catalogId: row.catalog_id ?? '',
    syncedAt: row.synced_at ?? null,
    activeRequests: row.active_requests ?? 0,
    myActiveRequests: row.my_active_requests ?? 0,
  }
}

function mediaFilterClauses(type, query, params) {
  const clauses = []

  // Every known type filters; only "all" (or an unknown value turned into
  // "all" by the caller) lists the whole shelf.
  if (
    type === MediaType.MOVIE ||
    type === MediaType.TV ||
    type === MediaType.BOOK ||
    type === MediaType.AUDIOBOOK
  ) {
    clauses.push('m.media_type = ?')
    params.push(type)
  }

  if (query) {
    clauses.push('(lower(m.title) LIKE ? OR lower(m.overview) LIKE ? OR lower(m.author) LIKE ?)')
    const like = `%${String(query).toLowerCase()}%`
    params.push(like, like, like)
  }

  return clauses
}

/** How many titles the same filters match, so a page can report a real total. */
export function countMedia({ type = 'all', query = '' } = {}) {
  const params = []
  const clauses = mediaFilterClauses(type, query, params)

  return Number(
    db
      .prepare(`SELECT COUNT(*) AS count FROM media m${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`)
      .get(...params).count
  )
}

export function listMedia({ type = 'all', query = '', userId = null, limit = null, offset = 0 } = {}) {
  const params = [userId ?? -1]
  const clauses = mediaFilterClauses(type, query, params)
  const window = limit === null ? '' : 'LIMIT ? OFFSET ?'
  if (limit !== null) params.push(Number(limit), Math.max(0, Number(offset) || 0))

  const rows = db
    .prepare(
      `SELECT m.*,
        (SELECT COUNT(*) FROM requests r WHERE r.media_id = m.id AND r.status IN (1, 2)) AS active_requests,
        (SELECT COUNT(*) FROM requests r WHERE r.media_id = m.id AND r.status IN (1, 2) AND r.user_id = ?) AS my_active_requests
      FROM media m
      ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      ORDER BY m.release_date DESC, m.title ASC
      ${window}`
    )
    .all(...params)

  return rows.map(mapMedia)
}

/** Rows for a known set of catalogue ids, used by identifier searches. */
export function listMediaByTmdbIds(tmdbIds, { type = 'all', userId = null, limit = null, offset = 0 } = {}) {
  const ids = [...new Set([].concat(tmdbIds ?? []).map(Number).filter((id) => Number.isFinite(id)))]
  if (!ids.length) return []
  const params = [userId ?? -1]
  const typeClause = [
    MediaType.MOVIE,
    MediaType.TV,
    MediaType.BOOK,
    MediaType.AUDIOBOOK,
  ].includes(type)
    ? ' AND m.media_type = ?'
    : ''
  // The ids placeholder comes before the media_type clause in the SQL text.
  params.push(...ids)
  if (typeClause) params.push(type)
  const window = limit === null ? '' : 'LIMIT ? OFFSET ?'
  if (limit !== null) params.push(Number(limit), Math.max(0, Number(offset) || 0))

  return db
    .prepare(
      `SELECT m.*,
        (SELECT COUNT(*) FROM requests r WHERE r.media_id = m.id AND r.status IN (1, 2)) AS active_requests,
        (SELECT COUNT(*) FROM requests r WHERE r.media_id = m.id AND r.status IN (1, 2) AND r.user_id = ?) AS my_active_requests
      FROM media m
      WHERE m.tmdb_id IN (${ids.map(() => '?').join(',')})${typeClause}
      ORDER BY m.release_date DESC, m.title ASC
      ${window}`
    )
    .all(...params)
    .map(mapMedia)
}

// Request counts travel with the row so a title that already has an active
// request shows as requested on cards, not only on its own page.
const MEDIA_WITH_REQUESTS = `SELECT m.*,
  (SELECT COUNT(*) FROM requests r WHERE r.media_id = m.id AND r.status IN (1, 2)) AS active_requests,
  (SELECT COUNT(*) FROM requests r WHERE r.media_id = m.id AND r.status IN (1, 2) AND r.user_id = ?) AS my_active_requests
  FROM media m`

export function getMedia(id) {
  return mapMedia(db.prepare(`${MEDIA_WITH_REQUESTS} WHERE m.id = ?`).get(-1, Number(id)))
}

export function getMediaByTmdb(tmdbId, mediaType) {
  return mapMedia(
    db.prepare(`${MEDIA_WITH_REQUESTS} WHERE m.tmdb_id = ? AND m.media_type = ?`).get(-1, Number(tmdbId), mediaType)
  )
}

/** The row a download service was told about, by the id it answered with. */
export function getMediaByExternalId(externalId, mediaType) {
  if (externalId === null || externalId === undefined || externalId === '') return null
  return mapMedia(
    db
      .prepare(`${MEDIA_WITH_REQUESTS} WHERE m.external_id = ? AND m.media_type = ?`)
      .get(-1, Number(externalId), mediaType)
  )
}

export function setMediaStatus(id, status) {
  // The changed-row count lets a caller tell a real status change from a row
  // that already held that status, so a repeated job does not count it again.
  return db.prepare('UPDATE media SET status = ? WHERE id = ?').run(status, Number(id)).changes
}

/** Fills artwork on a title that was seeded or imported without it. */
export function setMediaArtwork(id, posterPath, backdropPath = null) {
  db.prepare(
    'UPDATE media SET poster_path = ?, backdrop_path = COALESCE(?, backdrop_path) WHERE id = ?'
  ).run(posterPath ?? null, backdropPath ?? null, Number(id))
}

export function setMediaExternalId(id, externalId) {
  db.prepare('UPDATE media SET external_id = ? WHERE id = ?').run(externalId ?? null, Number(id))
}

export function setMediaSyncedAt(id, value = timestamp()) {
  db.prepare('UPDATE media SET synced_at = ? WHERE id = ?').run(value, Number(id))
}

export function listSeasons(mediaId) {
  return db
    .prepare('SELECT * FROM seasons WHERE media_id = ? ORDER BY season_number ASC')
    .all(Number(mediaId))
    .map((row) => ({
      id: row.id,
      mediaId: row.media_id,
      seasonNumber: row.season_number,
      name: row.name,
      episodeCount: row.episode_count,
      status: row.status,
    }))
}

export function setSeasonStatus(mediaId, seasonNumber, status) {
  db.prepare('UPDATE seasons SET status = ? WHERE media_id = ? AND season_number = ?').run(
    status,
    Number(mediaId),
    Number(seasonNumber)
  )
}

/** Inserts or refreshes a title from TMDB metadata. */
export function upsertTmdbMedia(item) {
  const existing = db
    .prepare('SELECT id FROM media WHERE tmdb_id = ? AND media_type = ?')
    .get(Number(item.tmdbId), item.mediaType)

  let mediaId

  if (existing) {
    mediaId = existing.id
    db.prepare(
      `UPDATE media SET title = ?, overview = ?, release_date = ?, genres = ?, author = ?, publisher = ?,
        page_count = ?, runtime = ?, seasons_count = ?, poster_path = ?, backdrop_path = ?, catalog_id = ? WHERE id = ?`
    ).run(
      item.title,
      item.overview ?? '',
      item.releaseDate ?? null,
      JSON.stringify(item.genres ?? []),
      item.author ?? '',
      item.publisher ?? '',
      item.pageCount ?? null,
      item.runtime ?? null,
      item.seasonsCount ?? null,
      item.posterPath ?? null,
      item.backdropPath ?? null,
      item.catalogId ?? '',
      mediaId
    )
  } else {
    const info = db
      .prepare(
        `INSERT INTO media (tmdb_id, media_type, title, overview, release_date, genres, author, publisher, page_count,
          runtime, seasons_count, status, created_at, poster_path, backdrop_path, catalog_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        Number(item.tmdbId),
        item.mediaType,
        item.title,
        item.overview ?? '',
        item.releaseDate ?? null,
        JSON.stringify(item.genres ?? []),
        item.author ?? '',
        item.publisher ?? '',
        item.pageCount ?? null,
        item.runtime ?? null,
        item.seasonsCount ?? null,
        MediaStatus.UNKNOWN,
        timestamp(),
        item.posterPath ?? null,
        item.backdropPath ?? null,
        item.catalogId ?? ''
      )

    mediaId = Number(info.lastInsertRowid)
  }

  for (const season of item.seasons ?? []) {
    db.prepare(
      'INSERT OR IGNORE INTO seasons (media_id, season_number, name, episode_count, status) VALUES (?, ?, ?, ?, ?)'
    ).run(
      mediaId,
      season.seasonNumber,
      season.name ?? `Season ${season.seasonNumber}`,
      season.episodeCount ?? 0,
      MediaStatus.UNKNOWN
    )
  }

  return getMedia(mediaId)
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

function mapRequest(row) {
  if (!row) return null
  return {
    id: row.id,
    mediaId: row.media_id,
    userId: row.user_id,
    status: row.status,
    seasons: row.seasons ? JSON.parse(row.seasons) : null,
    note: row.note,
    qualityProfileId: row.quality_profile_id ?? null,
    qualityProfileName: row.quality_profile_name ?? null,
    attempts: row.attempts ?? 0,
    nextRetryAt: row.next_retry_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    media: row.title
      ? {
          id: row.media_id,
          title: row.title,
          mediaType: row.media_type,
          status: row.media_status,
          tmdbId: row.tmdb_id,
          releaseDate: row.release_date,
          posterPath: row.poster_path ?? null,
        }
      : undefined,
    requester: row.requester_username
      ? { id: row.user_id, username: row.requester_username, email: row.requester_email }
      : undefined,
  }
}

const REQUEST_SELECT = `
  SELECT r.*,
    m.title, m.media_type, m.status AS media_status, m.tmdb_id, m.release_date, m.poster_path,
    u.username AS requester_username, u.email AS requester_email
  FROM requests r
  JOIN media m ON m.id = r.media_id
  JOIN users u ON u.id = r.user_id
`

function requestFilters({ userId = null, statuses = null }) {
  const clauses = []
  const params = []

  if (userId !== null) {
    clauses.push('r.user_id = ?')
    params.push(Number(userId))
  }

  if (statuses?.length) {
    clauses.push(`r.status IN (${statuses.map(() => '?').join(', ')})`)
    params.push(...statuses)
  }

  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

export function listRequests({ userId = null, statuses = null, take = null, offset = 0 } = {}) {
  const { where, params } = requestFilters({ userId, statuses })
  const limit = take === null ? '' : 'LIMIT ? OFFSET ?'
  const args = take === null ? params : [...params, Number(take), Number(offset) || 0]

  return db
    .prepare(`${REQUEST_SELECT} ${where} ORDER BY r.created_at DESC ${limit}`)
    .all(...args)
    .map(mapRequest)
}

export function countRequests({ userId = null, statuses = null } = {}) {
  const { where, params } = requestFilters({ userId, statuses })
  return db
    .prepare(
      `SELECT COUNT(*) AS count FROM requests r
      JOIN media m ON m.id = r.media_id
      ${where}`
    )
    .get(...params).count
}

export function countMonthlyRequests(userId, mediaType, sinceIso) {
  return db
    .prepare(
      `SELECT COUNT(*) AS count FROM requests r
      JOIN media m ON m.id = r.media_id
      WHERE r.user_id = ? AND m.media_type = ? AND r.created_at >= ?`
    )
    .get(Number(userId), mediaType, sinceIso).count
}

export function listRequestsForMedia(mediaId) {
  return db
    .prepare(`${REQUEST_SELECT} WHERE r.media_id = ? ORDER BY r.created_at DESC`)
    .all(Number(mediaId))
    .map(mapRequest)
}

/** Keys "mediaType:tmdbId" for titles with an open request (pending or approved). */
export function listRequestedMediaKeys() {
  const rows = db
    .prepare(
      `SELECT DISTINCT m.media_type, m.tmdb_id
       FROM requests r JOIN media m ON m.id = r.media_id
       WHERE r.status IN (?, ?)`
    )
    .all(MediaRequestStatus.PENDING, MediaRequestStatus.APPROVED)

  return new Set(rows.map((row) => `${row.media_type}:${row.tmdb_id}`))
}

export function getRequestById(id) {
  return mapRequest(db.prepare(`${REQUEST_SELECT} WHERE r.id = ?`).get(Number(id)))
}

/**
 * A dispatch that has run out of attempts leaves its title flagged processing
 * with nothing behind it. This puts the row back, but only when no other
 * request is still working on the same title.
 */
export function resetMediaStatusIfIdle(mediaId, status = MediaStatus.UNKNOWN) {
  const busy = Number(
    db
      .prepare('SELECT COUNT(*) AS count FROM requests WHERE media_id = ? AND status IN (1, 2)')
      .get(Number(mediaId)).count
  )

  if (busy > 0) return false

  db.prepare('UPDATE media SET status = ? WHERE id = ?').run(Number(status), Number(mediaId))
  return true
}

export function findActiveRequest(mediaId, userId) {
  return mapRequest(
    db
      .prepare(
        `${REQUEST_SELECT}
        WHERE r.media_id = ? AND r.user_id = ? AND r.status IN (?, ?)
        ORDER BY r.created_at DESC`
      )
      .get(Number(mediaId), Number(userId), MediaRequestStatus.PENDING, MediaRequestStatus.APPROVED)
  )
}

export function createRequest({
  mediaId,
  userId,
  status,
  seasons,
  qualityProfileId = null,
  qualityProfileName = null,
}) {
  const now = timestamp()
  const info = db
    .prepare(
      'INSERT INTO requests (media_id, user_id, status, seasons, quality_profile_id, quality_profile_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      Number(mediaId),
      Number(userId),
      status,
      seasons ? JSON.stringify(seasons) : null,
      qualityProfileId === null ? null : Number(qualityProfileId),
      qualityProfileName,
      now,
      now
    )

  return getRequestById(Number(info.lastInsertRowid))
}

export function setRequestRetry(id, { attempts = 0, nextRetryAt = null } = {}) {
  db.prepare('UPDATE requests SET attempts = ?, next_retry_at = ?, updated_at = ? WHERE id = ?').run(
    Number(attempts) || 0,
    nextRetryAt,
    timestamp(),
    Number(id)
  )
}

/** Failed requests whose next automatic attempt is due. */
export function listFailedForRetry(now = timestamp(), limit = 20) {
  return db
    .prepare(
      `${REQUEST_SELECT}
      WHERE r.status = ? AND (r.next_retry_at IS NULL OR r.next_retry_at <= ?)
      ORDER BY r.next_retry_at IS NOT NULL, r.next_retry_at ASC
      LIMIT ?`
    )
    .all(MediaRequestStatus.FAILED, now, Number(limit))
    .map(mapRequest)
}

// ---------------------------------------------------------------------------
// API tokens
// ---------------------------------------------------------------------------

/** Tokens are stored as a SHA-256 hash, so the database never holds a usable one. */
export function createApiToken({ userId, name, prefix, tokenHash, scope = 'api' }) {
  const info = db
    .prepare(
      'INSERT INTO api_tokens (user_id, name, prefix, token_hash, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(Number(userId), name, prefix, tokenHash, String(scope), timestamp())

  return Number(info.lastInsertRowid)
}

export function listApiTokens(userId) {
  return db
    .prepare('SELECT id, name, prefix, scope, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC')
    .all(Number(userId))
    .map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      scope: row.scope,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    }))
}

export function findApiToken(tokenHash) {
  return (
    db.prepare('SELECT id, user_id, scope FROM api_tokens WHERE token_hash = ?').get(String(tokenHash)) ?? null
  )
}

export function touchApiToken(id) {
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(timestamp(), Number(id))
}

export function deleteApiToken(id, userId) {
  return Number(db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(Number(id), Number(userId)).changes)
}

// ---------------------------------------------------------------------------
// Watchlist
// ---------------------------------------------------------------------------

function mapWatchlist(row) {
  return {
    tmdbId: row.tmdb_id,
    mediaType: row.media_type,
    title: row.title,
    posterPath: row.poster_path ?? null,
    releaseDate: row.release_date,
    createdAt: row.created_at,
    local: row.media_id ? { id: row.media_id, status: row.media_status } : null,
  }
}

/** Watchlist rows carry the local media id when the title is already known. */
export function listWatchlist(userId) {
  return db
    .prepare(
      `SELECT w.*, m.id AS media_id, m.status AS media_status
      FROM watchlist w
      LEFT JOIN media m ON m.tmdb_id = w.tmdb_id AND m.media_type = w.media_type
      WHERE w.user_id = ?
      ORDER BY w.created_at DESC`
    )
    .all(Number(userId))
    .map(mapWatchlist)
}

export function isWatched(userId, tmdbId, mediaType) {
  if (!userId) return false
  return Boolean(
    db
      .prepare('SELECT 1 AS present FROM watchlist WHERE user_id = ? AND tmdb_id = ? AND media_type = ?')
      .get(Number(userId), Number(tmdbId), mediaType)
  )
}

/** Adds the title, or removes it when it is already saved. */
export function toggleWatchlist(userId, { tmdbId, mediaType, title, posterPath = null, releaseDate = null }) {
  if (isWatched(userId, tmdbId, mediaType)) {
    db.prepare('DELETE FROM watchlist WHERE user_id = ? AND tmdb_id = ? AND media_type = ?').run(
      Number(userId),
      Number(tmdbId),
      mediaType
    )
    return { added: false }
  }

  db.prepare(
    'INSERT INTO watchlist (user_id, tmdb_id, media_type, title, poster_path, release_date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(Number(userId), Number(tmdbId), mediaType, title, posterPath, releaseDate, timestamp())

  return { added: true }
}

export function removeFromWatchlist(userId, tmdbId, mediaType) {
  db.prepare('DELETE FROM watchlist WHERE user_id = ? AND tmdb_id = ? AND media_type = ?').run(
    Number(userId),
    Number(tmdbId),
    mediaType
  )
}

// ---------------------------------------------------------------------------
// Followed authors and actors
// ---------------------------------------------------------------------------

function mapFollow(row) {
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    key: row.follow_key,
    name: row.name,
    imagePath: row.image_path ?? '',
    mode: row.mode === 'all' ? 'all' : 'upcoming',
    autoRequest: row.auto_request === 1,
    lastCheckedAt: row.last_checked_at ?? '',
    createdAt: row.created_at,
  }
}

function mapFollowItem(row) {
  if (!row) return null
  return {
    id: row.id,
    followId: row.follow_id,
    key: row.item_key,
    title: row.title,
    href: row.href ?? '',
    releaseDate: row.release_date ?? '',
    mediaType: row.media_type ?? '',
    createdAt: row.created_at,
  }
}

export function listFollows() {
  return db.prepare('SELECT * FROM follows ORDER BY id ASC').all().map(mapFollow)
}

export function listFollowsForUser(userId) {
  return db
    .prepare('SELECT * FROM follows WHERE user_id = ? ORDER BY created_at DESC, id DESC')
    .all(Number(userId))
    .map(mapFollow)
}

export function findFollow(userId, kind, key) {
  return mapFollow(
    db
      .prepare('SELECT * FROM follows WHERE user_id = ? AND kind = ? AND follow_key = ?')
      .get(Number(userId), String(kind), String(key))
  )
}

export function createFollow({ userId, kind, key, name, imagePath = '', mode = 'upcoming', autoRequest = false }) {
  db.prepare(
    `INSERT INTO follows (user_id, kind, follow_key, name, image_path, mode, auto_request, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    Number(userId),
    String(kind),
    String(key),
    String(name),
    String(imagePath ?? ''),
    mode === 'all' ? 'all' : 'upcoming',
    autoRequest ? 1 : 0,
    timestamp()
  )
  return findFollow(userId, kind, key)
}

export function findFollowById(id) {
  return mapFollow(db.prepare('SELECT * FROM follows WHERE id = ?').get(Number(id)))
}

export function updateFollowSettings(id, userId, { mode, autoRequest } = {}) {
  const current = findFollowById(id)
  if (!current || current.userId !== Number(userId)) return null
  db.prepare('UPDATE follows SET mode = ?, auto_request = ? WHERE id = ? AND user_id = ?').run(
    (mode ?? current.mode) === 'all' ? 'all' : 'upcoming',
    autoRequest === undefined ? (current.autoRequest ? 1 : 0) : autoRequest ? 1 : 0,
    Number(id),
    Number(userId)
  )
  return findFollowById(id)
}

export function touchFollowChecked(id) {
  db.prepare('UPDATE follows SET last_checked_at = ? WHERE id = ?').run(timestamp(), Number(id))
}

export function deleteFollow(id) {
  return Number(db.prepare('DELETE FROM follows WHERE id = ?').run(Number(id)).changes)
}

export function deleteFollowForUser(id, userId) {
  return Number(
    db.prepare('DELETE FROM follows WHERE id = ? AND user_id = ?').run(Number(id), Number(userId)).changes
  )
}

export function listFollowItems(followId) {
  return db
    .prepare('SELECT * FROM follow_items WHERE follow_id = ? ORDER BY id ASC')
    .all(Number(followId))
    .map(mapFollowItem)
}

export function countFollowItems(followId) {
  return db.prepare('SELECT COUNT(*) AS count FROM follow_items WHERE follow_id = ?').get(Number(followId)).count
}

/** Records one item for a follow; false when the item was already recorded. */
export function addFollowItem({ followId, key, title, href = '', releaseDate = '', mediaType = '' }) {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO follow_items (follow_id, item_key, title, href, release_date, media_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(followId),
      String(key),
      String(title),
      String(href ?? ''),
      String(releaseDate ?? ''),
      String(mediaType ?? ''),
      timestamp()
    )
  return Number(info.changes) > 0
}

export function addFollowDigest({ userId, title, body = '', href = '' }) {
  const info = db
    .prepare('INSERT INTO follow_digest (user_id, title, body, href, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(Number(userId), String(title), String(body ?? ''), String(href ?? ''), timestamp())
  return Number(info.lastInsertRowid)
}

export function listFollowDigest() {
  return db
    .prepare('SELECT * FROM follow_digest ORDER BY user_id ASC, id ASC')
    .all()
    .map((row) => ({
      id: row.id,
      userId: row.user_id,
      title: row.title,
      body: row.body ?? '',
      href: row.href ?? '',
      createdAt: row.created_at,
    }))
}

export function deleteFollowDigest(ids) {
  const list = [].concat(ids ?? []).map(Number).filter((id) => Number.isInteger(id) && id > 0)
  if (!list.length) return 0
  const statement = db.prepare('DELETE FROM follow_digest WHERE id = ?')
  return withTransaction(() => list.reduce((count, id) => count + Number(statement.run(id).changes), 0))
}

/** Everyone who saved this title, so the sync can tell them when it lands. */
export function listWatchers(tmdbId, mediaType) {
  return db
    .prepare(
      `SELECT w.user_id AS userId, w.title
       FROM watchlist w
       JOIN users u ON u.id = w.user_id
       WHERE w.tmdb_id = ? AND w.media_type = ?`
    )
    .all(Number(tmdbId), mediaType)
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export function createNotification({ userId, kind, title, body = '', href = null }) {
  const info = db
    .prepare('INSERT INTO notifications (user_id, kind, title, body, href, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(Number(userId), kind, title, body, href, timestamp())

  return Number(info.lastInsertRowid)
}

export function listNotifications(userId, limit = 40) {
  return db
    .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(Number(userId), Number(limit))
    .map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      href: row.href,
      readAt: row.read_at,
      createdAt: row.created_at,
    }))
}

export function countUnreadNotifications(userId) {
  return db
    .prepare('SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL')
    .get(Number(userId)).count
}

/** Empty the bell: every notification this account still has, read or not. */
export function clearNotifications(userId) {
  return Number(db.prepare('DELETE FROM notifications WHERE user_id = ?').run(Number(userId)).changes)
}

export function markNotificationsRead(userId, id = null) {
  if (id === null) {
    return Number(
      db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(timestamp(), Number(userId))
        .changes
    )
  }

  return Number(
    db
      .prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL')
      .run(timestamp(), Number(id), Number(userId)).changes
  )
}

// ---------------------------------------------------------------------------
// Web push
// ---------------------------------------------------------------------------

export function getPushKeys() {
  const row = db.prepare('SELECT public_key, private_key FROM push_keys WHERE id = 1').get()
  return row ? { publicKey: row.public_key, privateKey: row.private_key } : null
}

export function savePushKeys({ publicKey, privateKey }) {
  db.prepare(
    `INSERT INTO push_keys (id, public_key, private_key, created_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET public_key = excluded.public_key, private_key = excluded.private_key`
  ).run(String(publicKey), String(privateKey), timestamp())
}

export function savePushSubscription({ userId, endpoint, p256dh, auth, label = '' }) {
  // A browser that re-subscribes gets the same endpoint, so the row is updated
  // rather than duplicated, and a failure streak is cleared.
  db.prepare(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, label, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET
       user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
       label = excluded.label, failures = 0`
  ).run(Number(userId), String(endpoint), String(p256dh), String(auth), String(label).slice(0, 80), timestamp())
}

export function listPushSubscriptions(userId = null) {
  const rows =
    userId === null
      ? db.prepare('SELECT * FROM push_subscriptions ORDER BY id').all()
      : db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY id').all(Number(userId))

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    label: row.label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    failures: row.failures,
  }))
}

export function deletePushSubscription({ id = null, endpoint = null, userId = null }) {
  if (id !== null) {
    return userId === null
      ? Number(db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(Number(id)).changes)
      : Number(
          db.prepare('DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?').run(Number(id), Number(userId))
            .changes
        )
  }

  if (endpoint) {
    return userId === null
      ? Number(db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(String(endpoint)).changes)
      : Number(
          db
            .prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?')
            .run(String(endpoint), Number(userId)).changes
        )
  }

  return 0
}

export function touchPushSubscription(id, { failed = false } = {}) {
  db.prepare('UPDATE push_subscriptions SET last_used_at = ?, failures = ? WHERE id = ?').run(
    timestamp(),
    failed ? 1 : 0,
    Number(id)
  )
}

export function setRequestStatus(id, status, note = null) {
  db.prepare('UPDATE requests SET status = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?').run(
    status,
    note,
    timestamp(),
    Number(id)
  )
}

export function deleteRequest(id) {
  db.prepare('DELETE FROM requests WHERE id = ?').run(Number(id))
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function getSettings() {
  const settings = { ...SETTING_DEFAULTS }
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    if (row.key in settings) settings[row.key] = row.value
  }
  return settings
}

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? row.value : (SETTING_DEFAULTS[key] ?? null)
}

export function saveSettings(entries) {
  const statement = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'
  )

  for (const [key, value] of Object.entries(entries)) {
    if (!(key in SETTING_DEFAULTS)) continue
    statement.run(key, String(value))
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

// Every function below takes the SHA-256 digest of the cookie token, never the
// token itself: the raw value only ever exists in the browser's cookie jar.
export function insertSession(tokenHash, userId, expiresAt) {
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    tokenHash,
    Number(userId),
    timestamp(),
    expiresAt
  )
}

export function sessionUser(tokenHash) {
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`
    )
    .get(String(tokenHash), timestamp())

  return mapUser(row)
}

export function deleteSession(tokenHash) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(String(tokenHash))
}

export function deleteOtherSessions(userId, keepTokenHash) {
  return Number(
    db
      .prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?')
      .run(Number(userId), String(keepTokenHash)).changes
  )
}

export function countSessions() {
  return db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?').get(timestamp()).count
}

export function deleteExpiredSessions() {
  return Number(db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(timestamp()).changes)
}

/**
 * A consistent copy of the database as bytes. VACUUM INTO writes a compacted
 * snapshot through SQLite itself, so it is safe while the app is serving and
 * does not need the WAL files alongside it.
 */
export function snapshotDatabase() {
  const target = join(tmpdir(), `discovarr-${randomBytes(6).toString('hex')}.sqlite`)

  try {
    writeSnapshotTo(target)
    return readFileSync(target)
  } finally {
    rmSync(target, { force: true })
  }
}

/**
 * The same consistent copy, written straight to a path. Used by the scheduled
 * backups: a large library is compacted by SQLite itself and never has to be
 * held in memory as one buffer.
 */
export function writeSnapshotTo(target) {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.exec(`VACUUM INTO '${String(target).replace(/'/g, "''")}'`)
}

/**
 * The tables a restore replaces. Sessions are deliberately absent: restoring an
 * older snapshot must not hand out the sessions that were live when it was
 * taken, nor sign out the administrator who is doing the restoring.
 */
export const RESTORE_TABLES = Object.freeze([
  'users',
  'follows',
  'follow_items',
  'follow_digest',
  'media',
  'seasons',
  'requests',
  'settings',
  'notifications',
  'watchlist',
  'api_tokens',
  'push_keys',
  'push_subscriptions',
  'kindle_sends',
  'audit_log',
])

/**
 * Copies every table of an attached snapshot over the live one in a single
 * transaction: either the whole database is the snapshot afterwards or nothing
 * changed. Only columns both sides have are copied, so a snapshot from an older
 * release still restores and the newer columns fall back to their defaults.
 *
 * The snapshot must already be attached as `restored`.
 */
export function copySnapshotIntoDatabase() {
  return withTransaction(() => {
    // Users and media are deleted before the rows that point at them come back,
    // so foreign keys are checked once, at commit, instead of mid-way.
    db.exec('PRAGMA defer_foreign_keys = ON')

    // Sessions are not in the snapshot, but deleting the users cascades into
    // them, so the live ones are set aside and put back below. Otherwise a
    // restore would sign out everyone using the app at that moment.
    db.exec('DROP TABLE IF EXISTS temp.restore_sessions')
    db.exec('CREATE TEMP TABLE restore_sessions AS SELECT * FROM main.sessions')

    const present = new Set(
      db
        .prepare("SELECT name FROM restored.sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name)
    )

    const copied = {}

    for (const table of RESTORE_TABLES) {
      if (present.has(table)) db.exec(`DELETE FROM main.${table}`)
    }

    for (const table of RESTORE_TABLES) {
      if (!present.has(table)) continue

      const source = columnNames(table, 'restored')
      const shared = columnNames(table).filter((column) => source.includes(column))
      if (!shared.length) continue

      const list = shared.map((column) => `"${column}"`).join(', ')
      db.exec(`INSERT INTO main.${table} (${list}) SELECT ${list} FROM restored.${table}`)
      copied[table] = shared.length
    }

    // A session whose account the snapshot does not carry cannot come back:
    // there is nothing left to sign in to.
    db.exec(`
      INSERT OR IGNORE INTO main.sessions (token, user_id, created_at, expires_at)
      SELECT token, user_id, created_at, expires_at FROM restore_sessions
      WHERE user_id IN (SELECT id FROM main.users)
    `)
    db.exec('DROP TABLE temp.restore_sessions')

    return copied
  })
}

/**
 * Every request that needed a retry, newest first: what is waiting for another
 * attempt, what has exhausted its attempts, and why each one failed.
 */
export function listRetryQueue({ userId = null, limit = 50 } = {}) {
  const scoped = userId === null ? '' : 'AND r.user_id = ?'
  const params = userId === null ? [MediaRequestStatus.FAILED] : [MediaRequestStatus.FAILED, Number(userId)]

  return db
    .prepare(
      `${REQUEST_SELECT}
      WHERE r.status = ? ${scoped}
      ORDER BY r.next_retry_at IS NULL, r.next_retry_at ASC, r.id DESC
      LIMIT ${Number(limit) || 50}`
    )
    .all(...params)
    .map(mapRequest)
}

// ---------------------------------------------------------------------------
// Kindle send history
// ---------------------------------------------------------------------------

function mapKindleSend(row) {
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id ?? null,
    mediaId: row.media_id ?? null,
    title: row.title,
    recipient: row.recipient,
    filename: row.filename ?? '',
    size: Number(row.size) || 0,
    format: row.format ?? '',
    status: row.status,
    error: row.error ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function createKindleSend({ userId = null, mediaId = null, title, recipient, filename = '', size = 0, format = '' }) {
  const now = timestamp()
  const info = db
    .prepare(
      `INSERT INTO kindle_sends (user_id, media_id, title, recipient, filename, size, format, status, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?)`
    )
    .run(
      userId ? Number(userId) : null,
      mediaId ? Number(mediaId) : null,
      String(title ?? 'book'),
      String(recipient ?? ''),
      String(filename ?? ''),
      Number(size) || 0,
      String(format ?? ''),
      now,
      now
    )
  return getKindleSend(Number(info.lastInsertRowid))
}

export function getKindleSend(id) {
  return mapKindleSend(db.prepare('SELECT * FROM kindle_sends WHERE id = ?').get(Number(id)))
}

export function updateKindleSend(id, fields = {}) {
  const current = getKindleSend(id)
  if (!current) return null
  const next = {
    filename: fields.filename ?? current.filename,
    size: fields.size ?? current.size,
    format: fields.format ?? current.format,
    status: fields.status ?? current.status,
    error: fields.error ?? current.error,
  }
  db.prepare(
    'UPDATE kindle_sends SET filename = ?, size = ?, format = ?, status = ?, error = ?, updated_at = ? WHERE id = ?'
  ).run(next.filename, Number(next.size) || 0, next.format, next.status, next.error, timestamp(), Number(id))
  return getKindleSend(id)
}

export function listKindleSends(limit = 50) {
  return db
    .prepare('SELECT * FROM kindle_sends ORDER BY id DESC LIMIT ?')
    .all(Math.max(1, Number(limit) || 50))
    .map(mapKindleSend)
}

export function latestKindleSendForMedia(mediaId, recipient = '') {
  const email = String(recipient ?? '').trim().toLowerCase()
  const row = email
    ? db
        .prepare('SELECT * FROM kindle_sends WHERE media_id = ? AND recipient = ? ORDER BY id DESC LIMIT 1')
        .get(Number(mediaId), email)
    : db.prepare('SELECT * FROM kindle_sends WHERE media_id = ? ORDER BY id DESC LIMIT 1').get(Number(mediaId))
  return mapKindleSend(row)
}

/** Sends left pending by a restart cannot finish, so they become failed and can be retried. */
export function failPendingKindleSends() {
  return Number(
    db
      .prepare(
        "UPDATE kindle_sends SET status = 'failed', error = 'Discovarr restarted before the send finished', updated_at = ? WHERE status = 'pending'"
      )
      .run(timestamp()).changes
  )
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

/**
 * Read notifications and old audit rows are the two tables nothing else ever
 * shrinks. Ninety days is long enough to explain an incident; half a year of
 * notifications is long enough to notice one.
 */
export function pruneHistory({ auditDays = 90, notificationDays = 180 } = {}) {
  const cutoff = (days) => new Date(Date.now() - days * 86400000).toISOString()

  return {
    audit: Number(db.prepare('DELETE FROM audit_log WHERE created_at < ?').run(cutoff(auditDays)).changes),
    notifications: Number(db.prepare('DELETE FROM notifications WHERE created_at < ?').run(cutoff(notificationDays)).changes),
  }
}

export function recordAudit(userId, action, detail = '') {
  db.prepare('INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)').run(
    userId ? Number(userId) : null,
    action,
    detail,
    timestamp()
  )
}

export function listAudit(limit = 25) {
  return db
    .prepare(
      `SELECT a.*, u.username FROM audit_log a
      LEFT JOIN users u ON u.id = a.user_id
      ORDER BY a.id DESC LIMIT ?`
    )
    .all(Number(limit))
    .map((row) => ({
      id: row.id,
      action: row.action,
      detail: row.detail,
      createdAt: row.created_at,
      username: row.username ?? 'system',
    }))
}

// ---------------------------------------------------------------------------
// Seed data (offline fallback catalog; TMDB takes over once a key is set)
// ---------------------------------------------------------------------------

const MOVIES = [
  [693134, 'Dune: Part Two', '2024-02-27', 167, 'Science Fiction,Adventure'],
  [545611, 'Everything Everywhere All at Once', '2022-03-24', 139, 'Comedy,Science Fiction'],
  [414906, 'The Batman', '2022-03-01', 176, 'Action,Crime'],
  [335984, 'Blade Runner 2049', '2017-10-04', 164, 'Science Fiction,Thriller'],
  [329865, 'Arrival', '2016-11-10', 116, 'Science Fiction,Drama'],
  [157336, 'Interstellar', '2014-11-05', 169, 'Science Fiction,Drama'],
  [244786, 'Whiplash', '2014-10-10', 107, 'Drama,Music'],
  [496243, 'Parasite', '2019-05-30', 132, 'Thriller,Drama'],
]

const SERIES = [
  [95396, 'Severance', '2022-02-17', 'Science Fiction,Mystery', [[1, 9], [2, 10]]],
  [136315, 'The Bear', '2022-06-23', 'Comedy,Drama', [[1, 8], [2, 10], [3, 10]]],
  [83867, 'Andor', '2022-09-21', 'Science Fiction,Drama', [[1, 12], [2, 12]]],
  [70523, 'Dark', '2017-12-01', 'Mystery,Science Fiction', [[1, 10], [2, 8], [3, 8]]],
  [100088, 'Arcane', '2021-11-06', 'Animation,Science Fiction', [[1, 9], [2, 9]]],
  [95480, 'Slow Horses', '2022-04-01', 'Thriller,Drama', [[1, 6], [2, 6], [3, 6], [4, 6]]],
]

function seedCatalog(now) {
  const insertMedia = db.prepare(
    `INSERT OR IGNORE INTO media (tmdb_id, media_type, title, overview, release_date, genres, runtime, seasons_count, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const insertSeason = db.prepare(
    'INSERT OR IGNORE INTO seasons (media_id, season_number, name, episode_count, status) VALUES (?, ?, ?, ?, ?)'
  )

  for (const [tmdbId, title, releaseDate, runtime, genres] of MOVIES) {
    insertMedia.run(tmdbId, MediaType.MOVIE, title, '', releaseDate, JSON.stringify(genres.split(',')), runtime, null, MediaStatus.UNKNOWN, now)
  }

  for (const [tmdbId, title, releaseDate, genres, seasons] of SERIES) {
    insertMedia.run(
      tmdbId,
      MediaType.TV,
      title,
      '',
      releaseDate,
      JSON.stringify(genres.split(',')),
      null,
      seasons.length,
      MediaStatus.UNKNOWN,
      now
    )

    const media = db.prepare('SELECT id FROM media WHERE tmdb_id = ?').get(tmdbId)
    for (const [number, episodes] of seasons) {
      insertSeason.run(media.id, number, `Season ${number}`, episodes, MediaStatus.UNKNOWN)
    }
  }
}

function seed() {
  const now = timestamp()

  if (db.prepare('SELECT COUNT(*) AS count FROM settings').get().count === 0) {
    saveSettings(SETTING_DEFAULTS)
  }

  // Only the optional ADMIN_PASSWORD bootstrap seeds accounts. Without it the
  // database stays empty and the app serves /setup for the first account.
  if (countUsers() === 0 && config.adminPassword) {
    createUser({
      email: config.adminEmail,
      username: config.adminUsername,
      password: config.adminPassword,
      role: Role.ADMIN,
      permissions: ALL_PERMISSIONS,
    })

    if (config.seedDemoUser) {
      createUser({ email: 'sam@discovarr.local', username: 'Sam', password: 'sam', role: Role.USER })
    }
  }

  if (db.prepare('SELECT COUNT(*) AS count FROM media').get().count === 0) {
    seedCatalog(now)

    const interstellar = db.prepare('SELECT id FROM media WHERE title = ?').get('Interstellar')
    if (interstellar) db.prepare('UPDATE media SET status = ? WHERE id = ?').run(MediaStatus.AVAILABLE, interstellar.id)

    const sam = db.prepare('SELECT id FROM users WHERE email = ?').get('sam@discovarr.local')
    const severance = db.prepare('SELECT id FROM media WHERE title = ?').get('Severance')

    if (sam && severance) {
      db.prepare(
        'INSERT INTO requests (media_id, user_id, status, seasons, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(severance.id, sam.id, MediaRequestStatus.PENDING, JSON.stringify([2]), now, now)
      db.prepare('UPDATE media SET status = ? WHERE id = ?').run(MediaStatus.PENDING, severance.id)
      db.prepare('UPDATE seasons SET status = ? WHERE media_id = ? AND season_number = 2').run(
        MediaStatus.PENDING,
        severance.id
      )
    }
  }
}

seed()
