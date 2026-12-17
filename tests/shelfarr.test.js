import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MediaRequestStatus, MediaStatus } from '../src/constants.js'

// The database file has to be set before the store is imported.
const dataDir = mkdtempSync(join(tmpdir(), 'discovarr-shelfarr-'))
process.env.DATABASE_FILE = join(dataDir, 'db.sqlite')

const log = { lookups: [], books: [], monitors: [] }
let includeRobotOnShelf = false

function listen(handler) {
  const server = createServer(handler)
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  )
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

// Shelfarr's own API under /api: lookup, add with immediate search, monitor.
const shelfarr = await listen((req, res) => {
  const url = new URL(req.url, 'http://shelfarr')
  let raw = ''
  req.on('data', (chunk) => {
    raw += chunk
  })
  req.on('end', () => {
    if (req.headers.authorization !== 'Bearer shf_test') return json(res, 401, { error: 'That API token is not valid' })

    if (url.pathname === '/api/books/lookup') {
      log.lookups.push(url.searchParams.get('q'))
      return json(res, 200, [
        { foreignId: 'OL_OTHER', title: 'Dune Messiah', authorName: 'Brian Herbert', authorKey: 'OL_OTHER_A' },
        { foreignId: 'OL1W', title: 'Dune Messiah', authorName: 'Frank Herbert', authorKey: 'OL1W_A' },
        { foreignId: 'OL_DUP', title: 'Dune', authorName: 'Frank Herbert', authorKey: 'OL1W_A', alreadyAdded: true },
        { foreignId: 'OL_FIERCE_OTHER', title: 'Fierce Conversations', authorName: 'Another Writer', authorKey: 'OL_FIERCE_OTHER_A' },
        { foreignId: 'OL_FIERCE', title: 'Fierce Conversations', authorName: 'Susan Scott', authorKey: 'OL_FIERCE_A' },
        { foreignId: 'OL_ROBOT', title: 'Wild Robot on the Island', authorName: 'Peter Brown', authorKey: 'OL_ROBOT_A' },
      ])
    }

    if (url.pathname === '/api/books' && req.method === 'POST') {
      const body = JSON.parse(raw || '{}')
      log.books.push(body)
      if (body.foreignId === 'OL_DUP') {
        return json(res, 409, { error: '“Dune” is already in the library', bookId: 77 })
      }
      return json(res, 201, { id: 42, authorId: 3, booksAdded: 0, queued: null, warning: null, pending: false })
    }

    if (url.pathname === '/api/books/monitor' && req.method === 'POST') {
      log.monitors.push(JSON.parse(raw || '{}'))
      return json(res, 200, { ok: true })
    }

    if (url.pathname === '/api/books') {
      // The library sync asks for the books that have a file on disk.
      if (url.searchParams.get('filter') === 'available') {
        return json(res, 200, [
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
          },
          {
            id: 43,
            foreign_id: 'OL2W',
            title: 'The Left Hand of Darkness',
            author_name: 'Ursula K. Le Guin',
            media_type: 'ebook',
            overview: 'An envoy visits Winter.',
            release_date: '1969-03-01',
            status: 'available',
            hasFile: true,
          },
          ...(includeRobotOnShelf
            ? [{
                id: 44,
                foreign_id: 'OL_ROBOT',
                title: 'Wild Robot on the Island',
                author_name: 'Peter Brown',
                media_type: 'ebook',
                overview: 'Roz the robot finds a new island home.',
                release_date: '2025-01-01',
                status: 'available',
                hasFile: true,
              }]
            : []),
        ])
      }
      return json(res, 200, [])
    }
    json(res, 404, { error: 'not found' })
  })
})

// A Readarr that answers reads and refuses writes, like Shelfarr's shim.
const readarr = await listen((req, res) => {
  const url = new URL(req.url, 'http://readarr')
  const shelf = [{ id: 501, title: 'The Reptile Room', authorTitle: 'Lemony Snicket' }]

  if (url.pathname === '/api/v1/book') return json(res, 200, shelf)
  if (url.pathname.startsWith('/api/v1/book/')) {
    if (req.method === 'PUT') return json(res, 501, { message: 'PUT /api/v1/book is not implemented' })
    return json(res, 200, shelf[0])
  }
  json(res, 404, {})
})

