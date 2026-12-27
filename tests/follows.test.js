import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const GOOGLE_KEY = 'follow-google-key'
const TMDB_KEY = 'follow-tmdb-key'

const books = [
  {
    id: 'volume-old',
    volumeInfo: {
      title: 'The Bad Beginning',
      authors: ['Lemony Snicket'],
      publishedDate: '1999-09-30',
      categories: ['Fiction'],
    },
  },
]

const newBook = {
  id: 'volume-new',
  volumeInfo: {
    title: 'The New Snicket Book',
    authors: ['Lemony Snicket'],
    publishedDate: '2027-01-01',
    categories: ['Fiction'],
  },
}

let personCast = [
  {
    id: 900,
    media_type: 'movie',
    title: 'Old Film',
    release_date: '2020-01-01',
  },
]

let server
let fake
let dataDir
let baseUrl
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

before(async () => {
  fake = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://fake')
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (url.pathname === '/books/v1/volumes') {
      const query = String(url.searchParams.get('q') ?? '').toLowerCase()
      const matches = query.includes('lemony') || query.includes('snicket') || query.includes('inauthor')
      return json(200, { totalItems: matches ? books.length : 0, items: matches ? books : [] })
    }

    if (url.pathname === '/search') {
      return json(200, { resultCount: 0, results: [] })
    }

    if (url.pathname === '/3/search/person') {
      const query = String(url.searchParams.get('query') ?? '').toLowerCase()
      return json(200, {
        page: 1,
        total_pages: 1,
        results: query.includes('ada')
          ? [
              {
                id: 77,
                name: 'Ada Actor',
                profile_path: '/ada.jpg',
                known_for_department: 'Acting',
                known_for: [{ title: 'Old Film' }],
              },
            ]
          : [],
      })
    }

    if (url.pathname === '/3/search/multi') {
      return json(200, { page: 1, total_pages: 1, total_results: 0, results: [] })
    }

    if (url.pathname === '/3/person/77') {
      return json(200, {
        id: 77,
        name: 'Ada Actor',
        biography: 'An actor for the follow test.',
        known_for_department: 'Acting',
        profile_path: '/ada.jpg',
        combined_credits: { cast: personCast },
      })
    }

    json(404, { status_message: 'not found' })
  })

  const fakePort = await freePort()
  await new Promise((resolve) => fake.listen(fakePort, '127.0.0.1', resolve))

  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-follows-'))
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
      ADMIN_PASSWORD: 'followpass',
      ADMIN_EMAIL: 'owner@example.com',
      ADMIN_USERNAME: 'owner',
      SEED_DEMO_USER: 'false',
      DEMO_AUTO_LOGIN: '',
      TMDB_API_KEY: TMDB_KEY,
      TMDB_BASE_URL: `http://127.0.0.1:${fakePort}/3`,
      GOOGLE_BOOKS_API_KEY: GOOGLE_KEY,
      GOOGLE_BOOKS_BASE_URL: `http://127.0.0.1:${fakePort}/books/v1`,
      AUDIOBOOK_BASE_URL: `http://127.0.0.1:${fakePort}/search`,
      OPEN_LIBRARY_BASE_URL: `http://127.0.0.1:${fakePort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.resume()
  server.stderr.resume()

  await waitForHealth()

  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'followpass' }),
  })
  assert.equal(login.status, 200)
  cookie = String(login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')).split(';')[0]
})

after(() => {
  server?.kill('SIGTERM')
  fake?.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('Discover search shows matching authors and actors and autosearch waits 3 seconds', async () => {
  const discover = await (await get('/?q=Lemony+Snicket')).text()
  assert.match(discover, /<h2 class="section-title">Authors<\/h2>/)
  assert.match(discover, /href="\/books\/author\?name=Lemony%20Snicket"/)
  assert.match(discover, /Author · 1 book/)
  assert.match(discover, /The Bad Beginning/)

  const actorPage = await (await get('/?q=Ada')).text()
  assert.match(actorPage, /Actors and people/)
  assert.match(actorPage, /href="\/person\/77"/)
  assert.match(actorPage, /Ada Actor/)
  assert.match(actorPage, /Actor · Old Film/)

  const authorSuggest = await (await get('/search/suggest?q=Lemony+Snicket')).json()
  assert.ok(
    authorSuggest.results.some(
      (entry) => entry.title === 'Lemony Snicket' && entry.href === '/books/author?name=Lemony%20Snicket'
    ),
    'the author should be suggested from Discover'
  )
  const actorSuggest = await (await get('/search/suggest?q=Ada')).json()
  assert.ok(
    actorSuggest.results.some((entry) => entry.title === 'Ada Actor' && entry.href === '/person/77'),
    'the actor should be suggested from Discover'
  )

  // The search box waits three seconds, including after one letter.
  assert.match(discover, /data-search-auto/)
  assert.match(discover, /!value\.length \|\| value === initial/)
  assert.match(discover, /setTimeout\(load, 3000\)/)
  assert.match(discover, /Searching in 3 seconds…/)
  assert.match(discover, /\}, 3000\)/)
})

test('following an author sends a notification when a new book appears', async () => {
  const author = await (await get('/books/author?name=Lemony%20Snicket')).text()
  assert.match(author, /<h1>Lemony Snicket<\/h1>/)
  assert.match(author, /The Bad Beginning/)
  assert.match(author, /action="\/follows\/toggle"/)
  assert.match(author, />Follow<\/button>/)

  const followed = await postForm('/follows/toggle', {
    kind: 'author',
    key: 'Lemony Snicket',
    name: 'Lemony Snicket',
    returnTo: '/books/author?name=Lemony%20Snicket',
  })
  assert.equal(followed.status, 303)
  assert.match(decodeURIComponent(String(followed.headers.get('location'))), /Following Lemony Snicket/)
  assert.match(await (await get('/books/author?name=Lemony%20Snicket')).text(), />Following<\/button>/)

  books.push(newBook)
  const run = await postForm('/settings/jobs/follow-updates/run', {})
  assert.equal(run.status, 303)

  const notes = await (await get('/notifications')).text()
  assert.match(notes, /New book by Lemony Snicket: The New Snicket Book/)
  assert.match(notes, /Release date: 2027-01-01/)

  await postForm('/settings/jobs/follow-updates/run', {})
  const again = await (await get('/notifications')).text()
  const notificationList = again.slice(again.indexOf('class="notification-list"'))
  assert.equal((notificationList.match(/New book by Lemony Snicket: The New Snicket Book/g) ?? []).length, 1)

  const unfollowed = await postForm('/follows/toggle', {
    kind: 'author',
    key: 'Lemony Snicket',
    name: 'Lemony Snicket',
    returnTo: '/books/author?name=Lemony%20Snicket',
  })
  assert.equal(unfollowed.status, 303)
  assert.match(decodeURIComponent(String(unfollowed.headers.get('location'))), /Unfollowed Lemony Snicket/)
  assert.match(await (await get('/books/author?name=Lemony%20Snicket')).text(), />Follow<\/button>/)
})

test('following an actor sends a notification when a new title appears', async () => {
  const page = await (await get('/person/77')).text()
  assert.match(page, /<h1>Ada Actor<\/h1>/)
  assert.match(page, /action="\/follows\/toggle"/)
  assert.match(page, />Follow<\/button>/)

  const followed = await postForm('/follows/toggle', {
    kind: 'person',
    key: '77',
    name: 'Ada Actor',
    imagePath: '/ada.jpg',
    returnTo: '/person/77',
  })
  assert.equal(followed.status, 303)
  assert.match(decodeURIComponent(String(followed.headers.get('location'))), /Following Ada Actor/)
  assert.match(await (await get('/person/77')).text(), />Following<\/button>/)

  personCast = [
    ...personCast,
    {
      id: 901,
      media_type: 'tv',
      name: 'Future Show',
      first_air_date: '2027-02-02',
    },
  ]
  const run = await postForm('/settings/jobs/follow-updates/run', {})
  assert.equal(run.status, 303)

  const notes = await (await get('/notifications')).text()
  assert.match(notes, /New series with Ada Actor: Future Show/)
  assert.match(notes, /href="\/title\/tv\/901"/)

  const unfollowed = await postForm('/follows/toggle', {
    kind: 'person',
    key: '77',
    name: 'Ada Actor',
    returnTo: '/person/77',
  })
  assert.equal(unfollowed.status, 303)
  assert.match(await (await get('/person/77')).text(), />Follow<\/button>/)
})
