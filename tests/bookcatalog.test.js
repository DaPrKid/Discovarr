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
import { MediaRequestStatus, MediaStatus } from '../src/constants.js'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const GOOGLE_KEY = 'test-google-books-key'

const VOLUMES = [
  {
    id: 'volume-dune',
    volumeInfo: {
      title: 'Dune',
      authors: ['Frank Herbert'],
      description: 'A desert planet and a family that loses it.',
      publishedDate: '1965-08-01',
      categories: ['Fiction', 'Science Fiction'],
      imageLinks: { thumbnail: 'http://books.example/dune.jpg' },
      pageCount: 412,
      publisher: 'Chilton',
    },
  },
  {
    id: 'volume-messiah',
    volumeInfo: {
      title: 'Dune Messiah',
      authors: ['Frank Herbert'],
      description: 'The second book.',
      // Still to come, so it also has to reach the calendar.
      publishedDate: '2027-01-05',
      categories: ['Fiction'],
      imageLinks: { thumbnail: 'http://books.example/messiah.jpg' },
    },
  },
  {
    id: 'volume-cook',
    volumeInfo: {
      title: 'A Cook Book',
      authors: ['Someone Else'],
      description: 'Food.',
      publishedDate: '2024-03-02',
      categories: ['Cooking'],
    },
  },
  {
    id: 'volume-unfortunate-1',
    volumeInfo: {
      title: 'The Bad Beginning (A Series of Unfortunate Events)',
      authors: ['Lemony Snicket'],
      description: 'First volume.',
      publishedDate: '1999-09-30',
      categories: ['Juvenile Fiction'],
    },
  },
  {
    id: 'volume-unfortunate-2',
    volumeInfo: {
      title: 'The Reptile Room (A Series of Unfortunate Events)',
      authors: ['Lemony Snicket'],
      description: 'Second volume.',
      publishedDate: '1999-10-30',
      categories: ['Juvenile Fiction'],
    },
  },
  {
    id: 'volume-unfortunate-rare',
    volumeInfo: {
      title: 'A Series of Unfortunate Events #1: The Bad Beginning Rare Edition',
      authors: ['Lemony Snicket'],
      description: 'A second printing of the first volume.',
      publishedDate: '2003-05-06',
      categories: ['Juvenile Fiction'],
    },
  },
  {
    id: 'volume-unfortunate-2026-3',
    volumeInfo: {
      title: 'The Wide Window (A Series of Unfortunate Events)',
      authors: ['Lemony Snicket'],
      description: 'A 2026 printing of the third volume.',
      publishedDate: '2026-01-06',
      categories: ['Juvenile Fiction'],
    },
  },
  {
    id: 'volume-unfortunate-2026-4',
    volumeInfo: {
      title: 'The Miserable Mill (A Series of Unfortunate Events)',
      authors: ['Lemony Snicket'],
      description: 'A 2026 printing of the fourth volume.',
      publishedDate: '2026-01-06',
      categories: ['Juvenile Fiction'],
    },
  },
  {
    id: 'volume-testing-1',
    volumeInfo: {
      title: 'The Testing Saga (The Testing Saga, #1)',
      authors: ['Test Author'],
      description: 'First volume.',
      publishedDate: '2001-01-01',
      categories: ['Fiction'],
    },
  },
  {
    id: 'volume-testing-2',
    volumeInfo: {
      title: 'The Testing Saga (The Testing Saga, #2)',
      authors: ['Test Author'],
      description: 'Second volume.',
      publishedDate: '2002-01-01',
      categories: ['Fiction'],
    },
  },
]