const { saveSettings } = await import('../src/db.js')
const { dispatchToService, heldInService, testShelfarrConnection } = await import('../src/services.js')

function shelfarrOn() {
  saveSettings({
    'services.shelfarr.enabled': 'true',
    'services.shelfarr.url': shelfarr.url,
    'services.shelfarr.apiKey': 'shf_test',
    'services.readarr.enabled': 'false',
  })
}

test('a book Shelfarr already has on disk is reported as held', async () => {
  shelfarrOn()
  const held = await heldInService({
    mediaType: 'book',
    title: 'Dune Messiah',
    author: 'Frank Herbert',
  })
  assert.equal(held, 'Shelfarr')
  assert.equal(
    await heldInService({ mediaType: 'book', title: 'Not On The Shelf', author: 'Nobody' }),
    null
  )
})

test('the Shelfarr token is tested on the book list', async () => {
  shelfarrOn()
  const ok = await testShelfarrConnection()
  assert.equal(ok.ok, true, ok.error)

  // A URL copied with the Readarr /api/v1 suffix still reaches Shelfarr's API.
  saveSettings({ 'services.shelfarr.url': `${shelfarr.url}/api/v1` })
  const withSuffix = await testShelfarrConnection()
  assert.equal(withSuffix.ok, true, withSuffix.error)
  shelfarrOn()

  saveSettings({ 'services.shelfarr.apiKey': 'shf_wrong' })
  const bad = await testShelfarrConnection()
  assert.equal(bad.ok, false)
  assert.match(bad.error, /HTTP 401/)
  shelfarrOn()
})

test('an approved book is added to Shelfarr with an immediate search', async () => {
  shelfarrOn()
  log.books.length = 0
  log.lookups.length = 0

  const result = await dispatchToService(
    {
      id: -5,
      mediaType: 'book',
      tmdbId: -5,
      title: 'Dune Messiah (Dune #2)',
      author: 'Frank Herbert',
    },
    null
  )

  assert.equal(result.dispatched, true)
  assert.equal(result.externalId, 42)
  assert.match(result.detail, /Sent to Shelfarr \(ebook request 42\)/)
  // The series in brackets is dropped from the search term.
  assert.equal(log.lookups[0], 'Dune Messiah Frank Herbert')
  // The author picks the right row, not just the first one with that title.
  assert.deepEqual(log.books[0], {
    foreignId: 'OL1W',
    title: 'Dune Messiah',
    authorName: 'Frank Herbert',
    authorKey: 'OL1W_A',
    mediaType: 'ebook',
    searchNow: true,
  })
})

test('Shelfarr lookup uses the base title and right author for an edition with a long subtitle', async () => {
  shelfarrOn()
  log.books.length = 0
  log.lookups.length = 0

  const result = await dispatchToService(
    {
      id: -10,
      mediaType: 'book',
      tmdbId: -10,
      title: 'Fierce Conversations (Revised and Updated): Achieving Success at Work and in Life One Conversation at a Time',
      author: 'Susan Scott',
    },
    null
  )

  assert.equal(result.dispatched, true)
  assert.equal(result.externalId, 42)
  assert.equal(log.lookups[0], 'Fierce Conversations Susan Scott')
  assert.equal(log.books[0].foreignId, 'OL_FIERCE')
  assert.equal(log.books[0].title, 'Fierce Conversations')
  assert.equal(log.books[0].authorName, 'Susan Scott')
})

test('Shelfarr lookup matches a book whose title drops the leading article', async () => {
  shelfarrOn()
  log.books.length = 0
  log.lookups.length = 0

  const result = await dispatchToService(
    {
      id: -12,
      mediaType: 'book',
      tmdbId: -12,
      title: 'The Wild Robot on the Island',
      author: 'Peter Brown',
    },
    null
  )

  assert.equal(result.dispatched, true)
  assert.equal(result.externalId, 42)
  assert.equal(log.lookups[0], 'The Wild Robot on the Island Peter Brown')
  assert.equal(log.books[0].foreignId, 'OL_ROBOT')
  assert.equal(log.books[0].title, 'Wild Robot on the Island')
  assert.equal(log.books[0].authorName, 'Peter Brown')
})

