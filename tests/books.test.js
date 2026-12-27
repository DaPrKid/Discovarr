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
const API_KEY = 'readarr-api-key'
const BOOKS = [
  {
    id: 101,
    title: 'Dune',
    foreignBookId: '1',
    authorTitle: 'Frank Herbert',
    genres: ['Science Fiction'],
    overview: 'A desert planet and a family that loses it.',
    releaseDate: '1965-08-01T00:00:00Z',
    monitored: true,
    images: [{ coverType: 'cover', remoteUrl: 'https://covers.example/dune.jpg' }],
    statistics: { bookFileCount: 1 },
  },
  {
    id: 102,
    title: 'Dune Messiah',
    foreignBookId: '2',
    authorTitle: 'Frank Herbert',
    genres: ['Science Fiction'],
    overview: 'The second book.',
    // Still to come, so it also has to reach the calendar.
    releaseDate: '2027-01-05T00:00:00Z',
    monitored: false,
    images: [{ coverType: 'cover', remoteUrl: 'https://covers.example/messiah.jpg' }],
    statistics: { bookFileCount: 0 },
  },
]

let server
let readarr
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

before(async () => {
  // A stand-in Readarr: /api/v1, not /api/v3, which is the mistake this suite
  // would catch if the service were pointed at the wrong base path.
  readarr = createHttpServer((req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end('{"message":"unauthorized"}')
    }

    const url = new URL(req.url, 'http://readarr')
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.method === 'GET' && url.pathname === '/MediaCover/104.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    }

    if (url.pathname === '/api/v1/system/status') return json(200, { version: '0.3.1' })
    if (url.pathname === '/api/v1/rootfolder') return json(200, [{ path: '/books', freeSpace: 1000 }])
    if (url.pathname === '/api/v1/qualityprofile') return json(200, [{ id: 1, name: 'eBook' }])
    if (req.method === 'GET' && url.pathname === '/api/v1/book') return json(200, BOOKS)
    if (req.method === 'GET' && url.pathname === '/api/v1/book/lookup') {
      return json(200, [
        {
          id: 0,
          foreignBookId: '3',
          title: 'The Left Hand of Darkness',
          titleSlug: 'the-left-hand-of-darkness',
          author: { id: 501, authorName: 'Ursula K. Le Guin' },
          images: [],
        },
      ])
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/book') {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        readarr.createdBody = JSON.parse(raw || '{}')
        readarr.created = {
          id: 103,
          title: 'The Left Hand of Darkness',
          foreignBookId: '3',
          authorTitle: 'Ursula K. Le Guin',
          genres: ['Science Fiction'],
          overview: 'A lone envoy on a frozen world.',
          releaseDate: '1969-03-01T00:00:00Z',
          monitored: true,
          images: [],
          statistics: { bookFileCount: 0 },
        }
        BOOKS.push(readarr.created)
        json(201, readarr.created)
      })
      return
    }
    if (url.pathname === '/api/v1/queue') return json(200, { records: [] })

    if (url.pathname.startsWith('/api/v1/book/')) {
      const id = Number(url.pathname.split('/').pop())

      if (req.method === 'GET') {
        const book = BOOKS.find((candidate) => candidate.id === id)
        return book ? json(200, book) : json(404, {})
      }

      if (req.method === 'PUT') {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          readarr.lastBookPut = { id, body: JSON.parse(raw || '{}') }
          json(202, readarr.lastBookPut.body)
        })
        return
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/command') {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        readarr.lastCommand = JSON.parse(raw || '{}')
        json(201, { id: 1, ...readarr.lastCommand })
      })
      return
    }

    json(404, {})
  })

  const arrPort = await freePort()
  await new Promise((resolve) => readarr.listen(arrPort, '127.0.0.1', resolve))
  readarr.url = `http://127.0.0.1:${arrPort}`

  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-books-'))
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
  readarr?.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('Readarr answers on /api/v1 and its folders and profiles load', async () => {
  const html = await (
    await postForm('/settings/test/readarr', {
      appName: 'Discovarr',
      readarrEnabled: 'on',
      readarrUrl: readarr.url,
      readarrApiKey: API_KEY,
    })
  ).text()

  assert.match(html, /Readarr 0\.3\.1 is reachable/)
  assert.match(html, /1 root folder\(s\) and 1 profile\(s\) loaded/)
  assert.match(html, /service-icon service-icon-readarr/)

  const settings = await (await fetch(`${baseUrl}/api/v1/settings`, { headers: { cookie } })).json()
  assert.equal(settings.services.readarr.enabled, true)
  assert.equal(settings.services.readarr.configured, true)
})

