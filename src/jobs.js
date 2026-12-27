import { processBlocklistTags } from './blocklist.js'
import { pruneCache } from './cache.js'
import { checkFollows } from './follows.js'
import { flushFollowDigest } from './notifications.js'
import { MediaRequestStatus, MediaStatus } from './constants.js'
import * as store from './db.js'
import { forgetPlex, plexConfigured, plexLibrary, plexRecentlyAdded, testPlexConnection } from './plex.js'
import { downloadQueue } from './services.js'
import { warmWatchLinks } from './watch.js'
import { syncLibrary } from './sync.js'

/**
 * Scheduled maintenance jobs shown under Settings -> Tasks. Each job keeps its
 * own interval and last run in one settings entry, so the schedule survives a
 * restart, and Run Now uses the same code path as the scheduler.
 */
const schedulerStartedAt = Date.now()
const runningJobs = new Set()

function applyPlexEntries(entries, source) {
  let available = 0
  let completed = 0

  for (const [key, entry] of Object.entries(entries)) {
    const [mediaType, rawId] = key.split(':')
    const tmdbId = Number(rawId)
    if (!tmdbId) continue
    const media = store.getMediaByTmdb(tmdbId, mediaType)
    if (!media) continue

    if (media.status !== MediaStatus.AVAILABLE) {
      store.setMediaStatus(media.id, MediaStatus.AVAILABLE)
      available += 1
    }

    for (const request of store.listRequestsForMedia(media.id)) {
      if (request.status !== MediaRequestStatus.PENDING && request.status !== MediaRequestStatus.APPROVED) {
        continue
      }
      store.setRequestStatus(request.id, MediaRequestStatus.COMPLETED, `Available in the library (${source})`)
      store.createNotification({
        userId: request.userId,
        kind: 'available',
        title: `${media.title} is now available`,
        body: `The ${source} found it in ${entry.library || 'Plex'}.`,
        href: `/media/${media.id}`,
      })
      completed += 1
    }
  }

  return { available, completed }
}

function plexScan() {
  if (!plexConfigured()) return Promise.resolve({ ok: false, detail: 'Plex is not configured' })
  return (async () => {
    // The scan asks Plex for the current library instead of trusting what was
    // read before, then marks every matching title it finds as available.
    forgetPlex()
    const entries = await plexLibrary()
    const { available, completed } = applyPlexEntries(entries, 'Plex scan')

    return {
      ok: true,
      detail: `${Object.keys(entries).length} title(s) in Plex, ${available} newly marked available${completed ? `, ${completed} request(s) completed` : ''}`,
    }
  })()
}

function plexRecentlyAddedScan() {
  if (!plexConfigured()) return Promise.resolve({ ok: false, detail: 'Plex is not configured' })
  return (async () => {
    const entries = await plexRecentlyAdded()
    const { available, completed } = applyPlexEntries(entries, 'Plex recent scan')

    return {
      ok: true,
      detail: `${Object.keys(entries).length} recent title(s) in Plex, ${available} newly marked available${completed ? `, ${completed} request(s) completed` : ''}`,
    }
  })()
}

async function plexConnectionCheck() {
  if (!plexConfigured()) return { ok: false, detail: 'Plex is not configured' }
  forgetPlex()
  const result = await testPlexConnection()
  return result.ok ? { ok: true, detail: result.detail } : { ok: false, detail: result.error }
}

const PLEX_WATCHLIST_DISABLED =
  'Plex watchlists copy when a Plex profile signs in. A scheduled sync is not available because Plex only shares the watchlist token during sign-in.'

function plexWatchlistSync() {
  // Plex only shares a watchlist with the profile's own token, which exists
  // while that profile signs in. Nothing is stored between sign-ins, so this
  // job is shown as disabled instead of pretending to run.
  return Promise.resolve({ ok: false, detail: PLEX_WATCHLIST_DISABLED })
}

async function runSync(actorId, kinds) {
  const result = await syncLibrary({ actorId, kinds })
  if (result.ok === false && result.error) return { ok: false, detail: result.error }
  const summary = result.summary
  return {
    ok: result.ok,
    detail: `Updated ${summary.updated}, completed ${summary.completed}${summary.errors.length ? `, errors: ${summary.errors.join(' | ')}` : ''}`,
  }
}