test('a Shelfarr copy that drops the leading article counts as held', async () => {
  shelfarrOn()
  includeRobotOnShelf = true
  try {
    const held = await heldInService({
      mediaType: 'book',
      title: 'The Wild Robot on the Island',
      author: 'Peter Brown',
    })
    assert.equal(held, 'Shelfarr')
  } finally {
    includeRobotOnShelf = false
  }
})

test('Shelfarr lookup rejects a base-title match when only a different author is returned', async () => {
  shelfarrOn()
  log.books.length = 0
  log.lookups.length = 0

  await assert.rejects(
    dispatchToService(
      {
        id: -11,
        mediaType: 'book',
        tmdbId: -11,
        title: 'Fierce Conversations (Revised and Updated): Achieving Success at Work and in Life One Conversation at a Time',
        author: 'Nobody Else',
      },
      null
    ),
    /Shelfarr could not find/
  )

  assert.equal(log.lookups[0], 'Fierce Conversations Nobody Else')
  assert.equal(log.books.length, 0)
})

test('an audiobook goes to Shelfarr as an audiobook', async () => {
  shelfarrOn()
  log.books.length = 0

  const result = await dispatchToService(
    { id: -6, mediaType: 'audiobook', tmdbId: -6, title: 'Dune Messiah', author: 'Frank Herbert' },
    null
  )

  assert.equal(result.dispatched, true)
  assert.equal(log.books[0].mediaType, 'audiobook')
})

test('a book Shelfarr already holds is monitored instead of added twice', async () => {
  shelfarrOn()
  log.monitors.length = 0

  const result = await dispatchToService(
    { id: -8, mediaType: 'book', tmdbId: -8, title: 'Dune', author: 'Frank Herbert' },
    null
  )

  assert.equal(result.dispatched, true)
  assert.equal(result.externalId, 77)
  assert.match(result.detail, /already has “Dune” in its library/)
  assert.deepEqual(log.monitors[0], { ids: [77], monitored: true })
})

test('with Shelfarr off, a book still goes to Readarr', async () => {
  saveSettings({
    'services.shelfarr.enabled': 'false',
    'services.readarr.enabled': 'true',
    'services.readarr.url': readarr.url,
    'services.readarr.apiKey': 'readarr-key',
  })

  const result = await dispatchToService(
    {
      id: -9,
      mediaType: 'book',
      tmdbId: -9,
      title: 'The Reptile Room (A Series of Unfortunate Events)',
      author: 'Lemony Snicket',
    },
    null
  )

  assert.equal(result.dispatched, true)
  assert.equal(result.externalId, 501)
  assert.match(result.detail, /Already in Readarr/)
})

test('a search with no matching title fails with a readable message', async () => {
  shelfarrOn()

  await assert.rejects(
    dispatchToService(
      { id: -7, mediaType: 'book', tmdbId: -7, title: 'A Book Shelfarr Does Not Know', author: 'Nobody' },
      null
    ),
    /Shelfarr could not find/
  )
})

test('a book Shelfarr has filed is marked available and its request closes', async () => {
  shelfarrOn()
  const store = await import('../src/db.js')
  const { syncLibrary } = await import('../src/sync.js')

  const media = store.upsertTmdbMedia({
    tmdbId: -4242,
    mediaType: 'book',
    title: 'Dune Messiah (Dune #2)',
    author: 'Frank Herbert',
    releaseDate: '1969-10-15',
    genres: [],
  })
  store.setMediaStatus(media.id, MediaStatus.PROCESSING)

  const user = store.createUser({
    email: 'reader@example.com',
    username: 'reader',
    password: 'readerpass',
  })
  const request = store.createRequest({
    mediaId: media.id,
    userId: user.id,
    status: MediaRequestStatus.APPROVED,
    seasons: null,
  })

  const result = await syncLibrary()
  assert.equal(result.ok, true, result.summary?.errors?.join(' | '))

  // The catalogue row is the one the request came from, so it is the row the
  // sync marks, even though Shelfarr names the book without the series bracket.
  assert.equal(store.getMedia(media.id).status, MediaStatus.AVAILABLE)
  assert.equal(store.getRequestById(request.id).status, MediaRequestStatus.COMPLETED)
  assert.ok(
    store.listNotifications(user.id).some((note) => note.kind === 'available'),
    'the requester should be told the book arrived'
  )

  // A book added straight in Shelfarr gets its own row, so the shelf shows it.
  const imported = store
    .listMedia({ type: 'book' })
    .find((row) => row.title === 'The Left Hand of Darkness')
  assert.ok(imported, 'a Shelfarr book Discovarr did not know should be imported')
  assert.equal(imported.status, MediaStatus.AVAILABLE)
  assert.equal(imported.author, 'Ursula K. Le Guin')
})