test('a sync mirrors the Readarr shelf with a real file state', async () => {
  const response = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
  assert.equal(response.status, 200)

  const data = await (await fetch(`${baseUrl}/api/v1/media?type=book`, { headers: { cookie } })).json()
  assert.equal(data.totalResults, 2)

  const dune = data.results.find((item) => item.title === 'Dune')
  const messiah = data.results.find((item) => item.title === 'Dune Messiah')
  assert.ok(dune && messiah)
  assert.equal(dune.status, MediaStatus.AVAILABLE)
  assert.equal(messiah.status, MediaStatus.UNKNOWN)
  assert.equal(dune.posterPath, 'https://covers.example/dune.jpg')
})

test('book search matches the author as well as the title', async () => {
  const data = await (
    await fetch(`${baseUrl}/api/v1/search?type=book&query=${encodeURIComponent('Frank Herbert')}`, {
      headers: { cookie },
    })
  ).json()
  assert.ok(data.results.some((item) => item.title === 'Dune'))
})

test('a catalogue book sent to Readarr is updated by the sync, not duplicated', async () => {
  // A Google Books row has a negative catalogue id and no Readarr id yet.
  const db = new DatabaseSync(join(dataDir, 'db.sqlite'))
  let mediaId
  try {
    db.prepare(
      `INSERT INTO media (tmdb_id, media_type, title, overview, release_date, genres, author, publisher, page_count, status, created_at, catalog_id)
       VALUES (?, 'book', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      -424242,
      'The Left Hand of Darkness',
      'A lone envoy on a frozen world.',
      '1969-03-01',
      '["Science Fiction"]',
      'Ursula K. Le Guin',
      'Ace Books',
      304,
      0,
      new Date().toISOString(),
      'google-left-hand'
    )
    mediaId = db.prepare('SELECT id FROM media WHERE tmdb_id = ? AND media_type = ?').get(-424242, 'book').id
  } finally {
    db.close()
  }

  const created = await fetch(`${baseUrl}/api/v1/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ mediaId }),
  })
  assert.equal(created.status, 201)
  assert.equal((await created.json()).request.status, MediaRequestStatus.APPROVED)
  assert.equal(readarr.createdBody.title, 'The Left Hand of Darkness')
  assert.equal(readarr.createdBody.authorId, 501)
  assert.equal(readarr.createdBody.monitored, true)

  // The file arrives in Readarr; the next sync has to close the request on the
  // same catalogue row instead of adding a second book under Readarr's id.
  readarr.created.statistics.bookFileCount = 1
  const synced = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
  assert.equal(synced.status, 200)

  const shelf = await (
    await fetch(`${baseUrl}/api/v1/media?type=book&q=${encodeURIComponent('Left Hand')}`, {
      headers: { cookie },
    })
  ).json()
  assert.equal(shelf.totalResults, 1)
  const row = shelf.results[0]
  assert.equal(row.id, mediaId)
  assert.equal(row.tmdbId, -424242)
  assert.equal(row.catalogId, 'google-left-hand')
  assert.equal(row.publisher, 'Ace Books')
  assert.equal(row.pageCount, 304)
  assert.equal(row.status, MediaStatus.AVAILABLE)

  const check = new DatabaseSync(join(dataDir, 'db.sqlite'))
  try {
    const request = check.prepare('SELECT status FROM requests WHERE media_id = ? ORDER BY id DESC LIMIT 1').get(mediaId)
    assert.equal(request.status, MediaRequestStatus.COMPLETED)
  } finally {
    check.close()
  }
})

test('an unknown type no longer returns the whole catalog', async () => {
  // The TV used to ask for `type=book` against a server that turned an unknown
  // type into "all", which drew every film and show twice as a book shelf.
  const audiobooks = await (
    await fetch(`${baseUrl}/api/v1/media?type=audiobook`, { headers: { cookie } })
  ).json()
  assert.equal(audiobooks.totalResults, 0)
})

