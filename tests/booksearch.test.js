import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MediaStatus } from '../src/constants.js'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const GOOGLE_KEY = 'test-google-books-key'

const DUNE_ISBN13 = {
  id: 'volume-dune-isbn13',
  volumeInfo: {
    title: 'Dune',
    authors: ['Frank Herbert'],
    description: 'A desert planet and a family that loses it.',
    publishedDate: '1965-08-01',
    categories: ['Fiction', 'Science Fiction'],
    pageCount: 412,
    publisher: 'Chilton',
  },
}

const COOK = {
  id: 'volume-cook',
  volumeInfo: {
    title: 'A Cook Book',
    authors: ['Someone Else'],
    description: 'Food.',
    publishedDate: '2024-03-02',
    categories: ['Cooking'],
  },
}

const HOBBIT_DOC = {
  key: '/works/OL789W',
  title: 'The Hobbit',
  author_name: ['J. R. R. Tolkien'],
  first_publish_year: 1937,
  cover_i: 789,
  subject: ['Fiction', 'Fantasy'],
  publisher: ['Allen & Unwin'],
  number_of_pages_median: 310,
  first_sentence: ['In a hole in the ground there lived a hobbit.'],
}

const MARTIAN_DOC = {
  key: '/works/OL123W',
  title: 'The Martian',
  author_name: ['Andy Weir'],
  first_publish_year: 2011,
  cover_i: 123,
  subject: ['Fiction', 'Science Fiction'],
  publisher: ['Crown'],
  number_of_pages_median: 369,
  first_sentence: ['I am pretty much screwed.'],
}

