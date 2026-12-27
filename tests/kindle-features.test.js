import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MediaStatus } from '../src/constants.js'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const SHELFARR_TOKEN = 'shf_features'
const READARR_TOKEN = 'rdr_features'
const DUNE_BYTES = Buffer.from('DUNE EPUB BYTES FOR KINDLE\n')
const BROKEN_BYTES = Buffer.from('BROKEN EPUB BYTES\n')
const AUTO_BYTES = Buffer.from('AUTO ARRIVAL EPUB BYTES\n')
const READARR_BYTES = Buffer.from('LOCAL READARR EPUB BYTES\n')
const COVER_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

const shelfarrBooks = [
  {
    id: 42,
    foreign_id: 'OL1W',
    title: 'Dune Messiah',
    author_name: 'Frank Herbert',
    media_type: 'ebook',
    overview: 'Paul Atreides walks the desert.',
    release_date: '1969-10-15',
    status: 'available',
    hasFile: true,
    cover_url: 'https://covers.example/dune.jpg',
    files: [
      {
        id: 7,
        book_id: 42,
        path: '/books/Frank Herbert/Dune Messiah/Dune Messiah.epub',
        size: DUNE_BYTES.length,
        format: 'epub',
      },
    ],
  },
  {
    id: 43,
    foreign_id: 'OL2W',
    title: 'Broken Book',
    author_name: 'Broken Author',
    media_type: 'ebook',
    overview: 'A book whose file download fails.',
    release_date: '2020-01-01',
    status: 'available',
    hasFile: true,
    cover_url: '/covers/broken.png',
    files: [
      {
        id: 8,
        book_id: 43,
        path: '/books/Broken Author/Broken Book.epub',
        size: BROKEN_BYTES.length,
        format: 'epub',
      },
    ],
  },
]

const autoBook = {
  id: 50,
  foreign_id: 'OL5W',
  title: 'Auto Arrival',
  author_name: 'Ada Author',
  media_type: 'ebook',
  overview: 'A requested book that arrives later.',
  release_date: '2024-04-01',
  status: 'available',
  hasFile: true,
  files: [
    {
      id: 9,
      book_id: 50,
      path: '/books/Ada Author/Auto Arrival/Auto Arrival.epub',
      size: AUTO_BYTES.length,
      format: 'epub',
    },
  ],
}

const readarrBooks = [
  {
    id: 7,
    title: 'Local Readarr Book',
    authorTitle: 'Local Author',
    overview: 'A book Readarr holds on disk.',
    releaseDate: '2022-05-05',
    monitored: true,
    rootFolderPath: '/readarr',
    genres: ['Fiction'],
    images: [],
    statistics: { bookFileCount: 1 },
    bookFiles: [
      {
        id: 1,
        path: '/readarr/Local Author/Local Readarr Book/Local Readarr Book.epub',
        size: READARR_BYTES.length,
      },
    ],
  },
]

const shelfarrFail = new Set()

let server
let fake
let smtp
let baseUrl
let dataDir
let bookFolder
let cookie

function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer()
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

async function waitFor(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

function get(path, using = cookie) {
  return fetch(`${baseUrl}${path}`, { headers: { cookie: using }, redirect: 'manual' })
}

function postForm(path, fields, using = cookie) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { cookie: using, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  })
}

async function statusFor(mediaId) {
  const response = await get(`/api/v1/kindle/status?mediaId=${mediaId}`)
  assert.equal(response.status, 200)
  return response.json()
}