test('the books page shows the shelf, the author and the remote cover', async () => {
  const html = await (await fetch(`${baseUrl}/books`, { headers: { cookie } })).text()
  assert.match(html, /Dune Messiah/)
  assert.match(html, /Frank Herbert/)
  assert.match(html, /https:\/\/covers\.example\/messiah\.jpg/)
  assert.match(html, /href="\/books"/)
  // The shelf carries its own Browse and Filters columns, like Discover.
  assert.match(html, /class="browse-nav"/)
  assert.match(html, /class="filter-rail"/)
  // Authors are no longer a switch: the rail keeps the genre, the years and
  // the sort order only.
  assert.doesNotMatch(html, /name="author"/)
  assert.match(html, /name="genre"/)
  // Ebooks and audiobooks are sections in Browse, not a tab row.
  assert.match(html, /href="\/books\?type=book"/)
  assert.match(html, /href="\/books\?type=audiobook"/)
  assert.match(html, /Recommendations/)
  assert.match(html, /name="type"/)
  assert.doesNotMatch(html, /class="tabs"/)
  assert.doesNotMatch(html, /Upcoming/)

  // The tab row carries Books next to Cinema, and Settings moved to the
  // account menu where it does not take a tab.
  const nav = html.match(/<nav class="nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? ''
  assert.match(nav, />Books</)
  assert.match(nav, />Cinema</)
  assert.doesNotMatch(nav, />Discover</)
  assert.doesNotMatch(nav, />Settings</)
})

test('the books page filters by format and author', async () => {
  const ebooks = await (await fetch(`${baseUrl}/books?type=book`, { headers: { cookie } })).text()
  assert.match(ebooks, /Dune<\/a>/)
  assert.match(ebooks, /Dune Messiah/)

  const audio = await (await fetch(`${baseUrl}/books?type=audiobook`, { headers: { cookie } })).text()
  assert.doesNotMatch(audio, /Dune Messiah/)

  const byAuthor = await (
    await fetch(`${baseUrl}/books?author=Frank+Herbert`, { headers: { cookie } })
  ).text()
  assert.match(byAuthor, /Dune Messiah/)

  const byGenre = await (
    await fetch(`${baseUrl}/books?genre=Science+Fiction`, { headers: { cookie } })
  ).text()
  assert.match(byGenre, /Dune Messiah/)
})

test('a book that is not out yet appears on the calendar', async () => {
  const html = await (
    await fetch(`${baseUrl}/calendar?month=2027-01`, { headers: { cookie } })
  ).text()
  assert.match(html, /Dune Messiah/)
  assert.match(html, /Book/)
})

test('the TV search finds a book by title', async () => {
  const data = await (
    await fetch(`${baseUrl}/api/v1/search?query=Messiah&type=book`, { headers: { cookie } })
  ).json()
  assert.equal(data.results.length, 1)
  assert.equal(data.results[0].title, 'Dune Messiah')
})

test('the integration panel is one Books section for either app', async () => {
  const html = await (
    await fetch(`${baseUrl}/settings?tab=integrations`, { headers: { cookie } })
  ).text()
  assert.match(html, /<h2>Books<\/h2>/)
  assert.match(html, /service-icon-readarr/)
  assert.doesNotMatch(html, /<h2>Readarr<\/h2>/)
  assert.doesNotMatch(html, /<h2>Shelfarr<\/h2>/)
  assert.match(html, /name="bookApp"/)
  assert.match(html, /name="bookUrl"/)
  assert.doesNotMatch(html, /name="readarrUrl"/)
  assert.match(html, /search:read,requests:write/)
})

test('clearing notifications returns to the page the bell was on', async () => {
  const response = await fetch(`${baseUrl}/notifications/clear`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, referer: `${baseUrl}/books?status=upcoming` },
  })
  assert.equal(response.status, 303)
  assert.equal(response.headers.get('location'), '/books?status=upcoming')
})

