/**
 * In-memory caches register themselves here so the Tasks tab can show hits,
 * misses, key counts and byte sizes, and flush one cache without restarting.
 */
const caches = new Map()

export function registerCache(id, label, { clear, entries }) {
  caches.set(id, { id, label, clear, entries, hits: 0, misses: 0 })
}

export function noteCacheHit(id) {
  const cache = caches.get(id)
  if (cache) cache.hits += 1
}

export function noteCacheMiss(id) {
  const cache = caches.get(id)
  if (cache) cache.misses += 1
}

function byteLength(value) {
  try {
    return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value ?? ''))
  } catch {
    return 0
  }
}

/** One row per registered cache, with the sizes the Tasks table prints. */
export function cacheRows() {
  return [...caches.values()].map((cache) => {
    let pairs = []
    try {
      pairs = cache.entries() ?? []
    } catch {
      pairs = []
    }

    return {
      id: cache.id,
      label: cache.label,
      hits: cache.hits,
      misses: cache.misses,
      totalKeys: pairs.length,
      keyBytes: pairs.reduce((total, [key]) => total + byteLength(String(key)), 0),
      valueBytes: pairs.reduce((total, [, value]) => total + byteLength(value), 0),
    }
  })
}

/** Clears one cache. Returns false when no cache has that id. */
export function flushCache(id) {
  const cache = caches.get(id)
  if (!cache) return false
  cache.clear()
  cache.hits = 0
  cache.misses = 0
  return true
}