test('a request whose title drops the leading article is completed by the Shelfarr sync', async () => {
  shelfarrOn()
  includeRobotOnShelf = true
  try {
    const store = await import('../src/db.js')
    const { syncLibrary } = await import('../src/sync.js')

    const media = store.upsertTmdbMedia({
      tmdbId: -4343,
      mediaType: 'book',
      title: 'The Wild Robot on the Island',
      author: 'Peter Brown',
      releaseDate: '2025-01-01',
      genres: [],
    })
    store.setMediaStatus(media.id, MediaStatus.PROCESSING)

    const user = store.createUser({
      email: 'robot@example.com',
      username: 'robotreader',
      password: 'robotpass',
    })
    const request = store.createRequest({
      mediaId: media.id,
      userId: user.id,
      status: MediaRequestStatus.APPROVED,
      seasons: null,
    })

    const result = await syncLibrary()
    assert.equal(result.ok, true, result.summary?.errors?.join(' | '))
    assert.equal(store.getMedia(media.id).status, MediaStatus.AVAILABLE)
    assert.equal(store.getRequestById(request.id).status, MediaRequestStatus.COMPLETED)
  } finally {
    includeRobotOnShelf = false
  }
})

test('the Books panel saves Shelfarr and switches Readarr off', async () => {
  const { bookAppFromBody, settingsBody, settingsFromBody } = await import('../src/settings-pages.js')
  const { updateSettings } = await import('../src/core.js')
  const store = await import('../src/db.js')

  assert.equal(bookAppFromBody({ bookApp: 'shelfarr' }), 'shelfarr')
  assert.equal(bookAppFromBody({}), 'readarr')

  updateSettings(
    settingsFromBody({
      settingsSection: 'integrations',
      bookApp: 'shelfarr',
      bookEnabledSubmitted: '1',
      bookEnabled: 'on',
      bookUrl: 'http://192.168.1.20:8787',
      bookApiKey: 'shf_saved',
    }),
    null
  )

  assert.equal(store.getSetting('services.shelfarr.enabled'), 'true')
  assert.equal(store.getSetting('services.shelfarr.url'), 'http://192.168.1.20:8787')
  assert.equal(store.getSetting('services.shelfarr.apiKey'), 'shf_saved')
  assert.equal(store.getSetting('services.readarr.enabled'), 'false')
  assert.equal(store.getSetting('books.app'), 'shelfarr')

  // One Books section, whichever app is chosen, with the token scope named.
  const user = store.createUser({ email: 'panel@example.com', username: 'panel', password: 'panelpass' })
  const html = settingsBody({
    user,
    settings: store.getSettings(),
    users: store.listUsers(),
    audit: [],
    options: {},
    tab: 'integrations',
  })
  assert.match(html, /<h2>Books<\/h2>/)
  assert.doesNotMatch(html, /<h2>Shelfarr<\/h2>/)
  assert.doesNotMatch(html, /<h2>Readarr<\/h2>/)
  assert.match(html, /<option value="shelfarr" selected>/)
  assert.match(html, /name="bookApiKey"/)
  assert.match(html, /search:read,requests:write/)

  // Switching to Readarr keeps Shelfarr's saved URL and token.
  updateSettings(
    settingsFromBody({
      settingsSection: 'integrations',
      bookApp: 'readarr',
      bookEnabledSubmitted: '1',
      bookEnabled: 'on',
      bookUrl: 'http://192.168.1.20:8788',
      bookApiKey: 'readarr-key',
    }),
    null
  )
  assert.equal(store.getSetting('services.readarr.enabled'), 'true')
  assert.equal(store.getSetting('services.shelfarr.enabled'), 'false')
  assert.equal(store.getSetting('services.shelfarr.apiKey'), 'shf_saved')
  assert.equal(store.getSetting('books.app'), 'readarr')
})

test.after(() => {
  shelfarr.server.close()
  readarr.server.close()
})