test('a book page links its author and saves the book to the watchlist', async () => {
  const catalog = await (
    await fetch(`${baseUrl}/api/v1/media?type=book&q=Dune`, { headers: { cookie } })
  ).json()
  const dune = catalog.results.find((item) => item.title === 'Dune')
  assert.ok(dune, 'expected the synced book')

  const detail = await (await fetch(`${baseUrl}/media/${dune.id}`, { headers: { cookie } })).text()
  // The author name opens the page that lists every book by that author.
  assert.match(detail, /href="\/books\/author\?name=Frank%20Herbert"/)
  assert.match(detail, /action="\/watchlist\/toggle"/)
  assert.match(detail, /Save to watchlist/)
  // Readarr holds the file, so the page says the book is available.
  assert.match(detail, /Available/)

  const author = await (
    await fetch(`${baseUrl}/books/author?name=Frank+Herbert`, { headers: { cookie } })
  ).text()
  assert.match(author, /<h1>Frank Herbert<\/h1>/)
  assert.match(author, /Dune Messiah/)

  const saved = await postForm('/watchlist/toggle', {
    tmdbId: String(dune.tmdbId),
    mediaType: 'book',
    title: 'Dune',
    returnTo: `/media/${dune.id}`,
  })
  assert.ok([302, 303].includes(saved.status), `expected a redirect, got ${saved.status}`)

  // The watchlist switches between films and series, and books.
  const books = await (
    await fetch(`${baseUrl}/watchlist?type=books`, { headers: { cookie } })
  ).text()
  assert.match(books, /class="watch-tab is-active" href="\/watchlist\?type=books"/)
  assert.match(books, /class="media-title" href="\/media\/\d+">Dune<\/a>/)

  const media = await (
    await fetch(`${baseUrl}/watchlist?type=media`, { headers: { cookie } })
  ).text()
  assert.doesNotMatch(media, /class="media-title" href="\/media\/\d+">Dune<\/a>/)
})