let server
let catalog
let baseUrl
let dataDir
let cookie

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/v1/health`)
      if (response.ok) return
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('server did not become healthy')
}

function postForm(path, fields) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams(fields),
  })
}

function get(path) {
  return fetch(`${baseUrl}${path}`, { headers: { cookie } })
}

before(async () => {
  // Stand-ins for Google Books, Apple Books and Open Library.
  catalog = {
    googleQueries: [],
    appleTerms: [],
    olQueries: [],
  }
  const fake = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://catalog')
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (url.pathname === '/books/v1/volumes') {
      if (url.searchParams.get('key') !== GOOGLE_KEY) {
        return json(400, { error: { message: 'API key not valid' } })
      }
      const query = String(url.searchParams.get('q') ?? '')
      catalog.googleQueries.push(query)
      catalog.lastQuery = query
      if (query === 'isbn:9780441172719') {
        return json(200, { totalItems: 1, items: [DUNE_ISBN13] })
      }
      if (query === 'subject:fiction') {
        return json(200, { totalItems: 1, items: [COOK] })
      }
      return json(200, { totalItems: 0 })
    }

    if (url.pathname === '/search') {
      const term = String(url.searchParams.get('term') ?? '')
      catalog.appleTerms.push(term)
      catalog.lastAudioQuery = term
      return json(200, { resultCount: 0, results: [] })
    }

    if (url.pathname === '/search.json') {
      const query = String(url.searchParams.get('q') ?? '')
      catalog.olQueries.push(query)
      catalog.lastOpenLibraryQuery = query
      if (query === 'isbn:054792822X') {
        return json(200, { numFound: 1, docs: [HOBBIT_DOC] })
      }
      if (query === 'id_amazon:B003JTHWKU') {
        return json(200, { numFound: 1, docs: [MARTIAN_DOC] })
      }
      return json(200, { numFound: 0, docs: [] })
    }

    json(404, {})
  })
  catalog.server = fake

  const catalogPort = await freePort()
  await new Promise((resolve) => fake.listen(catalogPort, '127.0.0.1', resolve))

  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-booksearch-'))
  const port = await freePort()
  baseUrl = `http://127.0.0.1:${port}`

  server = spawn(process.execPath, ['src/server.js'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATABASE_FILE: join(dataDir, 'db.sqlite'),
      IMAGE_CACHE_DIR: join(dataDir, 'images'),
      ADMIN_PASSWORD: 'secret123',
      SEED_DEMO_USER: 'false',
      DEMO_AUTO_LOGIN: '',
      GOOGLE_BOOKS_API_KEY: '',
      GOOGLE_BOOKS_BASE_URL: `http://127.0.0.1:${catalogPort}/books/v1`,
      AUDIOBOOK_BASE_URL: `http://127.0.0.1:${catalogPort}/search`,
      OPEN_LIBRARY_BASE_URL: `http://127.0.0.1:${catalogPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.resume()
  server.stderr.resume()

  await waitForHealth()

  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'secret123' }),
  })
  cookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')).split(';')[0]

  const saved = await postForm('/settings', {
    settingsSection: 'general',
    settingsTab: 'general',
    googleBooksApiKey: GOOGLE_KEY,
  })
  assert.ok([302, 303].includes(saved.status), `expected a redirect, got ${saved.status}`)
})

after(() => {
  server?.kill('SIGTERM')
  catalog?.server?.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('an ISBN-13 search asks the catalogue by ISBN and shows only that book', async () => {
  // Another browse fills the local shelf with an unrelated book first.
  const browse = await (await get('/books')).text()
  assert.equal(catalog.lastQuery, 'subject:fiction')
  assert.match(browse, /A Cook Book/)

  const html = await (await get('/books?q=978-0-441-17271-9')).text()
  assert.equal(catalog.lastQuery, 'isbn:9780441172719')
  assert.match(html, /Search title, author, ISBN or ASIN/)
  assert.match(html, /class="media-title" href="\/media\/\d+">Dune<\/a>/)
  assert.doesNotMatch(html, /A Cook Book/)

  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const dune = books.results.find((item) => item.catalogId === 'volume-dune-isbn13')
  assert.ok(dune, 'the ISBN-13 volume should be imported')

  const detail = await (await get(`/media/${dune.id}`)).text()
  assert.match(detail, /Open on Google Books/)
  // The media page uses the Cinema wording and shared action row.
  assert.match(detail, /class="media-actions detail-actions request-actions"/)
  assert.match(detail, /type="submit">Request<\/button>/)
  assert.doesNotMatch(detail, /Request book/)

  const api = await (await get('/api/v1/search?type=book&query=978-0-441-17271-9')).json()
  assert.ok(
    api.results.some((item) => item.catalogId === 'volume-dune-isbn13'),
    `ISBN-13 API search returned ${JSON.stringify(api.results)}`
  )
})

test('an ISBN-10 search finds the book through Open Library', async () => {
  const html = await (await get('/books?q=0-547-92822-X')).text()
  assert.equal(catalog.googleQueries.at(-1), 'isbn:054792822X')
  assert.equal(catalog.appleTerms.at(-1), '9780547928227')
  assert.equal(catalog.lastOpenLibraryQuery, 'isbn:054792822X')
  assert.match(html, /class="media-title" href="\/media\/\d+">The Hobbit<\/a>/)

  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const hobbit = books.results.find((item) => item.catalogId === 'ol-/works/OL789W')
  assert.ok(hobbit, 'the Open Library edition should be imported')

  const detail = await (await get(`/media/${hobbit.id}`)).text()
  assert.match(detail, /Open on Open Library/)
  assert.match(detail, /href="https:\/\/openlibrary\.org\/works\/OL789W"/)
})

test('an ASIN search goes straight to Open Library', async () => {
  const googleCount = catalog.googleQueries.length
  const html = await (await get('/books?q=ASIN%3A%20B003JTHWKU')).text()

  assert.equal(catalog.googleQueries.length, googleCount, 'Google Books has no ASIN field')
  assert.equal(catalog.appleTerms.at(-1), 'B003JTHWKU')
  assert.equal(catalog.lastOpenLibraryQuery, 'id_amazon:B003JTHWKU')
  assert.match(html, /class="media-title" href="\/media\/\d+">The Martian<\/a>/)

  const api = await (await get('/api/v1/search?type=book&query=B003JTHWKU')).json()
  assert.ok(
    api.results.some((item) => item.title === 'The Martian' && item.catalogId === 'ol-/works/OL123W'),
    `ASIN API search returned ${JSON.stringify(api.results)}`
  )
})

test('a number with a broken ISBN checksum is searched as plain text', async () => {
  const googleCount = catalog.googleQueries.length
  const olCount = catalog.olQueries.length
  const html = await (await get('/books?q=9780441172718')).text()

  assert.equal(catalog.googleQueries.length, googleCount + 1)
  assert.equal(catalog.lastQuery, '9780441172718')
  assert.equal(catalog.olQueries.length, olCount, 'Open Library is only for real identifiers')
  assert.doesNotMatch(html, /class="media-title" href="\/media\/\d+">Dune<\/a>/)
})

test('the Available only checkbox keeps only downloaded books on the shelf', async () => {
  const db = new DatabaseSync(join(dataDir, 'db.sqlite'))
  try {
    db.prepare('UPDATE media SET status = ? WHERE catalog_id = ?').run(
      MediaStatus.AVAILABLE,
      'volume-dune-isbn13'
    )
  } finally {
    db.close()
  }

  const html = await (await get('/books?available=1')).text()
  assert.match(html, /name="available" value="1" checked/)
  assert.match(html, /Available only/)
  assert.match(html, /class="media-title" href="\/media\/\d+">Dune<\/a>/)
  assert.match(html, /class="badge badge-available">Available<\/span>/)
  assert.doesNotMatch(html, /The Martian/)
  assert.doesNotMatch(html, /The Hobbit/)
  assert.doesNotMatch(html, /A Cook Book/)

  // The available book page shows Available rather than another Request button.
  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const dune = books.results.find((item) => item.catalogId === 'volume-dune-isbn13')
  const detail = await (await get(`/media/${dune.id}`)).text()
  assert.match(detail, /class="media-actions detail-actions book-available-row"/)
  assert.match(detail, /class="badge badge-available">Available<\/span>/)
  assert.doesNotMatch(detail, /action="\/media\/\d+\/request"/)
})