function startSmtp() {
  return new Promise((resolve) => {
    const messages = []

    const listener = createNetServer((socket) => {
      socket.setEncoding('utf8')
      socket.write('220 test.local ESMTP ready\r\n')

      let buffer = ''
      let inData = false
      let body = ''

      socket.on('data', (chunk) => {
        buffer += chunk
        let index
        while ((index = buffer.indexOf('\r\n')) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          if (inData) {
            if (line === '.') {
              inData = false
              messages.push(body)
              body = ''
              socket.write('250 2.0.0 queued\r\n')
            } else {
              body += `${line}\n`
            }
            continue
          }
          const upper = line.toUpperCase()
          if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
            socket.write('250-test.local\r\n250 SIZE 10240000\r\n')
          } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
            socket.write('250 2.1.0 ok\r\n')
          } else if (upper === 'DATA') {
            inData = true
            body = ''
            socket.write('354 end with a lone dot\r\n')
          } else if (upper === 'QUIT') {
            socket.write('221 2.0.0 bye\r\n')
            socket.end()
          } else {
            socket.write('250 ok\r\n')
          }
        }
      })
      socket.on('error', () => {})
    })

    listener.listen(0, '127.0.0.1', () => {
      resolve({ listener, port: listener.address().port, messages })
    })
  })
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-kindle-features-'))
  bookFolder = join(dataDir, 'books')
  mkdirSync(join(bookFolder, 'Local Author', 'Local Readarr Book'), { recursive: true })
  writeFileSync(join(bookFolder, 'Local Author', 'Local Readarr Book', 'Local Readarr Book.epub'), READARR_BYTES)

  fake = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://fake')
    const json = (_res, status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (url.pathname.startsWith('/api/v1/')) {
      if (req.headers['x-api-key'] !== READARR_TOKEN) return json(res, 401, { error: 'Bad Readarr key' })
      if (url.pathname === '/api/v1/book') return json(res, 200, readarrBooks)
      const detail = /^\/api\/v1\/book\/(\d+)$/.exec(url.pathname)
      if (detail) {
        const book = readarrBooks.find((entry) => entry.id === Number(detail[1]))
        return book ? json(res, 200, book) : json(res, 404, { error: 'Book not found' })
      }
      return json(res, 404, { error: 'not found' })
    }

    if (req.headers.authorization !== `Bearer ${SHELFARR_TOKEN}`) {
      return json(res, 401, { error: 'Bad Shelfarr token' })
    }
    if (url.pathname === '/covers/broken.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(COVER_BYTES.length) })
      return res.end(COVER_BYTES)
    }
    if (url.pathname === '/api/books' && url.searchParams.get('filter') === 'available') {
      return json(res, 200, shelfarrBooks)
    }
    const fileMatch = /^\/api\/books\/(\d+)\/file$/.exec(url.pathname)
    if (fileMatch) {
      const id = Number(fileMatch[1])
      if (shelfarrFail.has(id)) return json(res, 500, { error: 'The ebook file is missing on disk' })
      const book = shelfarrBooks.find((candidate) => candidate.id === id)
      if (!book) return json(res, 404, { error: 'Book not found' })
      const bytes = id === 42 ? DUNE_BYTES : id === 50 ? AUTO_BYTES : BROKEN_BYTES
      const filename = `${book.title}.epub`
      res.writeHead(200, {
        'content-type': 'application/epub+zip',
        'content-disposition': `attachment; filename="${filename}"`,
        'content-length': String(bytes.length),
      })
      return res.end(bytes)
    }
    const bookMatch = /^\/api\/books\/(\d+)$/.exec(url.pathname)
    if (bookMatch) {
      const book = shelfarrBooks.find((candidate) => candidate.id === Number(bookMatch[1]))
      return book ? json(res, 200, book) : json(res, 404, { error: 'Book not found' })
    }
    json(res, 404, { error: 'not found' })
  })

  const fakePort = await freePort()
  await new Promise((resolve) => fake.listen(fakePort, '127.0.0.1', resolve))
  fake.url = `http://127.0.0.1:${fakePort}`

  smtp = await startSmtp()
  const port = await freePort()
  baseUrl = `http://127.0.0.1:${port}`

  server = spawn(process.execPath, ['src/server.js'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATABASE_FILE: join(dataDir, 'discovarr.db'),
      IMAGE_CACHE_DIR: join(dataDir, 'images'),
      ADMIN_PASSWORD: 'kindlepass',
      ADMIN_EMAIL: 'owner@example.com',
      ADMIN_USERNAME: 'owner',
      SEED_DEMO_USER: 'false',
      DEMO_AUTO_LOGIN: '',
      TMDB_API_KEY: '',
      GOOGLE_BOOKS_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.resume()
  server.stderr.resume()

  await waitForHealth()

  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'kindlepass' }),
  })
  assert.equal(login.status, 200)
  cookie = String(login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')).split(';')[0]
})