async function downloadSync() {
  const queues = await downloadQueue()
  const total = queues.reduce((count, service) => count + service.items.length, 0)
  const errors = queues.filter((service) => service.error)
  return {
    ok: errors.length === 0,
    detail: `${total} item(s) in download queues${errors.length ? `, errors: ${errors.map((service) => `${service.label}: ${service.error}`).join(' | ')}` : ''}`,
  }
}

function downloadSyncReset() {
  const failed = store.listRequests({ statuses: [MediaRequestStatus.FAILED] })
  for (const request of failed) {
    store.setRequestRetry(request.id, { attempts: 0, nextRetryAt: new Date().toISOString() })
  }
  return Promise.resolve({
    ok: true,
    detail: failed.length ? `${failed.length} failed request(s) reset for another attempt` : 'No failed requests to reset',
  })
}

function imageCacheCleanup() {
  const result = pruneCache({
    maxMb: Number(store.getSetting('cache.maxMb') ?? 500),
    maxAgeDays: Number(store.getSetting('cache.maxAgeDays') ?? 60),
  })
  return Promise.resolve({
    ok: true,
    detail: `Removed ${result.removed} image(s), ${result.bytes} bytes freed`,
  })
}

export const JOBS = Object.freeze([
  { id: 'plex-recently-added', name: 'Plex Recently Added Scan', type: 'PROCESS', minutes: 15, run: plexRecentlyAddedScan },
  { id: 'plex-full-library', name: 'Plex Full Library Scan', type: 'PROCESS', minutes: 480, run: plexScan },
  { id: 'plex-refresh-token', name: 'Plex Connection Check', type: 'PROCESS', minutes: 600, run: plexConnectionCheck },
  {
    id: 'plex-watchlist-sync',
    name: 'Plex Watchlist Sync',
    type: 'PROCESS',
    minutes: 60,
    available: false,
    disabledReason: PLEX_WATCHLIST_DISABLED,
    run: plexWatchlistSync,
  },
  {
    id: 'radarr-scan',
    name: 'Radarr Scan',
    type: 'PROCESS',
    minutes: 540,
    run: ({ actorId }) => runSync(actorId, ['radarr']),
  },
  {
    id: 'sonarr-scan',
    name: 'Sonarr Scan',
    type: 'PROCESS',
    minutes: 600,
    run: ({ actorId }) => runSync(actorId, ['sonarr']),
  },
  {
    id: 'books-scan',
    name: 'Books Scan',
    type: 'PROCESS',
    minutes: 720,
    run: ({ actorId }) => runSync(actorId, ['readarr', 'shelfarr']),
  },
  {
    id: 'media-availability-sync',
    name: 'Media Availability Sync',
    type: 'PROCESS',
    minutes: 600,
    run: ({ actorId }) => runSync(actorId, ['radarr', 'sonarr', 'readarr', 'shelfarr']),
  },
  {
    id: 'follow-updates',
    name: 'Followed Authors & Actors',
    type: 'PROCESS',
    minutes: 360,
    run: checkFollows,
  },
  {
    id: 'follow-digest',
    name: 'Followed Daily Digest',
    type: 'PROCESS',
    minutes: 1440,
    run: flushFollowDigest,
  },
  { id: 'download-sync', name: 'Download Sync', type: 'COMMAND', minutes: 15, run: downloadSync },
  { id: 'download-sync-reset', name: 'Download Sync Reset', type: 'COMMAND', minutes: 360, run: downloadSyncReset },
  { id: 'image-cache-cleanup', name: 'Image Cache Cleanup', type: 'PROCESS', minutes: 360, run: imageCacheCleanup },
  {
    id: 'play-links-warmup',
    name: 'Streaming Play Links Warmup',
    type: 'PROCESS',
    minutes: 60,
    run: warmWatchLinks,
  },
  {
    id: 'blocklist-tags',
    name: 'Process Blocklisted Tags',
    type: 'PROCESS',
    minutes: 1440,
    run: processBlocklistTags,
  },
])