const WILD_ROBOT = [
  {
    id: 'volume-wild-robot-collector',
    volumeInfo: {
      title: "The Wild Robot: Collector's Edition",
      authors: ['Peter Brown'],
      description: 'A collector printing of the first Wild Robot book.',
      publishedDate: '2026-01-15',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-collector.jpg' },
      pageCount: 40,
      publisher: 'Bonnier Books',
    },
  },
  {
    id: 'volume-wild-robot-deluxe',
    volumeInfo: {
      title: 'The Wild Robot: A Deluxe Special Edition',
      authors: ['Peter Brown'],
      description: 'A special edition with a foil cover and sprayed edges.',
      publishedDate: '2026-02-17',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-deluxe.jpg' },
      pageCount: 48,
      publisher: 'Bonnier Books',
    },
  },
  {
    id: 'volume-wild-robot-boxed',
    volumeInfo: {
      title: 'The Wild Robot Paperback Boxed Set',
      authors: ['Peter Brown'],
      description: 'Three Wild Robot books in one boxed set.',
      publishedDate: '2025-06-01',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-boxed.jpg' },
      pageCount: 96,
      publisher: 'Bonnier Books',
    },
  },
  {
    id: 'volume-wild-robot-island-1',
    volumeInfo: {
      title: 'The Wild Robot on the Island',
      authors: ['Peter Brown'],
      description: 'The island story.',
      publishedDate: '2025-09-01',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-island.jpg' },
      pageCount: 32,
      publisher: 'Little, Brown',
    },
  },
  {
    id: 'volume-wild-robot-island-2',
    volumeInfo: {
      title: 'The Wild Robot on the Island',
      authors: ['Peter Brown'],
      description: 'The island story, another catalogue listing.',
      publishedDate: '2025-09-01',
      categories: ['Juvenile Fiction'],
      pageCount: 32,
      publisher: 'Little, Brown',
    },
  },
  {
    id: 'volume-wild-robot-protects-1',
    volumeInfo: {
      title: 'The Wild Robot Protects',
      authors: ['Peter Brown'],
      description: 'The robot protects the island.',
      publishedDate: '2025-01-01',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-protects.jpg' },
      pageCount: 36,
      publisher: 'Little, Brown',
    },
  },
  {
    id: 'volume-wild-robot-protects-2',
    volumeInfo: {
      title: 'The Wild Robot Protects',
      authors: ['Peter Brown', 'Kathleen McInerney'],
      description: 'The robot protects the island, another listing.',
      publishedDate: '2025-01-01',
      categories: ['Juvenile Fiction'],
      pageCount: 36,
      publisher: 'Little, Brown',
    },
  },
  {
    id: 'volume-wild-robot-field-guide',
    volumeInfo: {
      title: 'The Wild Robot Field Guide',
      authors: ['Peter Brown'],
      description: 'A guide to the Wild Robot world.',
      publishedDate: '2024-09-03',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-guide.jpg' },
      pageCount: 64,
      publisher: 'Little, Brown',
    },
  },
  {
    id: 'volume-wild-robot-promo',
    volumeInfo: {
      title: 'The Wild Robot: Soon to Be a Major DreamWorks Animation!',
      authors: ['Peter Brown'],
      description: 'The first Wild Robot book with a film cover.',
      publishedDate: '2024-08-01',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-promo.jpg' },
      pageCount: 32,
      publisher: 'Little, Brown',
    },
  },
  {
    id: 'volume-wild-robot-bilingual',
    volumeInfo: {
      title: 'Robot Salvaje (Edición de la Película) / The Wild Robot (Movie Tie-In)',
      authors: ['Peter Brown'],
      description: 'Spanish and English movie tie-in edition.',
      publishedDate: '2024-09-17',
      categories: ['Juvenile Fiction'],
      imageLinks: { thumbnail: 'http://books.example/wild-bilingual.jpg' },
      pageCount: 32,
      publisher: 'Little, Brown',
    },
  },
  {
    id: 'volume-wild-robot-bundle',
    volumeInfo: {
      title: 'Wild Robot (3 Book Series)',
      authors: ['Peter Brown'],
      description: 'A three-book Wild Robot set.',
      publishedDate: '2024-11-01',
      categories: ['Juvenile Fiction'],
      pageCount: 96,
      publisher: 'Little, Brown',
    },
  },
]