after(() => {
  server?.kill('SIGTERM')
  fake?.close()
  smtp?.listener.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('Books settings adds the book folder, auto-send switch and send history', async () => {
  const page = await (await get('/settings?tab=books')).text()
  assert.match(page, /name="booksEmailFolder"/)
  assert.match(page, /Send a requested book to Kindle when it becomes available/)
  assert.match(page, /Send history/)
  assert.match(page, /No books sent yet/)

  const shelfarrSaved = await postForm('/settings', {
    settingsSection: 'integrations',
    settingsTab: 'integrations',
    bookApp: 'shelfarr',
    bookEnabledSubmitted: '1',
    bookEnabled: 'on',
    bookUrl: fake.url,
    bookApiKey: SHELFARR_TOKEN,
  })
  assert.equal(shelfarrSaved.status, 303)

  const saved = await postForm('/settings', {
    settingsSection: 'books',
    settingsTab: 'books',
    booksEmailSubmitted: '1',
    booksEmailEnabled: 'on',
    booksEmailAuto: 'on',
    booksEmailFolder: bookFolder,
    smtpHost: '127.0.0.1',
    smtpPort: String(smtp.port),
    smtpSecurity: 'none',
    smtpFrom: 'discovarr@example.com',
    smtpFromName: 'Discovarr',
    smtpVerifyTls: 'on',
  })
  assert.equal(saved.status, 303)

  const current = (await (await get('/api/v1/settings')).json()).settings
  assert.equal(current['books.email.enabled'], 'true')
  assert.equal(current['books.email.auto'], 'true')
  assert.equal(current['books.email.folder'], bookFolder)

  await postForm('/settings/books/recipients', { email: 'first@kindle.com', label: 'My Kindle', makeDefault: 'on' })
  await postForm('/settings/books/recipients', { email: 'second@kindle.com', label: 'Partner' })

  const listed = await (await get('/settings?tab=books')).text()
  assert.match(listed, /first@kindle\.com[\s\S]*?Default/)
  assert.match(listed, /second@kindle\.com/)
})

test('a synced Shelfarr book lets the user pick an address and shows the send state', async () => {
  const synced = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
  assert.equal(synced.status, 200)

  const shelf = await (await get('/api/v1/media?type=book')).json()
  const dune = shelf.results.find((item) => item.title === 'Dune Messiah')
  const broken = shelf.results.find((item) => item.title === 'Broken Book')
  assert.ok(dune && broken)

  // Shelfarr covers are kept: https loads directly, a cover on Shelfarr's
  // own host goes through the cover proxy with its token.
  assert.equal(dune.posterPath, 'https://covers.example/dune.jpg')
  assert.equal(broken.posterPath, `/img/cover?source=shelfarr&url=${encodeURIComponent(`${fake.url}/covers/broken.png`)}`)
  const brokenCover = await fetch(`${baseUrl}${broken.posterPath}`, { headers: { cookie } })
  assert.equal(brokenCover.status, 200)
  assert.equal(brokenCover.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await brokenCover.arrayBuffer()), COVER_BYTES)

  const booksPage = await (await get('/books')).text()
  assert.match(booksPage, /<select class="kindle-recipient" name="recipient"/)
  assert.match(booksPage, /<option value="first@kindle\.com" selected>My Kindle — first@kindle\.com<\/option>/)
  assert.match(booksPage, /<option value="second@kindle\.com">Partner — second@kindle\.com<\/option>/)
  assert.match(booksPage, /title="Send to first@kindle\.com"/)
  assert.match(booksPage, /data-barcode-scan hidden/)
  assert.match(booksPage, /data-barcode-dialog/)
  assert.match(booksPage, /data-barcode-video/)
  assert.match(booksPage, /data-kindle-send/)
  assert.match(booksPage, /topbar-search/)
  assert.match(booksPage, /https:\/\/covers\.example\/dune\.jpg/)
  assert.match(booksPage, /\/img\/cover\?source=shelfarr&amp;url=/)

  const detail = await (await get(`/media/${dune.id}`)).text()
  assert.match(detail, /<select class="kindle-recipient" name="recipient"/)
  assert.match(detail, /Send to Kindle/)

  // Save ids for the next tests.
  globalThis.kindleIds = { dune: dune.id, broken: broken.id }
  globalThis.kindleBooksPage = booksPage
})

test('Send to Kindle sends to the picked address and the status endpoint and history update', async () => {
  const { dune } = globalThis.kindleIds
  const before = smtp.messages.length

  const response = await postForm(`/media/${dune}/send-kindle`, {
    returnTo: '/books',
    recipient: 'second@kindle.com',
  })
  assert.equal(response.status, 303)
  const location = decodeURIComponent(String(response.headers.get('location')))
  assert.match(location, /Sending “Dune Messiah” to second@kindle\.com/)

  assert.ok(await waitFor(() => smtp.messages.length > before), 'no ebook mail arrived')
  const message = smtp.messages[smtp.messages.length - 1]
  assert.match(message, /To: <second@kindle\.com>/)
  assert.match(message, /Subject: Discovarr: Dune Messiah/)
  assert.match(message, /Content-Disposition: attachment; filename="Dune Messiah\.epub"/)
  assert.ok(message.includes(DUNE_BYTES.toString('base64')))

  assert.ok(await waitFor(async () => (await statusFor(dune)).state === 'sent'))
  const state = await statusFor(dune)
  assert.equal(state.label, 'Sent')
  assert.equal(state.recipient, 'second@kindle.com')

  const page = await (await get(`/media/${dune}`)).text()
  assert.match(page, />Sent<\/button>/)
  assert.match(page, /class="btn btn-sm btn-kindle is-sent"/)
  assert.match(page, /Sent to second@kindle\.com\. Press to send again\./)

  const settingsPage = await (await get('/settings?tab=books')).text()
  assert.match(settingsPage, /Dune Messiah/)
  assert.match(settingsPage, /second@kindle\.com/)
  assert.match(settingsPage, /Dune Messiah\.epub/)
  assert.match(settingsPage, /badge badge-approved">sent/)
  assert.doesNotMatch(settingsPage, new RegExp(`/settings/books/sends/${state.sendId}/retry`))
})

test('Send to Kindle rejects an address that is not in the list', async () => {
  const { dune } = globalThis.kindleIds
  const before = smtp.messages.length
  const response = await postForm(`/media/${dune}/send-kindle`, {
    returnTo: '/books',
    recipient: 'stranger@example.com',
  })
  assert.equal(response.status, 303)
  const location = decodeURIComponent(String(response.headers.get('location')))
  assert.match(location, /err=/)
  assert.match(location, /Choose an email address from the list/)
  assert.equal(smtp.messages.length, before)
})

test('a failed send appears in Send history and Retry sends it again', async () => {
  const { broken } = globalThis.kindleIds
  shelfarrFail.add(43)
  const response = await postForm(`/media/${broken}/send-kindle`, {
    returnTo: '/books',
    recipient: 'first@kindle.com',
  })
  assert.equal(response.status, 303)
  assert.deepEqual(
    await (async () => {
      await waitFor(async () => (await statusFor(broken)).state === 'failed')
      return (await statusFor(broken)).state
    })(),
    'failed'
  )

  const failedState = await statusFor(broken)
  assert.equal(failedState.label, 'Failed')
  assert.match(failedState.error, /HTTP 500/)

  const failedPage = await (await get('/settings?tab=books')).text()
  assert.match(failedPage, /Broken Book/)
  assert.match(failedPage, /badge badge-danger">failed/)
  assert.match(failedPage, /HTTP 500/)
  assert.match(failedPage, new RegExp(`action="/settings/books/sends/${failedState.sendId}/retry"`))
  assert.match(failedPage, />Retry<\/button>/)

  shelfarrFail.delete(43)
  const before = smtp.messages.length
  const retry = await postForm(`/settings/books/sends/${failedState.sendId}/retry`, {})
  assert.equal(retry.status, 303)
  assert.match(decodeURIComponent(String(retry.headers.get('location'))), /Sending “Broken Book” to first@kindle\.com/)

  assert.ok(await waitFor(() => smtp.messages.length > before), 'the retry did not send mail')
  const message = smtp.messages[smtp.messages.length - 1]
  assert.match(message, /To: <first@kindle\.com>/)
  assert.match(message, /Subject: Discovarr: Broken Book/)
  assert.match(message, /filename="Broken Book\.epub"/)

  assert.ok(await waitFor(async () => (await statusFor(broken)).state === 'sent'))
  const last = await statusFor(broken)
  assert.notEqual(last.sendId, failedState.sendId)

  const page = await (await get('/settings?tab=books')).text()
  assert.match(page, /badge badge-danger">failed/)
  assert.match(page, /badge badge-approved">sent/)
})

test('auto-send emails a requested book to the default address when it arrives', async () => {
  // A requested book already in the shelf, waiting for the next sync to find
  // its file in Shelfarr. Seeded directly so the test controls the arrival.
  const db = new DatabaseSync(join(dataDir, 'discovarr.db'))
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const now = new Date().toISOString()
    const info = db
      .prepare(
        `INSERT INTO media (tmdb_id, media_type, title, overview, release_date, genres, status, created_at, external_id, author)
        VALUES (?, 'book', ?, ?, ?, '[]', ?, ?, ?, ?)`
      )
      .run(5001, 'Auto Arrival', 'A requested book that arrives later.', '2024-04-01', MediaStatus.UNKNOWN, now, 50, 'Ada Author')
    db.prepare(
      `INSERT INTO requests (media_id, user_id, status, created_at, updated_at) VALUES (?, 1, 1, ?, ?)`
    ).run(Number(info.lastInsertRowid), now, now)
  } finally {
    db.close()
  }

  shelfarrBooks.push(autoBook)
  const before = smtp.messages.length
  const synced = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
  assert.equal(synced.status, 200)

  assert.ok(await waitFor(() => smtp.messages.length > before), 'the auto-send never emailed the book')
  const message = smtp.messages[smtp.messages.length - 1]
  assert.match(message, /To: <first@kindle\.com>/)
  assert.match(message, /Subject: Discovarr: Auto Arrival/)
  assert.match(message, /filename="Auto Arrival\.epub"/)
  assert.ok(message.includes(AUTO_BYTES.toString('base64')))

  const shelf = await (await get('/api/v1/media?type=book')).json()
  const arrived = shelf.results.find((item) => item.title === 'Auto Arrival')
  assert.ok(arrived)
  assert.equal(arrived.status, MediaStatus.AVAILABLE)
  assert.ok(await waitFor(async () => (await statusFor(arrived.id)).state === 'sent'))

  assert.ok(
    await waitFor(async () => {
      const html = await (await get('/notifications')).text()
      return html.includes('“Auto Arrival” sent to first@kindle.com')
    }),
    'the auto-send notification should be listed'
  )
  const logs = await (await get('/settings?tab=logs')).text()
  assert.match(logs, /kindle\.auto/)
  assert.match(logs, /kindle\.sent/)
  const booksSettings = await (await get('/settings?tab=books')).text()
  assert.match(booksSettings, /Auto Arrival/)
  assert.match(booksSettings, /Auto Arrival\.epub/)
})

test('Readarr books send from the local Book folder and show in one search', async () => {
  // Switch the single Books panel from Shelfarr to Readarr.
  const switched = await postForm('/settings', {
    settingsSection: 'integrations',
    settingsTab: 'integrations',
    bookApp: 'readarr',
    bookEnabledSubmitted: '1',
    bookEnabled: 'on',
    bookUrl: fake.url,
    bookApiKey: READARR_TOKEN,
  })
  assert.equal(switched.status, 303)

  const synced = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
  assert.equal(synced.status, 200)

  const shelf = await (await get('/api/v1/media?type=book')).json()
  const local = shelf.results.find((item) => item.title === 'Local Readarr Book')
  assert.ok(local)
  assert.equal(local.status, MediaStatus.AVAILABLE)

  const booksPage = await (await get('/books')).text()
  assert.match(booksPage, /Local Readarr Book/)
  assert.match(booksPage, /Send to Kindle/)

  const before = smtp.messages.length
  const sent = await postForm(`/media/${local.id}/send-kindle`, { returnTo: '/books' })
  assert.equal(sent.status, 303)
  assert.match(decodeURIComponent(String(sent.headers.get('location'))), /Sending “Local Readarr Book” to first@kindle\.com/)

  assert.ok(await waitFor(() => smtp.messages.length > before), 'Readarr book mail never arrived')
  const message = smtp.messages[smtp.messages.length - 1]
  assert.match(message, /To: <first@kindle\.com>/)
  assert.match(message, /Subject: Discovarr: Local Readarr Book/)
  assert.match(message, /Content-Disposition: attachment; filename="Local Readarr Book\.epub"/)
  assert.ok(message.includes(READARR_BYTES.toString('base64')))

  assert.ok(await waitFor(async () => (await statusFor(local.id)).state === 'sent'))
  const history = await (await get('/settings?tab=books')).text()
  assert.match(history, /Local Readarr Book\.epub/)
  assert.match(history, /badge badge-approved">sent/)

  // One search box: the header form is on every page, and a query on Discover
  // returns the book beside film results.
  const general = await (await get('/settings?tab=general')).text()
  assert.match(general, /class="search topbar-search"/)
  assert.match(general, /placeholder="Search films, series, books"/)
  assert.match(general, /data-suggest="\/search\/suggest"/)

  const results = await (await get('/?q=Local+Readarr')).text()
  assert.match(results, /Results for “Local Readarr”/)
  assert.match(results, /Local Readarr Book/)
  assert.match(results, /data-kindle-send/)

  const suggestions = await (await get('/search/suggest?q=Local+Readarr')).json()
  assert.ok(
    suggestions.results.some((item) => item.title === 'Local Readarr Book' && item.meta.startsWith('Book')),
    'the header suggestions should include the book'
  )
})

test('each account saves one Kindle email and the admin can switch between all addresses', async () => {
  const created = await postForm('/settings/users', {
    username: 'reader',
    email: 'reader@example.com',
    password: 'readerpass',
    role: 'user',
  })
  assert.equal(created.status, 303)

  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'reader', password: 'readerpass' }),
  })
  assert.equal(login.status, 200)
  const readerCookie = String(login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')).split(';')[0]

  const account = await (await get('/account', readerCookie)).text()
  assert.match(account, /Kindle email/)
  assert.match(account, /action="\/account\/kindle-email"/)

  const invalid = await postForm('/account/kindle-email', { kindleEmail: 'not-an-email' }, readerCookie)
  assert.equal(invalid.status, 303)
  assert.match(decodeURIComponent(String(invalid.headers.get('location'))), /err=/)
  assert.doesNotMatch(await (await get('/account', readerCookie)).text(), /value="not-an-email"/)

  const saved = await postForm('/account/kindle-email', { kindleEmail: 'Reader@Kindle.com' }, readerCookie)
  assert.equal(saved.status, 303)
  assert.match(decodeURIComponent(String(saved.headers.get('location'))), /Kindle email saved/)
  assert.match(await (await get('/account', readerCookie)).text(), /value="reader@kindle\.com"/)

  // Saving again replaces the one address instead of adding a second one.
  const replaced = await postForm('/account/kindle-email', { kindleEmail: 'reader2@kindle.com' }, readerCookie)
  assert.equal(replaced.status, 303)
  const readerAccount = await (await get('/account', readerCookie)).text()
  assert.match(readerAccount, /value="reader2@kindle\.com"/)
  assert.doesNotMatch(readerAccount, /reader@kindle\.com/)

  const shelf = await (await get('/api/v1/media?type=book', readerCookie)).json()
  const book = shelf.results.find((item) => item.title === 'Local Readarr Book')
  assert.ok(book)

  const readerBooks = await (await get('/books', readerCookie)).text()
  assert.match(readerBooks, /name="recipient" value="reader2@kindle\.com"/)
  assert.doesNotMatch(readerBooks, /<select class="kindle-recipient"/)
  assert.doesNotMatch(readerBooks, /first@kindle\.com/)

  // A normal account cannot send to an address that is not its own.
  const beforeForged = smtp.messages.length
  const forged = await postForm(
    `/media/${book.id}/send-kindle`,
    { returnTo: '/books', recipient: 'first@kindle.com' },
    readerCookie
  )
  assert.equal(forged.status, 303)
  assert.match(decodeURIComponent(String(forged.headers.get('location'))), /only send to your own Kindle email/)
  assert.equal(smtp.messages.length, beforeForged)

  // The admin sees the account email in Settings and all addresses in the picker.
  const settingsPage = await (await get('/settings?tab=books')).text()
  assert.match(settingsPage, /reader2@kindle\.com/)
  assert.match(settingsPage, /Account email/)
  assert.match(settingsPage, /reader/)
  const adminBooks = await (await get('/books')).text()
  assert.match(adminBooks, /<select class="kindle-recipient"/)
  assert.match(adminBooks, /value="first@kindle\.com"/)
  assert.match(adminBooks, /value="reader2@kindle\.com"/)

  // The admin can switch to the account address and send there.
  const beforeAdmin = smtp.messages.length
  const adminSend = await postForm(`/media/${book.id}/send-kindle`, {
    returnTo: '/books',
    recipient: 'reader2@kindle.com',
  })
  assert.equal(adminSend.status, 303)
  assert.match(decodeURIComponent(String(adminSend.headers.get('location'))), /Sending “Local Readarr Book” to reader2@kindle\.com/)
  assert.ok(await waitFor(() => smtp.messages.length > beforeAdmin), 'admin send to the account email never arrived')
  assert.match(smtp.messages[smtp.messages.length - 1], /To: <reader2@kindle\.com>/)

  // A normal account sends only to its own address without picking one.
  const beforeOwn = smtp.messages.length
  const ownSend = await postForm(`/media/${book.id}/send-kindle`, { returnTo: '/books' }, readerCookie)
  assert.equal(ownSend.status, 303)
  assert.match(decodeURIComponent(String(ownSend.headers.get('location'))), /Sending “Local Readarr Book” to reader2@kindle\.com/)
  assert.ok(await waitFor(() => smtp.messages.length > beforeOwn), 'the account send never arrived')
  assert.match(smtp.messages[smtp.messages.length - 1], /To: <reader2@kindle\.com>/)

  // Removing the address leaves the account with none.
  const cleared = await postForm('/account/kindle-email', { clear: '1' }, readerCookie)
  assert.equal(cleared.status, 303)
  assert.match(decodeURIComponent(String(cleared.headers.get('location'))), /Kindle email removed/)
  const clearedAccount = await (await get('/account', readerCookie)).text()
  assert.doesNotMatch(clearedAccount, /name="kindleEmail" value="reader2@kindle\.com"/)
  const clearPage = await (await get('/books', readerCookie)).text()
  assert.doesNotMatch(clearPage, /name="recipient"/)
  const noEmail = await postForm(`/media/${book.id}/send-kindle`, { returnTo: '/books' }, readerCookie)
  assert.equal(noEmail.status, 303)
  assert.match(decodeURIComponent(String(noEmail.headers.get('location'))), /Add your Kindle email under Account first/)
})
