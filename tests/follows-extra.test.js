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
const GOOGLE_KEY = 'extra-google-key'
const TMDB_KEY = 'extra-tmdb-key'

const books = [
  {
    id: 'volume-bad',
    volumeInfo: {
      title: 'The Bad Beginning',
      authors: ['Lemony Snicket'],
      publishedDate: '1999-09-30',
      categories: ['Fiction'],
    },
  },
]

let personCast = [
  {
    id: 900,
    media_type: 'movie',
    title: 'Old Film',
    release_date: '2020-01-01',
  },
  {
    id: 903,
    media_type: 'movie',
    title: 'Follow Shelf Movie',
    release_date: '2026-12-01',
  },
]

let server
let fake
let smtp
let dataDir
let baseUrl
let cookie
let token
let authorFollowId
let personFollowId

function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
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
            socket.write('250-test.local\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10240000\r\n')
          } else if (upper.startsWith('AUTH PLAIN')) {
            socket.write('235 2.7.0 accepted\r\n')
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

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${baseUrl}/api/v1/health`)).ok) return
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('server did not become healthy')
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

function get(path, headers = { cookie }) {
  return fetch(`${baseUrl}${path}`, { headers, redirect: 'manual' })
}

function postForm(path, fields, using = cookie) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { cookie: using, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  })
}

function apiJson(method, path, body, headers = { authorization: `Bearer ${token}` }) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function bookVolume(id, title, publishedDate, author = 'Lemony Snicket') {
  return {
    id,
    volumeInfo: {
      title,
      authors: [author],
      publishedDate,
      description: 'A catalogue listing.',
      categories: ['Fiction'],
    },
  }
}

function notificationsSlice(html) {
  const start = html.indexOf('class="notification-list"')
  return start >= 0 ? html.slice(start) : ''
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
      let matches = books.filter((volume) => {
        const authors = (volume.volumeInfo.authors ?? []).join(' ').toLowerCase()
        const title = String(volume.volumeInfo.title ?? '').toLowerCase()
        if (query.includes('inauthor') || query.includes('lemon') || query.includes('snicket') || query.includes('snacket')) {
          return authors.includes('lemony snicket')
        }
        if (query.includes('testing')) return title.includes('testing')
        return false
      })
      const start = Math.max(0, Number(url.searchParams.get('startIndex')) || 0)
      const max = Math.min(40, Math.max(1, Number(url.searchParams.get('maxResults')) || 40))
      matches = matches.slice(start, start + max)
      return json(200, { totalItems: matches.length, items: matches })
    }

    if (url.pathname === '/search') {
      return json(200, { resultCount: 0, results: [] })
    }

    if (url.pathname === '/3/trending/all/week') {
      return json(200, {
        page: 1,
        total_pages: 1,
        results: [
          {
            id: 500,
            media_type: 'movie',
            title: 'Trending Film',
            release_date: '2024-01-01',
          },
        ],
      })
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
        biography: 'An actor for the follow extra test.',
        known_for_department: 'Acting',
        profile_path: '/ada.jpg',
        combined_credits: { cast: personCast },
      })
    }

    if (url.pathname.endsWith('/videos')) {
      return json(200, { results: [] })
    }

    json(404, { status_message: 'not found' })
  })

  const fakePort = await freePort()
  await new Promise((resolve) => fake.listen(fakePort, '127.0.0.1', resolve))
  smtp = await startSmtp()

  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-follows-extra-'))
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
  smtp?.listener.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('typo-tolerant search finds authors, actors and books, and result cards follow', async () => {
  const discover = await (await get('/?q=lemon+snacket')).text()
  assert.match(discover, /<h2 class="section-title">Authors<\/h2>/)
  assert.match(discover, /Lemony Snicket/)
  assert.match(discover, /class="person-card-link"[^>]*href="\/books\/author\?name=Lemony%20Snicket"/)
  assert.match(discover, /action="\/follows\/toggle"/)
  assert.match(discover, /name="key" value="Lemony Snicket"/)
  assert.match(discover, /The Bad Beginning/)

  const actorPage = await (await get('/?q=Ada')).text()
  assert.match(actorPage, /Actors and people/)
  assert.match(actorPage, /Ada Actor/)
  assert.match(actorPage, /name="kind" value="person"/)
  assert.match(actorPage, /name="key" value="77"/)

  const booksPage = await (await get('/books?q=lemon+snacket')).text()
  assert.match(booksPage, /The Bad Beginning/)
  assert.match(booksPage, /href="\/books\/author\?name=Lemony%20Snicket"/)

  const bookApi = await (await get('/api/v1/search?query=lemon%20snacket')).json()
  assert.ok(bookApi.results.some((entry) => entry.title === 'The Bad Beginning'))
  const authorHit = bookApi.authors.find((entry) => entry.name === 'Lemony Snicket')
  assert.ok(authorHit, 'the API search should return the author hit')
  assert.equal(authorHit.following, false)
  const actorApi = await (await get('/api/v1/search?query=Ada')).json()
  const personHit = actorApi.people.find((entry) => entry.name === 'Ada Actor')
  assert.ok(personHit, 'the API search should return the person hit')
  assert.equal(personHit.following, false)

  // A TV token can read and change follows, as the Android TV client needs.
  const created = await postForm('/settings/tokens', { name: 'Living room', scope: 'tv' })
  const tokenHtml = await created.text()
  token = /New token, shown once: <code>(dcv_[^<]+)<\/code>/.exec(tokenHtml)?.[1]
  assert.ok(token, 'no TV token was issued')

  const followAuthor = await apiJson('POST', '/api/v1/follows', {
    kind: 'author',
    key: 'Lemony Snicket',
    name: 'Lemony Snicket',
  })
  assert.equal(followAuthor.status, 201)
  const authorPayload = await followAuthor.json()
  authorFollowId = authorPayload.follow.id
  assert.equal(authorPayload.follow.mode, 'upcoming')
  assert.equal(authorPayload.follow.autoRequest, false)

  const formFollow = await postForm('/follows/toggle', {
    kind: 'person',
    key: '77',
    name: 'Ada Actor',
    imagePath: '/ada.jpg',
    returnTo: '/?q=Ada',
  })
  assert.equal(formFollow.status, 303)
  assert.match(String(formFollow.headers.get('location')), /^\/\?q=Ada/)
  assert.match(decodeURIComponent(String(formFollow.headers.get('location'))), /Following Ada Actor/)

  const listed = await (await apiJson('GET', '/api/v1/follows')).json()
  assert.equal(listed.results.length, 2)
  assert.ok(listed.results.every((follow) => follow.following === true))
  personFollowId = listed.results.find((follow) => follow.kind === 'person').id

  const searchAfter = await (await get('/api/v1/search?query=lemon%20snacket')).json()
  assert.equal(searchAfter.authors.find((entry) => entry.name === 'Lemony Snicket').following, true)
  const actorAfter = await (await get('/api/v1/search?query=Ada')).json()
  assert.equal(actorAfter.people.find((entry) => entry.name === 'Ada Actor').following, true)

  const account = await (await get('/account')).text()
  assert.match(account, /id="following"/)
  assert.match(account, /Lemony Snicket/)
  assert.match(account, /Ada Actor/)
  assert.match(account, new RegExp(`action="/follows/${authorFollowId}/settings"`))
  assert.match(account, /Upcoming and new only/)
  assert.match(account, /Request new titles automatically/)

  const home = await (await get('/')).text()
  assert.match(home, /More from people you follow/)
  assert.match(home, /Follow Shelf Movie/)

  const shelf = await (await get('/books')).text()
  assert.match(shelf, /More from people you follow/)
  assert.match(shelf, /The Bad Beginning/)
})

test('follow noise defaults to upcoming, can switch to all, and groups editions', async () => {
  books.push(bookVolume('volume-old-backlist', 'Old Backlist Book', '1999-05-05'))
  books.push(bookVolume('volume-first-new', 'First New Snicket Book', '2027-01-15'))

  let run = await postForm('/settings/jobs/follow-updates/run', {})
  assert.equal(run.status, 303)

  let notes = notificationsSlice(await (await get('/notifications')).text())
  assert.match(notes, /New book by Lemony Snicket: First New Snicket Book/)
  assert.doesNotMatch(notes, /Old Backlist Book/, 'an old book must not alert in upcoming mode')
  assert.doesNotMatch(notes, /Follow Shelf Movie/, 'an item from the follow baseline must not alert')

  const saved = await postForm(`/follows/${authorFollowId}/settings`, {
    mode: 'all',
    autoRequest: '1',
  })
  assert.equal(saved.status, 303)

  const account = await (await get('/account')).text()
  assert.match(account, /<option value="all" selected>All new finds<\/option>/)
  assert.match(account, /name="autoRequest" value="1" checked/)

  // The old book was recorded silently before the switch, so it stays quiet.
  run = await postForm('/settings/jobs/follow-updates/run', {})
  assert.equal(run.status, 303)
  notes = notificationsSlice(await (await get('/notifications')).text())
  assert.doesNotMatch(notes, /Old Backlist Book/, 'switching to all must not replay old finds')
})

test('auto request files one request, and instant mail groups editions into one notice', async () => {
  const mail = await postForm('/settings/test/mail', {
    settingsSection: 'mail',
    settingsTab: 'notifications',
    smtpEnabled: 'on',
    smtpHost: '127.0.0.1',
    smtpPort: String(smtp.port),
    smtpSecurity: 'none',
    smtpFrom: 'discovarr@example.com',
    smtpFromName: 'Discovarr',
  })
  assert.equal(mail.status, 200)
  assert.match(await mail.text(), /Test message sent/)

  const prefs = await postForm('/account/notifications', {
    notifyEmail: 'on',
    events: '16',
    followMode: 'instant',
  })
  assert.equal(prefs.status, 303)

  const beforeMail = smtp.messages.length
  books.push(bookVolume('volume-auto-1', 'Auto Requested Book', '2027-03-03'))
  books.push({
    id: 'volume-auto-edition',
    volumeInfo: {
      title: 'Auto Requested Book (Deluxe Edition)',
      authors: ['Lemony Snicket'],
      publishedDate: '2027-03-04',
      categories: ['Fiction'],
    },
  })

  const run = await postForm('/settings/jobs/follow-updates/run', {})
  assert.equal(run.status, 303)

  const notes = notificationsSlice(await (await get('/notifications')).text())
  const noticeTitle = /New book by Lemony Snicket: Auto Requested Book[^<]*/g
  const titles = notes.match(noticeTitle) ?? []
  assert.equal(titles.length, 1, 'both editions must fold into one notification')
  assert.match(notes, /Requested automatically\./)

  assert.ok(await waitFor(() => smtp.messages.length > beforeMail), 'no instant follow mail arrived')
  const message = smtp.messages[smtp.messages.length - 1]
  assert.match(message, /To: <owner@example\.com>/)
  assert.match(message, /Auto Requested Book/)
  assert.match(message, /Requested automatically\./)

  const requests = await (await get('/api/v1/request?filter=all&take=50')).json()
  assert.match(JSON.stringify(requests), /Auto Requested Book/)

  const detail = await (await get('/settings?tab=tasks')).text()
  assert.match(detail, /Followed Authors/)

  const again = await postForm('/settings/jobs/follow-updates/run', {})
  assert.equal(again.status, 303)
  const after = notificationsSlice(await (await get('/notifications')).text())
  assert.equal((after.match(noticeTitle) ?? []).length, 1, 'the same editions must not alert twice')
})

test('follow mail respects the event bit and daily mode, and notifications can request', async () => {
  const patched = await apiJson('PATCH', `/api/v1/follows/${authorFollowId}`, { autoRequest: false })
  assert.equal(patched.status, 200)
  assert.equal((await patched.json()).follow.autoRequest, false)

  // Follow email off (event bit 16 missing): in-app still arrives, inbox stays quiet.
  await postForm('/account/notifications', {
    notifyEmail: 'on',
    events: '1',
    followMode: 'instant',
  })
  const beforeQuiet = smtp.messages.length
  books.push(bookVolume('volume-quiet', 'Quiet Follow Book', '2027-04-01'))
  assert.equal((await postForm('/settings/jobs/follow-updates/run', {})).status, 303)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(smtp.messages.length, beforeQuiet, 'mail must wait for the follow event bit')

  const quietNotes = notificationsSlice(await (await get('/notifications')).text())
  assert.match(quietNotes, /Quiet Follow Book/)
  const quietArticle = quietNotes.slice(quietNotes.indexOf('Quiet Follow Book'))
  assert.match(quietArticle, /class="notification-request"/)
  const requestAction = /action="\/media\/(\d+)\/request"/.exec(quietArticle)
  assert.ok(requestAction, 'the follow notification should carry a Request button')
  assert.match(quietArticle, />Request<\/button>/)

  const requested = await postForm(`/media/${requestAction[1]}/request`, { returnTo: '/notifications' })
  assert.equal(requested.status, 303)
  const afterRequest = notificationsSlice(await (await get('/notifications')).text())
  const requestedArticle = afterRequest.slice(afterRequest.indexOf('Quiet Follow Book'))
  assert.match(requestedArticle, /badge-pending">Requested</)

  // Daily mode holds the next item until the digest job sends one summary.
  await postForm('/account/notifications', {
    notifyEmail: 'on',
    events: '16',
    followMode: 'daily',
  })
  books.push(bookVolume('volume-digest', 'Daily Digest Book', '2027-05-05'))
  assert.equal((await postForm('/settings/jobs/follow-updates/run', {})).status, 303)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.ok(
    smtp.messages.every((message) => !message.includes('Daily Digest Book')),
    'daily mode must not send an instant mail'
  )

  const digestRun = await postForm('/settings/jobs/follow-digest/run', {})
  assert.equal(digestRun.status, 303)
  assert.ok(
    await waitFor(() => smtp.messages.some((message) => message.includes('Daily Digest Book'))),
    'no daily digest mail arrived'
  )
  const digestMessage = smtp.messages.find((message) => message.includes('Daily Digest Book'))
  assert.match(digestMessage, /New from people you follow/)
  assert.match(digestMessage, /1 follow update/)

  assert.equal((await postForm('/settings/jobs/follow-digest/run', {})).status, 303)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(
    smtp.messages.filter((message) => /New from people you follow/.test(message)).length,
    1,
    'an empty digest must not send mail'
  )

  const remove = await apiJson('DELETE', '/api/v1/follows/person/77')
  assert.equal(remove.status, 200)
  assert.equal((await remove.json()).ok, true)
  const removedAgain = await apiJson('DELETE', '/api/v1/follows/person/77')
  assert.equal(removedAgain.status, 404)

  const unfollowAuthor = await apiJson('DELETE', `/api/v1/follows/author/${encodeURIComponent('Lemony Snicket')}`)
  assert.equal(unfollowAuthor.status, 200)
  const remaining = await (await apiJson('GET', '/api/v1/follows')).json()
  assert.equal(remaining.results.length, 0)
})