const TESTING_DELUXE = [
  {
    id: 'volume-testing-deluxe-main',
    volumeInfo: {
      title: 'The Testing Saga (The Testing Saga, #1)',
      authors: ['Test Author'],
      description: 'First volume.',
      publishedDate: '2001-01-01',
      categories: ['Fiction'],
      imageLinks: { thumbnail: 'http://books.example/testing-1.jpg' },
      pageCount: 300,
      publisher: 'Test Press',
    },
  },
  {
    id: 'volume-testing-deluxe-edition',
    volumeInfo: {
      title: 'The Testing Saga #1: Deluxe Edition',
      authors: ['Test Author'],
      description: 'A deluxe printing of the first volume.',
      publishedDate: '2026-03-01',
      categories: ['Fiction'],
      imageLinks: { thumbnail: 'http://books.example/testing-1-deluxe.jpg' },
      pageCount: 360,
      publisher: 'Test Press',
    },
  },
]

const AUDIOBOOKS = [
  {
    collectionId: 1565808256,
    collectionName: 'Dune (Unabridged)',
    artistName: 'Frank Herbert',
    description: '<b>Audiobook</b> of Dune.',
    releaseDate: '2021-05-04T07:00:00Z',
    primaryGenreName: 'Sci-Fi & Fantasy',
    artworkUrl100: 'https://audio.example/dune/100x100bb.jpg',
  },
]

// More than one Google page, so the pages parameter has something to ask for.
const SAGA = Array.from({ length: 60 }, (_, index) => ({
  id: `volume-saga-${index + 1}`,
  volumeInfo: {
    title: `Saga Volume ${index + 1}`,
    authors: ['Page Author'],
    description: `Part ${index + 1} of the saga.`,
    publishedDate: `${1950 + index}-01-01`,
    categories: ['Fiction'],
  },
}))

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
  // A stand-in for Google Books and Apple Books. Both speak JSON, which is the
  // whole contract the catalogue needs.
  catalog = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://catalog')
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (url.pathname === '/books/v1/volumes') {
      if (url.searchParams.get('key') !== GOOGLE_KEY) {
        return json(400, { error: { message: 'API key not valid' } })
      }
      const query = String(url.searchParams.get('q') ?? '').toLowerCase()
      catalog.lastQuery = query
      const all = query.includes('dune')
        ? VOLUMES.filter((volume) => volume.volumeInfo.title.includes('Dune'))
                  : query.includes('saga')
            ? SAGA
            : query.includes('testing')
              ? TESTING_DELUXE
              : query.includes('wild deluxe')
                ? WILD_ROBOT.filter((volume) => volume.id === 'volume-wild-robot-deluxe')
                : query.includes('wild robot')
                  ? WILD_ROBOT
                  : VOLUMES
      const start = Math.max(0, Number(url.searchParams.get('startIndex')) || 0)
      const max = Math.min(40, Math.max(1, Number(url.searchParams.get('maxResults')) || 40))
      return json(200, { totalItems: all.length, items: all.slice(start, start + max) })
    }

    if (url.pathname === '/search') {
      if (url.searchParams.get('media') !== 'audiobook') return json(400, { error: 'media is required' })
      const term = String(url.searchParams.get('term') ?? '').toLowerCase()
      catalog.lastAudioQuery = url.searchParams.get('term')
      const results = term.includes('dune') ? AUDIOBOOKS : []
      return json(200, { resultCount: results.length, results })
    }

    json(404, {})
  })

  const catalogPort = await freePort()
  await new Promise((resolve) => catalog.listen(catalogPort, '127.0.0.1', resolve))

  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-catalog-'))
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
      // The key is saved on the settings page by the first test, not here.
      GOOGLE_BOOKS_API_KEY: '',
      GOOGLE_BOOKS_BASE_URL: `http://127.0.0.1:${catalogPort}/books/v1`,
      AUDIOBOOK_BASE_URL: `http://127.0.0.1:${catalogPort}/search`,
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
})

