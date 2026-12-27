import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { config } from './config.js'
import { getSetting } from './db.js'
import { IMAGE_SIZES } from './tmdb.js'

const SAFE_NAME = /^[A-Za-z0-9._-]+\.(jpg|jpeg|png|webp)$/
const COVER_MAX_BYTES = 5 * 1024 * 1024
const COVER_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

export function isValidImageRequest(size, file) {
  return IMAGE_SIZES.has(size) && SAFE_NAME.test(file)
}

/**
 * Serves TMDB artwork from a local cache so the browser never talks to TMDB
 * directly and posters keep working after the first view.
 */
export async function serveImage(res, size, file) {
  if (!isValidImageRequest(size, file)) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Bad image request')
    return
  }

  const directory = join(config.imageCacheDir, size)
  const cachePath = join(directory, file)
  const headers = {
    'content-type': file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
    'cache-control': 'public, max-age=2592000, immutable',
  }

  if (existsSync(cachePath)) {
    const cached = readFileSync(cachePath)
    res.writeHead(200, { ...headers, 'content-length': cached.length })
    res.end(cached)
    return
  }

  try {
    const upstream = await fetch(`https://image.tmdb.org/t/p/${size}/${file}`, {
      signal: AbortSignal.timeout(8000),
    })

    if (!upstream.ok) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Image not found')
      return
    }

    const buffer = Buffer.from(await upstream.arrayBuffer())
    mkdirSync(directory, { recursive: true })
    writeFileSync(cachePath, buffer)

    res.writeHead(200, { ...headers, 'content-length': buffer.length })
    res.end(buffer)
  } catch (error) {
    console.warn(`[discovarr] image proxy failed for ${size}/${file}: ${error.message}`)
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Image proxy error')
  }
}

/** The picture type from its first bytes, so a label or HTML error is refused. */
function sniffCoverType(buffer) {
  if (!buffer || buffer.length < 4) return null
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  const gif = buffer.subarray(0, 6).toString('ascii')
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif'
  return null
}

/** True for addresses that must stay on the server's own network. */
function privateAddress(address) {
  const ip = String(address)
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  if (isIP(ip) === 6) {
    const lower = ip.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    if (/^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower)) return true
    if (lower.startsWith('::ffff:')) return privateAddress(lower.slice(7))
    return false
  }
  return true
}

async function assertPublicCoverHost(url) {
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported cover address')
  if (url.username || url.password) throw new Error('Unsupported cover address')
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Cover host is not public')
  }
  if (isIP(host)) {
    if (privateAddress(host)) throw new Error('Cover host is not public')
    return
  }
  let addresses
  try {
    addresses = await lookup(host, { all: true, verbatim: true })
  } catch {
    throw new Error('Cover host did not resolve')
  }
  if (!addresses.length || addresses.some((entry) => privateAddress(entry.address))) {
    throw new Error('Cover host is not public')
  }
}

/** Checks one hop of a cover fetch and picks the headers it may carry. */
async function resolveCoverTarget(source, target) {
  let absolute
  try {
    absolute = new URL(target)
  } catch {
    throw new Error('Unsupported cover address')
  }

  if (source === 'readarr' || source === 'shelfarr') {
    const configured = String(getSetting(`services.${source}.url`) ?? '').trim()
    const key = String(getSetting(`services.${source}.apiKey`) ?? '').trim()
    if (!configured || !key) throw new Error(`${source} is not configured`)
    let service
    try {
      service = new URL(configured)
    } catch {
      throw new Error(`${source} URL is not valid`)
    }
    if (!['http:', 'https:'].includes(absolute.protocol) || absolute.origin !== service.origin) {
      throw new Error('Cover is not on the configured service host')
    }
    if (source === 'readarr' && !absolute.pathname.startsWith('/MediaCover/')) {
      throw new Error('Unsupported Readarr cover address')
    }
    return {
      url: absolute,
      headers: source === 'readarr' ? { 'x-api-key': key } : { authorization: `Bearer ${key}` },
    }
  }

  await assertPublicCoverHost(absolute)
  return { url: absolute, headers: {} }
}

async function fetchCover(source, target) {
  let currentSource = source
  let currentTarget = target

  for (let hop = 0; hop <= 3; hop += 1) {
    const { url, headers } = await resolveCoverTarget(currentSource, currentTarget)
    const response = await fetch(url, {
      headers: { accept: 'image/*', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location || hop === 3) throw new Error('Too many cover redirects')
      const next = new URL(location, url)
      if (currentSource !== 'url' && next.origin !== url.origin) currentSource = 'url'
      currentTarget = next.href
      continue
    }

    if (!response.ok) {
      const error = new Error(`Cover source answered HTTP ${response.status}`)
      error.status = response.status === 404 ? 404 : 502
      throw error
    }

    const headerType = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (headerType && !headerType.startsWith('image/')) {
      throw new Error('Cover source did not send an image')
    }
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > COVER_MAX_BYTES) throw new Error('Cover is too large')
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > COVER_MAX_BYTES) throw new Error('Cover is too large')
    const type = sniffCoverType(buffer)
    if (!type) throw new Error('Cover source did not send a JPEG, PNG, WebP or GIF image')
    return { buffer, type }
  }

  throw new Error('Too many cover redirects')
}

/**
 * Fetches a book cover the browser cannot load directly. Readarr and Shelfarr
 * covers on their own host get the saved key or token; a public cover URL is
 * checked so a private address cannot be fetched. Pictures are cached under
 * the image cache directory.
 */
export async function serveCover(res, searchParams) {
  const requested = String(searchParams.get('source') ?? '')
  const source = requested === 'readarr' || requested === 'shelfarr' ? requested : 'url'
  const target = String(searchParams.get('url') ?? '').trim()

  const fail = (status, message) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(message)
  }
  if (!target) return fail(400, 'Bad cover request')

  const hash = createHash('sha256').update(`${source}|${target}`).digest('hex').slice(0, 40)
  const directory = join(config.imageCacheDir, 'covers')
  for (const [type, extension] of Object.entries(COVER_TYPES)) {
    const cachePath = join(directory, `${hash}.${extension}`)
    if (!existsSync(cachePath)) continue
    const cached = readFileSync(cachePath)
    res.writeHead(200, {
      'content-type': type,
      'content-length': cached.length,
      'cache-control': 'public, max-age=604800',
    })
    res.end(cached)
    return
  }

  try {
    const { buffer, type } = await fetchCover(source, target)
    const extension = COVER_TYPES[type]
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `${hash}.${extension}`), buffer)
    res.writeHead(200, {
      'content-type': type,
      'content-length': buffer.length,
      'cache-control': 'public, max-age=604800',
    })
    res.end(buffer)
  } catch (error) {
    console.warn(`[discovarr] cover proxy failed: ${error.message}`)
    const httpStatus = error.status === 404 ? 404 : /not public|Unsupported|not configured|not valid|not on the configured/.test(error.message) ? 400 : 502
    fail(httpStatus, error.message)
  }
}
