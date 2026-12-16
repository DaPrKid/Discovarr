import { MediaStatus, MediaType } from './constants.js'
import * as store from './db.js'
import { discoverPage, tmdbConfigured, tmdbGet } from './tmdb.js'

/** The language codes saved in the blocklist language list. */
function blocklistLanguages() {
  return String(store.getSetting('blocklist.languages') ?? '')
    .split(',')
    .map((code) => code.trim().toLowerCase())
    .filter((code) => /^[a-z]{2}$/.test(code))
}

/**
 * The Process Blocklisted Tags job. Every saved tag is looked up as a TMDB
 * keyword, then the discover feed is read for that keyword, up to the page
 * limit per tag, and the titles are marked Blocklisted. The discover pages can
 * then hide them with the Hide Blocklisted Items switch.
 */
export async function processBlocklistTags() {
  if (!tmdbConfigured()) return { ok: false, detail: 'TMDB is not configured' }

  const tags = String(store.getSetting('blocklist.tags') ?? '')
    .split(/[,\n]/)
    .map((tag) => tag.trim())
    .filter(Boolean)

  if (!tags.length) return { ok: true, detail: 'No blocklist tags are set' }

  const region = String(store.getSetting('blocklist.region') ?? '').trim().toUpperCase()
  const languages = blocklistLanguages()
  const limit = Math.min(200, Math.max(1, Number(store.getSetting('blocklist.limitPerTag') ?? 50) || 50))

  let blocked = 0
  let skipped = 0
  let failed = 0

  for (const tag of tags) {
    let keywordId = null
    try {
      const answer = await tmdbGet('/search/keyword', { query: tag, page: 1 })
      const results = Array.isArray(answer.results) ? answer.results : []
      const match =
        results.find((entry) => String(entry.name ?? '').toLowerCase() === tag.toLowerCase()) ?? results[0]
      keywordId = match?.id ?? null
    } catch {
      keywordId = null
    }

    if (!keywordId) {
      failed += 1
      continue
    }

    for (const mediaType of [MediaType.MOVIE, MediaType.TV]) {
      for (let page = 1; page <= limit; page += 1) {
        let result
        try {
          const params = { with_keywords: String(keywordId) }
          if (mediaType === MediaType.MOVIE && region) params.region = region
          result = await discoverPage(mediaType, params, { page, sort: 'popular' })
        } catch {
          failed += 1
          break
        }

        for (const item of result.items) {
          if (languages.length && item.originalLanguage && !languages.includes(item.originalLanguage)) continue

          const existing = store.getMediaByTmdb(item.tmdbId, item.mediaType)
          if (existing) {
            if (existing.status === MediaStatus.BLOCKLISTED) {
              skipped += 1
              continue
            }
            if (existing.status === MediaStatus.AVAILABLE) continue
            // Count only a row whose status really changed. A row that was
            // already blocklisted is skipped above, and a repeated write here
            // would return 0 changes.
            if (store.setMediaStatus(existing.id, MediaStatus.BLOCKLISTED)) blocked += 1
          } else {
            const created = store.upsertTmdbMedia(item)
            if (store.setMediaStatus(created.id, MediaStatus.BLOCKLISTED)) blocked += 1
          }
        }

        if (!result.items.length || page >= result.totalPages) break
      }
    }
  }

  return {
    ok: failed === 0,
    detail: `${blocked} new title(s) blocklisted from ${tags.length} tag(s)${
      skipped ? `, ${skipped} already blocklisted` : ''
    }${failed ? `, ${failed} lookup(s) failed` : ''}`,
  }
}