after(() => {
  server?.kill('SIGTERM')
  catalog?.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('the Google Books key is saved under General API keys', async () => {
  const saved = await postForm('/settings', {
    settingsSection: 'general',
    settingsTab: 'general',
    googleBooksApiKey: GOOGLE_KEY,
  })
  assert.ok([302, 303].includes(saved.status), `expected a redirect, got ${saved.status}`)

  const html = await (await get('/settings?tab=general')).text()
  assert.match(html, /<legend>API keys<\/legend>/)
  assert.match(html, /name="googleBooksApiKey"/)
  assert.match(html, new RegExp(`value="${GOOGLE_KEY}"`))

  const integrations = await (await get('/settings?tab=integrations')).text()
  assert.doesNotMatch(integrations, /name="googleBooksApiKey"/)

  const health = await (await fetch(`${baseUrl}/api/v1/health`)).json()
  assert.equal(health.books, true)
})

test('the Books tab fills itself from Google Books without Readarr', async () => {
  const html = await (await get('/books')).text()

  assert.equal(catalog.lastQuery, 'subject:fiction')
  assert.match(html, /Dune Messiah/)
  assert.match(html, /A Cook Book/)
  assert.match(html, /<span class="tab-label">Books<\/span>/)
  // The shelf carries its sections in Browse and a Request button on a card,
  // with no label saying which catalogue supplied the row.
  assert.match(html, /class="browse-nav"/)
  assert.match(html, /href="\/books\?type=book"/)
  assert.match(html, /href="\/books\?type=audiobook"/)
  assert.match(html, /Recommendations/)
  assert.match(html, /data-search-auto/)
  assert.match(html, /action="\/media\/\d+\/request"/)
  assert.doesNotMatch(html, /Google Books<\/a>/)
  // The cover link Google sends over http is upgraded.
  assert.match(html, /https:\/\/books\.example\/dune\.jpg/)
})

test('a search brings in audiobooks from Apple Books', async () => {
  const html = await (await get('/books?q=Dune')).text()

  assert.equal(catalog.lastAudioQuery, 'Dune')
  assert.match(html, /Dune \(Unabridged\)/)
  assert.match(html, /Audiobook · Frank Herbert/)
  assert.doesNotMatch(html, /Apple Books<\/a>/)
  // A book from an earlier browse does not survive a search that does not name it.
  assert.doesNotMatch(html, /A Cook Book/)
})

test('the pager moves the shelf and the load-more button is gone', async () => {
  const first = await (await get('/books?q=Saga')).text()

  // The first answer holds 40 rows; the newest book of the 60 is still to come.
  assert.doesNotMatch(first, /Saga Volume 60/)
  assert.doesNotMatch(first, /Load more results/)
  assert.doesNotMatch(first, /href="\/books\?q=Saga&pages=2"/)

  const second = await (await get('/books?q=Saga&pages=2')).text()
  assert.match(second, /Saga Volume 60/)
  assert.doesNotMatch(second, /Load more results/)

  // A section change keeps the pages the shelf has loaded.
  assert.match(second, /href="\/books\?q=Saga&type=book&pages=2"/)
  assert.match(second, /name="pages" value="2"/)
  // The pager that replaces the button sits in the center of the page.
  assert.match(second, /class="pager pager-center"/)
})

test('the Books page switches between ebooks and audiobooks from Browse', async () => {
  const all = await (await get('/books?q=Dune')).text()
  assert.match(all, /href="\/books\?q=Dune&type=book"/)
  assert.match(all, /href="\/books\?q=Dune&type=audiobook"/)
  assert.match(all, /class="browse-nav"/)
  assert.match(all, /class="filter-rail"/)
  assert.match(all, /name="type"/)

  const onlyAudio = await (await get('/books?q=Dune&type=audiobook')).text()
  assert.match(onlyAudio, /<h1>Audiobooks<\/h1>/)
  assert.match(onlyAudio, /Dune \(Unabridged\)/)
  assert.doesNotMatch(onlyAudio, /<a class="media-title"[^>]*>Dune<\/a>/)

  const onlyBooks = await (await get('/books?q=Dune&type=book')).text()
  assert.match(onlyBooks, /<h1>Ebooks<\/h1>/)
  assert.match(onlyBooks, /<a class="media-title"[^>]*>Dune<\/a>/)
  assert.doesNotMatch(onlyBooks, /Dune \(Unabridged\)/)
})

test('book covers from Google and Apple are allowed by the page policy', async () => {
  const response = await get('/books')
  assert.match(response.headers.get('content-security-policy'), /img-src 'self' data: https:/)
})

test('the book API and detail page read the same catalogue', async () => {
  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const dune = books.results.find((item) => item.title === 'Dune')
  assert.ok(dune, 'Dune should be in the book catalogue')
  assert.equal(dune.catalogId, 'volume-dune')
  assert.equal(dune.mediaType, 'book')

  const detail = await (await get(`/media/${dune.id}`)).text()
  assert.match(detail, /Open on Google Books/)
  assert.match(detail, /Catalogue/)
  assert.match(detail, /Publisher/)
  assert.match(detail, /Chilton/)
  assert.match(detail, /412 pages/)
  // The page mirrors a film page: the request is the main action, and the
  // author's other books sit under it.
  assert.match(detail, /type="submit">Request<\/button>/)
  assert.match(detail, /More by <a class="inline-link" href="\/books\/author\?name=Frank%20Herbert">Frank Herbert<\/a>/)
  assert.match(detail, /Dune Messiah/)

  const audio = await (await get('/api/v1/media?type=audiobook&limit=100')).json()
  const audiobook = audio.results.find((item) => item.title === 'Dune (Unabridged)')
  assert.ok(audiobook, 'the audiobook should be in the catalogue')
  assert.equal(audiobook.catalogId, '1565808256')

  const audioDetail = await (await get(`/media/${audiobook.id}`)).text()
  assert.match(audioDetail, /Open on Apple Books/)
})

test('the API search imports books too, so the television sees them', async () => {
  const data = await (await get('/api/v1/search?type=book&query=Dune')).json()
  assert.ok(data.results.some((item) => item.title === 'Dune'))
})

test('the API search matches the author and keeps audiobooks in an all-search', async () => {
  const byAuthor = await (await get('/api/v1/search?type=book&query=Frank%20Herbert')).json()
  assert.ok(byAuthor.results.some((item) => item.title === 'Dune'))

  const all = await (await get('/api/v1/search?type=all&query=Dune')).json()
  assert.ok(all.results.some((item) => item.mediaType === 'book'))
  assert.ok(all.results.some((item) => item.mediaType === 'audiobook'))
})

test('an unreleased book reaches the calendar', async () => {
  const html = await (await get('/calendar?month=2027-01')).text()
  assert.match(html, /Dune Messiah/)
  assert.match(html, /cal-item-book/)
})

test('a catalogue card files a request like any other title', async () => {
  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const dune = books.results.find((item) => item.title === 'Dune')
  assert.ok(dune, 'Dune should be in the book catalogue')

  const shelf = await (await get('/books?q=Dune')).text()
  assert.match(shelf, new RegExp(`action="/media/${dune.id}/request"`))
  assert.doesNotMatch(shelf, />Google Books</)

  const created = await fetch(`${baseUrl}/api/v1/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ mediaId: dune.id }),
  })
  assert.equal(created.status, 201)
  // Readarr is not set up in this suite, so the request is approved and waits
  // for a librarian instead of being refused.
  assert.equal((await created.json()).request.status, MediaRequestStatus.APPROVED)

  const detail = await (await get(`/media/${dune.id}`)).text()
  assert.match(detail, /Requested/)

  // A second search shows the book as requested instead of offering the
  // request button again.
  const searched = await (await get('/books?q=Dune')).text()
  assert.match(searched, /badge-pending">Requested/)
  assert.doesNotMatch(searched, new RegExp(`action="/media/${dune.id}/request"`))

  // Requested keeps the book with its request and a visible ribbon; the
  // unrequested same-author book stays out of the section.
  const requestedSection = await (await get('/books?section=requested')).text()
  assert.match(requestedSection, /<h1>Requested books<\/h1>/)
  assert.match(requestedSection, /class="request-ribbon" title="Requested">Requested/)
  assert.match(requestedSection, /class="media-title" href="\/media\/\d+">Dune<\/a>/)
  assert.doesNotMatch(requestedSection, /class="media-title" href="\/media\/\d+">Dune Messiah<\/a>/)

  // The Recommendations section follows the author of that request.
  const suggestions = await (await get('/books?section=recommendations')).text()
  assert.match(suggestions, /Book recommendations/)
  assert.match(suggestions, /<h1>Book recommendations<\/h1>/)
  // Dune was asked for, so only the author's other book is suggested.
  assert.match(suggestions, /class="media-title" href="\/media\/\d+">Dune Messiah/)
  assert.doesNotMatch(suggestions, /class="media-title" href="\/media\/\d+">Dune<\/a>/)
})

test('a requested catalogue book stays marked Requested beside a library copy', async () => {
  const db = new DatabaseSync(join(dataDir, 'db.sqlite'))
  let ownedId
  try {
    const created = db
      .prepare(
        `INSERT INTO media (tmdb_id, media_type, title, overview, release_date, genres, author, status, created_at)
         VALUES (?, 'book', 'Dune', 'A desert planet and a family that loses it.', '1965-08-01', '[]', 'Frank Herbert', ?, ?)`
      )
      .run(990001, MediaStatus.UNKNOWN, new Date().toISOString())
    ownedId = Number(created.lastInsertRowid)
  } finally {
    db.close()
  }

  try {
    const html = await (await get('/books?q=Dune')).text()
    // The library copy replaces the catalogue row, but the active request from
    // the catalogue row still travels with it.
    assert.match(html, /class="badge badge-pending">Requested/)
    assert.doesNotMatch(html, new RegExp(`action="/media/${ownedId}/request"`))
  } finally {
    const cleanup = new DatabaseSync(join(dataDir, 'db.sqlite'))
    try {
      cleanup.prepare('DELETE FROM media WHERE id = ?').run(ownedId)
    } finally {
      cleanup.close()
    }
  }
})

test('a bad key shows a readable error instead of a broken shelf', async () => {
  await postForm('/settings', {
    settingsSection: 'general',
    settingsTab: 'general',
    googleBooksApiKey: 'wrong-key',
  })

  // The first import for this query was cached under the working key, so a new
  // word forces a fresh call to the stand-in.
  const html = await (await get('/books?q=Horror')).text()
  assert.match(html, /Google Books: API key not valid/)
  assert.match(html, /<h1>Books<\/h1>/)
  assert.match(html, /Online book search failed\. Showing books already on your local shelf/)
  assert.match(html, /No local book matches these filters\. Online search could not add more results\./)

  // Restore the key for any later test.
  await postForm('/settings', {
    settingsSection: 'general',
    settingsTab: 'general',
    googleBooksApiKey: GOOGLE_KEY,
  })
})

test('a series without volume numbers names the run and lists every book', async () => {
  const found = await (await get('/books?q=Unfortunate')).text()
  // Only matching catalogue results stay, so unrelated books from the same
  // catalogue batch do not appear in the search.
  assert.doesNotMatch(found, /A Cook Book/)
  assert.doesNotMatch(found, /Testing Saga/)

  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const first = books.results.find(
    (item) => item.title === 'The Bad Beginning (A Series of Unfortunate Events)'
  )
  const second = books.results.find(
    (item) => item.title === 'The Reptile Room (A Series of Unfortunate Events)'
  )
  assert.ok(first && second, 'both volumes should reach the shelf')

  const detail = await (await get(`/media/${first.id}`)).text()
  // The bracket names the whole run, not only its first word.
  assert.match(detail, />A Series of Unfortunate Events</)
  // The card shows the collection of the book on screen: its 1999 printing.
  assert.match(detail, /2 books · 1999 collection/)
  assert.match(detail, /The Reptile Room/)
  assert.doesNotMatch(detail, /The Wide Window/)
  assert.doesNotMatch(detail, /2026 collection/)

  // The 2026 reprint is its own collection, so its page lists only that set.
  const reprint = books.results.find(
    (item) => item.title === 'The Wide Window (A Series of Unfortunate Events)'
  )
  const reprintDetail = await (await get(`/media/${reprint.id}`)).text()
  assert.match(reprintDetail, /2 books · 2026 collection/)
  assert.match(reprintDetail, /The Miserable Mill/)
  assert.doesNotMatch(reprintDetail, /The Reptile Room/)
  // A limited printing of this book sits at the bottom of the page instead.
  assert.match(detail, /Editions of this book/)
  assert.match(detail, /class="book-editions panel"[\s\S]*The Bad Beginning Rare Edition/)
  assert.doesNotMatch(detail, /Editions &amp; collections/)
})

test('book editions fold into one card and open onto their own details', async () => {
  const html = await (await get('/books?q=wild%20robot')).text()
  const titles = [...html.matchAll(/class="media-title"[^>]*>([^<]+)</g)].map((match) => match[1])

  // The Wild Robot edition group, the two island rows, the two protects rows
  // and the field guide become four cards: one per work with clean base names.
  assert.equal(titles.length, 4)
  assert.deepEqual(
    titles.sort(),
    ['The Wild Robot', 'The Wild Robot Field Guide', 'The Wild Robot Protects', 'The Wild Robot on the Island'].sort()
  )
  assert.equal((html.match(/>The Wild Robot on the Island<\/a>/g) ?? []).length, 1)
  assert.equal((html.match(/>The Wild Robot Protects<\/a>/g) ?? []).length, 1)
  assert.doesNotMatch(html, /class="media-title"[^>]*>The Wild Robot: A Deluxe Special Edition</)
  assert.doesNotMatch(html, /class="media-title"[^>]*>The Wild Robot Paperback Boxed Set</)

  // A search with only one edition row still shows the clean book name.
  const single = await (await get('/books?q=wild%20deluxe')).text()
  const singleTitles = [...single.matchAll(/class="media-title"[^>]*>([^<]+)</g)].map((match) => match[1])
  assert.deepEqual(singleTitles, ['The Wild Robot'])

  // A numbered volume and its unnumbered deluxe edition stay one card with
  // the volume number kept in the clean title.
  const numbered = await (await get('/books?q=testing')).text()
  const numberedTitles = [...numbered.matchAll(/class="media-title"[^>]*>([^<]+)</g)].map(
    (match) => match[1]
  )
  // Volume 2 was already on the shelf from the earlier browse, so it stays a
  // separate card and only the edition group folds into the clean title.
  assert.deepEqual(
    numberedTitles.sort(),
    ['The Testing Saga #1', 'The Testing Saga (The Testing Saga, #2)'].sort()
  )
  const numberedBooks = await (await get('/api/v1/media?type=book&limit=100')).json()
  const numberedDeluxe = numberedBooks.results.find(
    (item) => item.title === 'The Testing Saga #1: Deluxe Edition'
  )
  const numberedDetail = await (await get(`/media/${numberedDeluxe.id}`)).text()
  assert.match(numberedDetail, /What is different:/)
  assert.match(numberedDetail, /The Testing Saga #1: Deluxe Edition/)
  assert.match(numberedDetail, /The Testing Saga \(The Testing Saga, #1\)/)

  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const deluxe = books.results.find((item) => item.title === 'The Wild Robot: A Deluxe Special Edition')
  assert.ok(deluxe, 'the deluxe edition should be on the shelf')

  const detail = await (await get(`/media/${deluxe.id}`)).text()
  // The edition page shows that edition's own title and description.
  assert.match(detail, /<h1>The Wild Robot: A Deluxe Special Edition<\/h1>/)
  assert.match(detail, /A special edition with a foil cover and sprayed edges\./)
  // It says how it differs from the main edition and links back to it.
  assert.match(detail, /What is different:/)
  assert.match(detail, /A Deluxe Special Edition/)
  assert.match(detail, /published in 2026 instead of 2024/)
  assert.match(detail, /48 pages instead of 32/)
  assert.match(detail, /a different description/)
  assert.match(detail, /a different cover/)
  assert.match(detail, /href="\/media\/\d+">The Wild Robot: Soon to Be a Major DreamWorks Animation!<\/a>/)
  // The bottom section lists the distinct editions together, one row each.
  const editions = detail.slice(detail.indexOf('class="book-editions panel"'))
  assert.match(editions, /Editions of this book/)
  assert.match(editions, /The Wild Robot: Collector(?:&#39;|')s Edition/)
  assert.match(editions, /The Wild Robot Paperback Boxed Set/)
  assert.match(editions, /Wild Robot \(3 Book Series\)/)
  assert.match(editions, /Main edition/)
  assert.match(editions, /This edition/)
  assert.doesNotMatch(editions, /The Wild Robot on the Island/)

  // The author page also has one card per work.
  const author = await (await get('/books/author?name=Peter%20Brown')).text()
  const authorTitles = [...author.matchAll(/class="media-title"[^>]*>([^<]+)</g)]
  assert.equal(authorTitles.length, 4)
})

test('a series page lists every volume and requests one or all', async () => {
  await (await get('/books?q=Testing Saga')).text()

  const books = await (await get('/api/v1/media?type=book&limit=100')).json()
  const first = books.results.find((item) => item.title === 'The Testing Saga (The Testing Saga, #1)')
  const second = books.results.find((item) => item.title === 'The Testing Saga (The Testing Saga, #2)')
  assert.ok(first && second, 'both volumes should reach the shelf')

  const detail = await (await get(`/media/${first.id}`)).text()
  // The series sits beside the book like a film's collection: every volume
  // with a tick, and one button for the ticked books.
  assert.match(detail, /class="collection-side panel book-series"/)
  assert.match(detail, />The Testing Saga</)
  assert.match(detail, /2 books in this series/)
  assert.match(detail, /data-select-all/)
  assert.match(detail, /action="\/books\/series\/request"/)
  assert.match(detail, /Request selected/)
  assert.match(detail, /This book/)
  assert.equal((detail.match(/name="ids"/g) ?? []).length, 2)

  // "Request all" asks for the other volume, not the book already open.
  const filed = await postForm('/books/series/request', {
    seriesId: String(first.id),
    all: '1',
    returnTo: `/media/${first.id}`,
  })
  assert.ok([302, 303].includes(filed.status), `expected a redirect, got ${filed.status}`)
  const notice = new URL(filed.headers.get('location'), baseUrl).searchParams.get('notice')
  assert.equal(notice, '1 of 1 book requested')

  const after = await (await get(`/media/${first.id}`)).text()
  // The series row now reads as requested, so the tick is locked.
  assert.match(after, /· Requested/)
  assert.match(after, /disabled data-series-book/)
})

test('a book search without a key still finds local books and says online search is off', async () => {
  await postForm('/settings', {
    settingsSection: 'general',
    settingsTab: 'general',
    googleBooksApiKey: '',
  })
  try {
    const html = await (await get('/books?q=Dune')).text()
    assert.match(html, /Online book search is off\. Showing books already on your local shelf/)
    assert.match(html, /class="media-title" href="\/media\/\d+">Dune<\/a>/)
  } finally {
    await postForm('/settings', {
      settingsSection: 'general',
      settingsTab: 'general',
      googleBooksApiKey: GOOGLE_KEY,
    })
  }
})

test('a page view does not overwrite a catalogue row linked to a library', async () => {
  const db = new DatabaseSync(join(dataDir, 'db.sqlite'))
  let rowId
  try {
    const row = db.prepare('SELECT id FROM media WHERE catalog_id = ? AND media_type = ?').get('volume-cook', 'book')
    assert.ok(row, 'the cook book should be on the shelf already')
    rowId = row.id
    db.prepare('UPDATE media SET title = ?, external_id = ?, status = ? WHERE id = ?').run(
      'A Cook Book (library edit)',
      'shelf-42',
      5,
      rowId
    )
  } finally {
    db.close()
  }

  await (await get('/books?q=cook')).text()

  const check = new DatabaseSync(join(dataDir, 'db.sqlite'))
  try {
    const row = check.prepare('SELECT title, external_id, status FROM media WHERE id = ?').get(rowId)
    assert.equal(row.title, 'A Cook Book (library edit)')
    assert.equal(row.external_id, 'shelf-42')
    assert.equal(row.status, 5)
  } finally {
    check.close()
  }
})
