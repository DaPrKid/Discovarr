import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MediaStatus } from '../src/constants.js'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const SHELFARR_TOKEN = 'shf_test'
const EBOOK_BYTES = Buffer.from('EPUB BOOK BYTES FOR KINDLE\n')
const BROKEN_BYTES = Buffer.from('BROKEN BOOK BYTES\n')

const shelfarrLog = { files: [] }
const shelfarrFail = new Set()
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
    files: [
      {
        id: 7,
        book_id: 42,
        path: '/books/Frank Herbert/Dune Messiah/Dune Messiah.epub',
        size: EBOOK_BYTES.length,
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

let server
let shelfarr
let smtp
let baseUrl
let dataDir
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

async function settings() {
  const response = await get('/api/v1/settings')
  assert.equal(response.status, 200)
  return (await response.json()).settings
}

function recipientsFrom(saved) {
  return JSON.parse(saved['books.email.recipients'])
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
  shelfarr = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://shelfarr')
    const json = (_res, status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.headers.authorization !== `Bearer ${SHELFARR_TOKEN}`) {
      return json(res, 401, { error: 'That API token is not valid' })
    }

    if (url.pathname === '/api/books' && url.searchParams.get('filter') === 'available') {
      return json(res, 200, shelfarrBooks)
    }

    const fileMatch = /^\/api\/books\/(\d+)\/file$/.exec(url.pathname)
    if (fileMatch) {
      const id = Number(fileMatch[1])
      shelfarrLog.files.push({ id, fileId: url.searchParams.get('fileId') })
      if (shelfarrFail.has(id)) return json(res, 500, { error: 'The ebook file is missing on disk' })
      const book = shelfarrBooks.find((candidate) => candidate.id === id)
      if (!book) return json(res, 404, { error: 'Book not found' })
      const bytes = id === 42 ? EBOOK_BYTES : BROKEN_BYTES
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

  const shelfarrPort = await freePort()
  await new Promise((resolve) => shelfarr.listen(shelfarrPort, '127.0.0.1', resolve))
  shelfarr.url = `http://127.0.0.1:${shelfarrPort}`

  smtp = await startSmtp()

  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-kindle-'))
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
  shelfarr?.close()
  smtp?.listener.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('the Books settings tab configures book email, SMTP and multiple addresses', async () => {
  const page = await (await get('/settings?tab=books')).text()
  assert.match(page, /href="\/settings\?tab=books">Books<\/a>/)
  assert.match(page, /<legend>Send books by email<\/legend>/)
  assert.match(page, /<legend>Mail server \(SMTP\)<\/legend>/)
  assert.match(page, /Email addresses/)
  assert.match(page, /Add an email address/)
  assert.match(page, /No email addresses yet/)

  const shelfarrSaved = await postForm('/settings', {
    settingsSection: 'integrations',
    settingsTab: 'integrations',
    bookApp: 'shelfarr',
    bookEnabledSubmitted: '1',
    bookEnabled: 'on',
    bookUrl: shelfarr.url,
    bookApiKey: SHELFARR_TOKEN,
  })
  assert.equal(shelfarrSaved.status, 303)

  const saved = await postForm('/settings', {
    settingsSection: 'books',
    settingsTab: 'books',
    booksEmailSubmitted: '1',
    booksEmailEnabled: 'on',
    smtpHost: '127.0.0.1',
    smtpPort: String(smtp.port),
    smtpSecurity: 'none',
    smtpFrom: 'discovarr@example.com',
    smtpFromName: 'Discovarr',
    smtpVerifyTls: 'on',
  })
  assert.equal(saved.status, 303)

  let current = await settings()
  assert.equal(current['books.email.enabled'], 'true')
  // Saving the Books tab must not change the notification email switch.
  assert.equal(current['smtp.enabled'], 'false')
  assert.equal(current['smtp.host'], '127.0.0.1')
  assert.equal(current['smtp.from'], 'discovarr@example.com')

  const addFirst = await postForm('/settings/books/recipients', {
    email: 'First@Kindle.com',
    label: 'My Kindle',
    makeDefault: 'on',
  })
  assert.equal(addFirst.status, 303)
  assert.match(String(addFirst.headers.get('location')), /tab=books/)

  current = await settings()
  assert.deepEqual(recipientsFrom(current), [
    { email: 'first@kindle.com', label: 'My Kindle', isDefault: true },
  ])

  const addSecond = await postForm('/settings/books/recipients', {
    email: 'second@kindle.com',
    label: 'Partner',
  })
  assert.equal(addSecond.status, 303)
  current = await settings()
  assert.deepEqual(
    recipientsFrom(current).map((recipient) => [recipient.email, recipient.isDefault]),
    [
      ['first@kindle.com', true],
      ['second@kindle.com', false],
    ]
  )

  const makeSecond = await postForm('/settings/books/recipients/default', { email: 'second@kindle.com' })
  assert.equal(makeSecond.status, 303)
  current = await settings()
  assert.equal(recipientsFrom(current).find((recipient) => recipient.isDefault).email, 'second@kindle.com')

  const removeFirst = await postForm('/settings/books/recipients/remove', { email: 'first@kindle.com' })
  assert.equal(removeFirst.status, 303)
  current = await settings()
  assert.deepEqual(
    recipientsFrom(current).map((recipient) => [recipient.email, recipient.isDefault]),
    [['second@kindle.com', true]]
  )

  // More than one address is allowed, and the default moves when asked.
  await postForm('/settings/books/recipients', { email: 'first@kindle.com', label: 'My Kindle' })
  const makeFirst = await postForm('/settings/books/recipients/default', { email: 'first@kindle.com' })
  assert.equal(makeFirst.status, 303)
  current = await settings()
  assert.equal(recipientsFrom(current).length, 2)
  assert.equal(recipientsFrom(current).find((recipient) => recipient.isDefault).email, 'first@kindle.com')

  const listed = await (await get('/settings?tab=books')).text()
  assert.match(listed, /first@kindle\.com[\s\S]*?Default/)
  assert.match(listed, /second@kindle\.com/)
  assert.match(listed, /Make default/)
  assert.match(listed, /Make this the default/)

  const duplicate = await postForm('/settings/books/recipients', { email: 'first@kindle.com' })
  assert.equal(duplicate.status, 303)
  assert.match(String(duplicate.headers.get('location')), /err=/)
  const invalid = await postForm('/settings/books/recipients', { email: 'not-an-email' })
  assert.equal(invalid.status, 303)
  assert.match(String(invalid.headers.get('location')), /err=/)
  current = await settings()
  assert.equal(recipientsFrom(current).length, 2)

  const testMessage = await postForm('/settings/test/booksmail', {
    settingsSection: 'books',
    settingsTab: 'books',
    booksEmailSubmitted: '1',
    booksEmailEnabled: 'on',
    smtpHost: '127.0.0.1',
    smtpPort: String(smtp.port),
    smtpSecurity: 'none',
    smtpFrom: 'discovarr@example.com',
    smtpFromName: 'Discovarr',
    smtpVerifyTls: 'on',
    testEmail: 'first@kindle.com',
  })
  assert.equal(testMessage.status, 200)
  assert.match(await testMessage.text(), /Test message sent to first@kindle\.com via plaintext/)

  assert.ok(await waitFor(() => smtp.messages.length >= 1), 'the test message never arrived')
  const message = smtp.messages[smtp.messages.length - 1]
  assert.match(message, /Subject: Discovarr: test message/)
  assert.match(message, /To: <first@kindle\.com>/)
})

test('a synced Shelfarr book shows Send to Kindle on its card and page', async () => {
  const synced = await fetch(`${baseUrl}/api/v1/sync`, { method: 'POST', headers: { cookie } })
  assert.equal(synced.status, 200)

  const shelf = await (await get('/api/v1/media?type=book')).json()
  const dune = shelf.results.find((item) => item.title === 'Dune Messiah')
  const broken = shelf.results.find((item) => item.title === 'Broken Book')
  assert.ok(dune && broken, 'the Shelfarr books should be in the shelf')
  assert.equal(dune.status, MediaStatus.AVAILABLE)
  assert.equal(dune.externalId, 42)
  assert.equal(broken.status, MediaStatus.AVAILABLE)
  assert.equal(broken.externalId, 43)

  const booksPage = await (await get('/books')).text()
  assert.match(booksPage, /Dune Messiah/)
  assert.match(booksPage, /Send to Kindle/)
  assert.match(booksPage, new RegExp(`action="/media/${dune.id}/send-kindle"`))
  assert.match(booksPage, /title="Send to first@kindle\.com"/)

  const detail = await (await get(`/media/${dune.id}`)).text()
  assert.match(detail, /Available/)
  assert.match(detail, new RegExp(`action="/media/${dune.id}/send-kindle"`))
  assert.match(detail, /Send to Kindle/)

  // Save the ids for the send tests.
  shelfarrLog.duneId = dune.id
  shelfarrLog.brokenId = broken.id
})

test('Send to Kindle emails the ebook attachment to the default address and logs pending and sent', async () => {
  const before = smtp.messages.length
  const response = await postForm(`/media/${shelfarrLog.duneId}/send-kindle`, { returnTo: '/books' })
  assert.equal(response.status, 303)
  const location = decodeURIComponent(String(response.headers.get('location')))
  assert.match(location, /\/books\?notice=/)
  assert.match(location, /Sending “Dune Messiah” to first@kindle\.com/)

  assert.ok(await waitFor(() => smtp.messages.length > before), 'no ebook mail arrived')
  const message = smtp.messages[smtp.messages.length - 1]
  assert.match(message, /To: <first@kindle\.com>/)
  assert.match(message, /Subject: Discovarr: Dune Messiah/)
  assert.match(message, /Content-Type: multipart\/mixed; boundary="----discovarr-/)
  assert.match(message, /Content-Type: application\/epub\+zip; name="Dune Messiah\.epub"/)
  assert.match(message, /Content-Disposition: attachment; filename="Dune Messiah\.epub"/)
  assert.match(message, /Content-Transfer-Encoding: base64/)
  assert.ok(
    message.includes(EBOOK_BYTES.toString('base64')),
    'the ebook bytes should be attached as base64'
  )
  assert.ok(shelfarrLog.files.some((entry) => entry.id === 42 && entry.fileId === '7'))

  assert.ok(
    await waitFor(async () => {
      const html = await (await get('/notifications')).text()
      return (
        html.includes('Sending “Dune Messiah” to first@kindle.com') &&
        html.includes('“Dune Messiah” sent to first@kindle.com') &&
        html.includes('Dune Messiah.epub was emailed as an attachment.')
      )
    }),
    'pending and sent notifications should both be listed'
  )

  const logs = await (await get('/settings?tab=logs')).text()
  assert.match(logs, /kindle\.pending/)
  assert.match(logs, /kindle\.sent/)
  assert.match(logs, /Dune Messiah\.epub, \d+(?:\.\d+)? (?:B|KB|MB)/)
})

test('a failed Send to Kindle logs the failure and notifies the user', async () => {
  shelfarrFail.add(43)
  const before = smtp.messages.length

  const response = await postForm(`/media/${shelfarrLog.brokenId}/send-kindle`, { returnTo: '/books' })
  assert.equal(response.status, 303)
  const location = decodeURIComponent(String(response.headers.get('location')))
  assert.match(location, /Sending “Broken Book” to first@kindle\.com/)

  assert.ok(
    await waitFor(async () => {
      const html = await (await get('/notifications')).text()
      return (
        html.includes('Sending “Broken Book” to first@kindle.com') &&
        html.includes('Could not send “Broken Book” to first@kindle.com') &&
        html.includes('HTTP 500')
      )
    }),
    'pending and failed notifications should both be listed'
  )
  assert.equal(smtp.messages.length, before, 'a failed download must not send an email')

  const logs = await (await get('/settings?tab=logs')).text()
  assert.match(logs, /kindle\.failed/)
  assert.match(logs, /Broken Book/)
  assert.match(logs, /HTTP 500/)
})