test('requesting a missing book monitors it in Readarr and searches', async () => {
  const catalog = await (
    await fetch(`${baseUrl}/api/v1/media?type=book&q=Messiah`, { headers: { cookie } })
  ).json()
  const book = catalog.results[0]
  assert.ok(book, 'expected the synced book')

  const created = await fetch(`${baseUrl}/api/v1/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ mediaId: book.id }),
  })
  assert.equal(created.status, 201)

  const data = await created.json()
  // The administrator has auto-approval, so the request is dispatched in the
  // same call and comes back approved.
  assert.equal(data.request.status, MediaRequestStatus.APPROVED)
  assert.equal(readarr.lastBookPut.id, 102)
  assert.equal(readarr.lastBookPut.body.monitored, true)
  assert.deepEqual(readarr.lastCommand, { name: 'BookSearch', bookIds: [102] })

  const shelf = await (await fetch(`${baseUrl}/media/${book.id}`, { headers: { cookie } })).text()
  assert.match(shelf, /Requested/)
})

test('the Books panel switches to Shelfarr in place', async () => {
  const saved = await postForm('/settings', {
    settingsSection: 'integrations',
    settingsTab: 'integrations',
    bookApp: 'shelfarr',
    bookEnabledSubmitted: '1',
    bookEnabled: 'on',
    bookUrl: 'http://192.168.1.20:8787',
    bookApiKey: 'shf_saved',
  })
  assert.equal(saved.status, 303)

  const html = await (
    await fetch(`${baseUrl}/settings?tab=integrations`, { headers: { cookie } })
  ).text()
  assert.match(html, /<h2>Books<\/h2>/)
  assert.match(html, /<option value="shelfarr" selected>/)
  assert.match(html, /name="bookApiKey"[^>]*value="shf_saved"/)
  assert.doesNotMatch(html, /formaction="\/settings\/options\/book"/)

  const settings = await (await fetch(`${baseUrl}/api/v1/settings`, { headers: { cookie } })).json()
  assert.equal(settings.services.shelfarr.enabled, true)
  assert.equal(settings.services.shelfarr.configured, true)
  assert.equal(settings.services.readarr.enabled, false)

  // Shelfarr has no folders or profiles to load.
  const options = await (
    await postForm('/settings/options/book', {
      settingsSection: 'integrations',
      bookApp: 'shelfarr',
      bookUrl: 'http://192.168.1.20:8787',
      bookApiKey: 'shf_saved',
    })
  ).text()
  assert.match(options, /Shelfarr keeps its own folders/)
})

test('a Readarr relative cover loads through the local cover proxy', async () => {
  // The Shelfarr test switched the Books panel away from Readarr.
  const enabled = await postForm('/settings', {
    settingsSection: 'integrations',
    settingsTab: 'integrations',
    bookApp: 'readarr',
    bookEnabledSubmitted: '1',
    bookEnabled: 'on',
    bookUrl: readarr.url,
    bookApiKey: API_KEY,
  })
  assert.equal(enabled.status, 303)

  BOOKS.push({
    id: 104,
    title: 'Relative Cover Book',
    authorTitle: 'Cover Author',
    genres: [],
    overview: 'A cover that Readarr serves on its own host.',
    releaseDate: '2020-01-01T00:00:00Z',
    monitored: false,
    images: [{ coverType: 'cover', url: '/MediaCover/104.jpg' }],
    statistics: { bookFileCount: 0 },
  })

  try {
    const response = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
    assert.equal(response.status, 200)

    const data = await (
      await fetch(`${baseUrl}/api/v1/media?type=book&q=${encodeURIComponent('Relative Cover')}`, {
        headers: { cookie },
      })
    ).json()
    const row = data.results.find((item) => item.title === 'Relative Cover Book')
    assert.ok(row)
    const coverUrl = `${readarr.url}/MediaCover/104.jpg`
    const expected = `/img/cover?source=readarr&url=${encodeURIComponent(coverUrl)}`
    assert.equal(row.posterPath, expected)

    const html = await (await fetch(`${baseUrl}/books`, { headers: { cookie } })).text()
    assert.match(html, /\/img\/cover\?source=readarr&amp;url=/)
    assert.doesNotMatch(html, /\/img\/w342\/MediaCover/)

    // The proxy adds Readarr's API key and returns the picture bytes.
    const image = await fetch(`${baseUrl}${expected}`, { headers: { cookie } })
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/jpeg')
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))

    // A public cover URL on a private address is refused.
    const blocked = await fetch(
      `${baseUrl}/img/cover?source=url&url=${encodeURIComponent('http://127.0.0.1:1/private.jpg')}`
    )
    assert.equal(blocked.status, 400)
  } finally {
    BOOKS.pop()
  }
})

test('a catalogue book Readarr already held closes its request and keeps one book state', async () => {
  BOOKS.push({
    id: 105,
    title: 'The Dispossessed',
    authorTitle: 'Ursula K. Le Guin',
    genres: ['Science Fiction'],
    overview: 'An ambiguous utopia.',
    releaseDate: '1974-05-01T00:00:00Z',
    monitored: true,
    images: [],
    statistics: { bookFileCount: 1 },
  })

  try {
    // Readarr sync first makes its own shelf row for the book it already holds.
    let response = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
    assert.equal(response.status, 200)

    const db = new DatabaseSync(join(dataDir, 'db.sqlite'))
    let catalogueId
    let nativeId
    try {
      const adminId = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get().id
      const now = new Date().toISOString()
      db.prepare(
        `INSERT INTO media (tmdb_id, media_type, title, overview, release_date, genres, author, status, created_at, catalog_id, external_id)
         VALUES (?, 'book', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(-515151, 'The Dispossessed', 'An ambiguous utopia.', '1974-05-01', '["Science Fiction"]', 'Ursula K. Le Guin', 3, now, 'google-dispossessed', '105')
      catalogueId = db.prepare('SELECT id FROM media WHERE tmdb_id = ? AND media_type = ?').get(-515151, 'book').id
      nativeId = db.prepare('SELECT id FROM media WHERE tmdb_id = ? AND media_type = ?').get(105, 'book').id
      db.prepare(
        `INSERT INTO requests (media_id, user_id, status, created_at, updated_at) VALUES (?, ?, 2, ?, ?)`
      ).run(catalogueId, adminId, now, now)
    } finally {
      db.close()
    }

    response = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
    assert.equal(response.status, 200)

    const check = new DatabaseSync(join(dataDir, 'db.sqlite'))
    try {
      const linked = check.prepare('SELECT status FROM media WHERE id = ?').get(catalogueId)
      const native = check.prepare('SELECT status FROM media WHERE id = ?').get(nativeId)
      const request = check.prepare('SELECT status FROM requests WHERE media_id = ? ORDER BY id DESC LIMIT 1').get(catalogueId)
      assert.equal(linked.status, MediaStatus.AVAILABLE)
      assert.equal(native.status, MediaStatus.AVAILABLE)
      assert.equal(request.status, MediaRequestStatus.COMPLETED)
    } finally {
      check.close()
    }
  } finally {
    BOOKS.pop()
  }
})