function readConfig() {
  try {
    const parsed = JSON.parse(String(store.getSetting('jobs.config') ?? '{}'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeConfig(config) {
  store.saveSettings({ 'jobs.config': JSON.stringify(config) })
}

function configFor(def, config) {
  const saved = config[def.id] ?? {}
  const minutes = Number(saved.minutes)
  return {
    minutes: Number.isFinite(minutes) && minutes >= 0 ? minutes : def.minutes,
    enabled: saved.enabled !== false,
    lastRun: saved.lastRun ?? null,
    lastResult: saved.lastResult ?? null,
  }
}

function nextRunFor(def, configForJob) {
  if (def.available === false) return null
  const interval = configForJob.minutes * 60_000
  if (!configForJob.enabled || interval <= 0) return null
  const base = configForJob.lastRun ? Date.parse(configForJob.lastRun) : schedulerStartedAt
  return new Date(base + interval).toISOString()
}

/** Every job with its saved schedule and the next execution time. */
export function listJobs() {
  const config = readConfig()
  return JOBS.map((def) => {
    const saved = configFor(def, config)
    return { ...def, ...saved, nextRun: nextRunFor(def, saved) }
  })
}

export function getJob(id) {
  return listJobs().find((job) => job.id === id) ?? null
}

/** Saves a job's interval in minutes and its enabled switch. */
export function scheduleJob(id, input, actor) {
  const def = JOBS.find((job) => job.id === id)
  if (!def) {
    const error = new Error('Unknown job')
    error.status = 404
    throw error
  }
  if (def.available === false) {
    const error = new Error(def.disabledReason)
    error.status = 400
    throw error
  }

  const config = readConfig()
  const current = configFor(def, config)
  const minutes = Math.min(60 * 24 * 366, Math.max(0, Number(input.minutes ?? current.minutes) || 0))
  config[id] = { ...current, minutes, enabled: input.enabled !== false }
  writeConfig(config)
  store.recordAudit(actor?.id ?? null, 'job.scheduled', `${def.name}: every ${minutes} minute(s), ${config[id].enabled ? 'on' : 'off'}`)
  return getJob(id)
}

/** Runs one job now and records its outcome for the Tasks table and audit log. */
export async function runJob(id, { actorId = null } = {}) {
  const def = JOBS.find((job) => job.id === id)
  if (!def) return { ok: false, error: 'Unknown job' }
  if (def.available === false) return { ok: false, error: def.disabledReason }
  if (runningJobs.has(id)) return { ok: false, error: `${def.name} is already running` }

  runningJobs.add(id)
  try {
    let result
    try {
      result = await def.run({ actorId })
    } catch (error) {
      result = { ok: false, detail: error.message }
    }

    const normalized = {
      ok: result?.ok !== false,
      detail: String(result?.detail ?? ''),
      at: new Date().toISOString(),
    }

    const config = readConfig()
    const current = configFor(def, config)
    config[id] = { ...current, lastRun: normalized.at, lastResult: normalized }
    writeConfig(config)
    store.recordAudit(
      actorId,
      'job.run',
      `${def.name}: ${normalized.ok ? 'ok' : 'failed'}${normalized.detail ? ` — ${normalized.detail}` : ''}`
    )
    return { ...normalized, job: def.name }
  } finally {
    runningJobs.delete(id)
  }
}

/** Checks every minute and runs each job whose interval has elapsed. */
export function startJobScheduler() {
  return setInterval(async () => {
    const now = Date.now()
    const config = readConfig()

    for (const def of JOBS) {
      if (def.available === false) continue
      const saved = configFor(def, config)
      const interval = saved.minutes * 60_000
      if (!saved.enabled || interval <= 0) continue
      const base = saved.lastRun ? Date.parse(saved.lastRun) : schedulerStartedAt
      if (now < base + interval) continue

      await runJob(def.id).catch((error) => console.warn(`[discovarr] job ${def.id} failed: ${error.message}`))
    }
  }, 60_000).unref()
}
