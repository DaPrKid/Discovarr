import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MediaRequestStatus, MediaStatus } from '../src/constants.js'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))

const API_KEY = 'arr-api-key'
const ARR_ROUTES = {
  '/api/v3/system/status': { version: '5.2.6' },
  '/api/v3/rootfolder': [{ path: '/movies', freeSpace: 900 }],
  '/api/v3/qualityprofile': [
    { id: 4, name: 'HD-1080p' },
    { id: 5, name: 'Ultra-HD' },
  ],
  '/api/v3/movie': [
    { id: 91, title: 'Watch Arrival', tmdbId: 4242, year: 2024, hasFile: true, monitored: true },
  ],
}

let server
let arr
let plex
let baseUrl
let dataDir
let adminCookie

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
      // server not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('server did not become healthy')
}

function postForm(path, fields) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: adminCookie },
    body: new URLSearchParams(fields),
  })
}

async function settings() {
  const response = await fetch(`${baseUrl}/api/v1/settings`, { headers: { cookie: adminCookie } })
  const data = await response.json()
  return { service: data.services.radarr, raw: data.settings }
}

before(async () => {
  // A stand-in Radarr: it answers the three endpoints the app calls and refuses
  // requests without the key, so a missing key fails the test loudly.
  arr = createHttpServer((req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end('{"message":"unauthorized"}')
    }

    // A dispatch: remember what the app asked Radarr to add.
    if (req.method === 'POST' && req.url === '/api/v3/movie') {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        arr.lastMovie = JSON.parse(raw || '{}')

        // What Radarr really answers for a film it already holds.
        if (arr.movieExists) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify([
              {
                propertyName: 'TmdbId',
                errorMessage: 'This movie has already been added',
                attemptedValue: arr.lastMovie.tmdbId,
                errorCode: 'MovieExistsValidator',
              },
            ])
          )
          return
        }

        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 77 }))
      })
      return
    }

    // A lookup answers with a library entry (id above zero) for a film Radarr
    // already has, which is how the app adopts instead of failing.
    if (req.url.startsWith('/api/v3/movie/lookup?')) {
      const term = new URL(req.url, 'http://arr').searchParams.get('term') ?? ''
      const tmdbId = Number(term.replace(/^tmdb:/, ''))
      const body = Number(tmdbId) === Number(arr.adoptTmdbId) ? [{ id: 91, title: 'Held Film', tmdbId }] : []
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(body))
    }

    // A Sonarr dispatch: remember what the app asked Sonarr to add.
    if (req.method === 'POST' && req.url === '/api/v3/series') {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        arr.lastSeries = JSON.parse(raw || '{}')
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 12, ...arr.lastSeries }))
      })
      return
    }

    // Sonarr answers its own lookup with id 0 until the series is added, which
    // is how the app tells "not there yet" from "already in the library".
    if (req.url.startsWith('/api/v3/series/lookup?')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify([
          {
            id: 0,
            tvdbId: 81189,
            title: 'Seeded Show',
            titleSlug: 'seeded-show',
            seasons: [1, 2, 3].map((seasonNumber) => ({ seasonNumber, monitored: true })),
          },
        ])
      )
    }

    const body = ARR_ROUTES[req.url]
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body ?? {}))
  })

  const arrPort = await freePort()
  await new Promise((resolve) => arr.listen(arrPort, '127.0.0.1', resolve))
  arr.url = `http://127.0.0.1:${arrPort}`

  // A stand-in Plex: identity, two libraries and one item in each, so the app
  // can prove a download is playable and build a deep link for it.
  plex = createHttpServer((req, res) => {
    if (req.headers['x-plex-token'] !== 'plex-token') {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end('{"error":"unauthorized"}')
    }

    const body =
      req.url === '/'
        ? { MediaContainer: { version: '1.40.1', machineIdentifier: 'machine-1' } }
        : req.url === '/library/sections'
          ? {
              MediaContainer: {
                Directory: [
                  { key: '1', type: 'movie', title: 'Movies' },
                  { key: '2', type: 'show', title: 'TV Shows' },
                ],
              },
            }
          : req.url.startsWith('/library/recentlyAdded')
            ? {
                MediaContainer: {
                  Metadata: [
                    {
                      ratingKey: '501',
                      type: 'movie',
                      librarySectionID: 1,
                      librarySectionTitle: 'Movies',
                      Guid: [{ id: 'tmdb://693134' }],
                    },
                  ],
                },
              }
            : req.url.startsWith('/library/sections/1/all')
              ? { MediaContainer: { Metadata: [{ ratingKey: '501', Guid: [{ id: 'tmdb://693134' }] }] } }
              : req.url.startsWith('/library/sections/2/all')
                ? { MediaContainer: { Metadata: [{ ratingKey: '601', Guid: [{ id: 'tmdb://95396' }] }] } }
                : null

    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body ?? {}))
  })

  const plexPort = await freePort()
  await new Promise((resolve) => plex.listen(plexPort, '127.0.0.1', resolve))
  plex.url = `http://127.0.0.1:${plexPort}`

  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-services-test-'))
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
  adminCookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')).split(';')[0]
})

after(() => {
  server?.kill('SIGTERM')
  arr?.close()
  plex?.close()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('save and test reaches the service with the stored API key', async () => {
  const response = await postForm('/settings/test/radarr', {
    appName: 'Discovarr',
    radarrEnabled: 'on',
    radarrUrl: arr.url,
    radarrApiKey: API_KEY,
  })
  const html = await response.text()

  // Regression: the key used to be dropped from the service summary, so every
  // call failed with "URL and API key are required" before reaching the service.
  assert.equal(response.status, 200)
  assert.match(html, /Radarr 5\.2\.6 is reachable/)
  assert.doesNotMatch(html, /URL and API key are required/)
})

test('the same click pulls root folders and quality profiles', async () => {
  const html = await (await postForm('/settings/test/radarr', {
    appName: 'Discovarr',
    radarrEnabled: 'on',
    radarrUrl: arr.url,
    radarrApiKey: API_KEY,
  })).text()

  assert.match(html, /1 root folder\(s\) and 2 profile\(s\) loaded/)
  assert.match(html, /data-dialog-open="profile-radarr"/)
  assert.match(html, /Add profile/)
  // Profiles sit in the Radarr panel as bubbles, and the add dialog is filled
  // with what the service reported.
  assert.match(html, /class="profile-bubble is-default profile-bubble-radarr"/)
  // The bubble carries the real Radarr mark, not a generic film glyph.
  assert.match(html, /bubble-icon bubble-icon-radarr/)
  assert.match(html, /#ffc230/)
  assert.match(html, /<select name="profileSelect" required>/)
  assert.match(html, /<option value="5\|Ultra-HD">/)
  assert.match(html, /<option value="\/movies">\/movies<\/option>/)

  const { service } = await settings()
  assert.equal(service.rootFolder, '/movies')
  assert.equal(service.qualityProfileId, '4')
  assert.equal(service.qualityProfileName, 'HD-1080p')
})

test('the settings page fills its dropdowns without another click', async () => {
  const html = await (
    await fetch(`${baseUrl}/settings?tab=integrations`, { headers: { cookie: adminCookie } })
  ).text()

  // The stored default is a bubble with edit and delete buttons, and the
  // dialogs offer the live quality profiles and root folders from Radarr.
  assert.match(html, /profile-bubble is-default/)
  assert.match(html, /profile-bubble-radarr/)
  assert.match(html, /service-icon service-icon-sonarr/)
  assert.match(html, /<strong>HD-1080p<\/strong>/)
  assert.match(html, /aria-label="Edit HD-1080p"/)
  assert.match(html, /aria-label="Delete HD-1080p"/)
  assert.match(html, /<option value="4\|HD-1080p" selected>/)
  assert.match(html, /<option value="5\|Ultra-HD">/)
  assert.match(html, /<option value="\/movies">\/movies<\/option>/)
})

test('a post that omits a field keeps what is saved', async () => {
  const before = await settings()
  await postForm('/settings/test/radarr', { appName: 'Discovarr', radarrApiKey: API_KEY, radarrEnabled: 'on' })
  const after = await settings()

  assert.equal(after.raw['services.radarr.url'], before.raw['services.radarr.url'])
  assert.equal(after.raw['services.radarr.apiKey'], API_KEY)
})

test('extra profiles are stored and offered when requesting', async () => {
  await postForm('/settings/test/radarr', {
    appName: 'Discovarr',
    radarrEnabled: 'on',
    radarrUrl: arr.url,
    radarrApiKey: API_KEY,
    radarrRootFolder: '/movies',
    radarrQualityProfile: '4|HD-1080p',
    radarrProfilesSubmitted: '1',
    radarrExtraProfile: '5|Ultra-HD',
  })

  const { service } = await settings()
  assert.deepEqual(service.extraProfiles, [{ id: 5, name: 'Ultra-HD' }])

  const catalog = await (await fetch(`${baseUrl}/api/v1/media`, { headers: { cookie: adminCookie } })).json()
  const movie = (catalog.results ?? []).find((item) => item.mediaType === 'movie')
  if (!movie) return

  const detail = await (await fetch(`${baseUrl}/media/${movie.id}`, { headers: { cookie: adminCookie } })).text()
  assert.match(detail, /name="profile"/)
  assert.match(detail, /Ultra-HD/)
})

test('a named profile carries its own root folder and quality profile', async () => {
  const response = await postForm('/settings/profiles/radarr/add', {
    name: 'Kids HD',
    profileSelect: '5|Ultra-HD',
    rootFolder: '/movies-kids',
    makeDefault: 'on',
  })
  assert.equal(response.status, 303)

  const { service } = await settings()
  const index = service.profiles.findIndex((profile) => profile.name === 'Kids HD')
  assert.ok(index >= 0, 'the new profile should be listed')
  assert.equal(service.profiles[index].rootFolder, '/movies-kids')
  assert.equal(service.profiles[index].isDefault, true)
  // The default is mirrored into the older single-profile settings.
  assert.equal(service.rootFolder, '/movies-kids')
  assert.equal(service.qualityProfileId, '5')

  const page = await (await fetch(`${baseUrl}/settings?tab=integrations`, { headers: { cookie: adminCookie } })).text()
  assert.match(page, /Kids HD/)
  assert.match(page, /\/movies-kids/)

  const catalog = await (await fetch(`${baseUrl}/api/v1/media`, { headers: { cookie: adminCookie } })).json()
  const movie = (catalog.results ?? []).find((item) => item.mediaType === 'movie' && item.status !== 5)
  assert.ok(movie, 'expected a requestable movie in the seeded catalog')

  const created = await (
    await fetch(`${baseUrl}/api/v1/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ mediaId: movie.id, profileIndex: index }),
    })
  ).json()
  assert.equal(created.request.qualityProfileName, 'Kids HD')

  // Administrators hold every permission, so the request is approved as it is
  // filed; the selected profile still decides the folder and quality.
  assert.equal(created.request.status, 2, created.request.note ?? 'approval failed')
  assert.equal(arr.lastMovie.rootFolderPath, '/movies-kids')
  assert.equal(arr.lastMovie.qualityProfileId, 5)
})

test('the title page shows release date, facts and the seasons panel', async () => {
  const catalog = await (await fetch(`${baseUrl}/api/v1/media`, { headers: { cookie: adminCookie } })).json()
  const movie = (catalog.results ?? []).find((item) => item.mediaType === 'movie')
  const series = (catalog.results ?? []).find((item) => item.mediaType === 'tv')

  assert.ok(movie && series, 'the seeded catalog should hold a movie and a series')

  const moviePage = await (await fetch(`${baseUrl}/media/${movie.id}`, { headers: { cookie: adminCookie } })).text()
  assert.match(moviePage, /Release date/)
  assert.match(moviePage, /Runtime/)
  assert.match(moviePage, new RegExp(movie.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

  const seriesPage = await (await fetch(`${baseUrl}/media/${series.id}`, { headers: { cookie: adminCookie } })).text()
  assert.match(seriesPage, /Episodes/)
  assert.match(seriesPage, /class="media-meta">Series/)
})

test('settings is split into tabs', async () => {
  const get = (tab) => fetch(`${baseUrl}/settings?tab=${tab}`, { headers: { cookie: adminCookie } }).then((r) => r.text())

  const general = await get('general')
  assert.match(general, /TMDB API key/)
  assert.match(general, /<legend>API keys<\/legend>/)
  assert.match(general, /Google Books API key/)
  assert.match(general, /Your API tokens/)
  assert.match(general, /<legend>Streaming services<\/legend>/)
  assert.match(general, /data-theme-picker/)
  assert.doesNotMatch(general, /Radarr profiles/)
  assert.doesNotMatch(general, /href="\/settings\?tab=tokens"/)

  const integrations = await get('integrations')
  assert.match(integrations, /Radarr profiles/)
  assert.doesNotMatch(integrations, /TMDB API key/)
  assert.doesNotMatch(integrations, /name="googleBooksApiKey"/)
  assert.doesNotMatch(integrations, /<h2[^>]*>Your API tokens<\/h2>/)
  assert.doesNotMatch(integrations, /action="\/settings\/tokens"/)

  const users = await get('users')
  assert.match(users, /Add a user/)
  assert.doesNotMatch(users, /TMDB API key/)

  const notifications = await get('notifications')
  assert.match(notifications, /Webhook URL/)

  const logs = await get('logs')
  assert.match(logs, /Recent activity/)

  const tasks = await get('tasks')
  assert.match(tasks, /Run a sync now/)
})

test('signing in lands on Discover', async () => {
  const response = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'secret123', returnTo: '/settings' }),
  })

  assert.equal(response.status, 303)
  assert.equal(response.headers.get('location'), '/')
})

test('notification settings survive saving another tab', async () => {
  await postForm('/settings', {
    settingsSection: 'notifications',
    settingsTab: 'notifications',
    webhookUrl: 'https://example.com/hook',
    onRequest: 'on',
  })

  const afterNotifications = await settings()
  assert.equal(afterNotifications.raw['notifications.webhookUrl'], 'https://example.com/hook')
  assert.equal(afterNotifications.raw['notifications.onApproval'], 'false')

  await postForm('/settings', {
    settingsSection: 'integrations',
    settingsTab: 'integrations',
    appName: 'Discovarr',
  })

  const afterIntegrations = await settings()
  assert.equal(afterIntegrations.raw['notifications.webhookUrl'], 'https://example.com/hook')
  assert.equal(afterIntegrations.raw['services.radarr.url'], arr.url)
})

test('a profile can be edited in place', async () => {
  const response = await postForm('/settings/profiles/radarr/edit', {
    originalName: 'Kids HD',
    name: 'Kids 4K',
    profileSelect: '4|HD-1080p',
    rootFolder: '/movies-kids',
  })
  assert.equal(response.status, 303)

  const { service } = await settings()
  const edited = service.profiles.find((profile) => profile.name === 'Kids 4K')
  assert.ok(edited, 'the renamed profile should still be listed')
  assert.equal(edited.profileId, 4)
  assert.equal(edited.profileName, 'HD-1080p')
  assert.equal(edited.isDefault, true, 'the edited profile keeps its default flag')

  const page = await (await fetch(`${baseUrl}/settings?tab=integrations`, { headers: { cookie: adminCookie } })).text()
  assert.match(page, /Kids 4K/)
  assert.match(page, /data-dialog-open="profile-radarr-\d+"/)
})

test('Plex availability is checked and linked from the cards', async () => {
  const tested = await (await postForm('/settings/test/plex', {
    settingsSection: 'integrations',
    settingsTab: 'integrations',
    plexEnabledSubmitted: '1',
    plexEnabled: 'on',
    plexUrl: plex.url,
    plexToken: 'plex-token',
  })).text()

  assert.match(tested, /Plex 1\.40\.1 is reachable/)

  // Dune (tmdb 693134) is seeded and reported by the stand-in Plex.
  const catalog = await (await fetch(`${baseUrl}/api/v1/media`, { headers: { cookie: adminCookie } })).json()
  const dune = (catalog.results ?? []).find((item) => item.tmdbId === 693134)
  assert.ok(dune, 'the seeded catalog should hold Dune')

  const discover = await (await fetch(`${baseUrl}/`, { headers: { cookie: adminCookie } })).text()
  // The action is a compact pill inside the card, still a full sentence for
  // screen readers and tooltips.
  assert.match(discover, /title="Play Dune: Part Two on Plex"[\s\S]{0,800}?btn-icon[\s\S]{0,500}?Play<\/a>/)
  assert.match(discover, /app\.plex\.tv\/desktop\/#!\/server\/machine-1/)

  const detail = await (await fetch(`${baseUrl}/media/${dune.id}`, { headers: { cookie: adminCookie } })).text()
  assert.match(detail, /On Plex/)
  assert.match(detail, /library%2Fmetadata%2F501/)
})

test('the recently added Plex job scans only the recent list', async () => {
  const response = await postForm('/settings/jobs/plex-recently-added/run', {})
  assert.equal(response.status, 303)

  const notice = new URL(String(response.headers.get('location')), baseUrl).searchParams.get('notice')
  assert.match(notice, /1 recent title\(s\) in Plex/)
})

test('Discover carries the browse sidebar and pages degrade without TMDB', async () => {
  const discover = await (await fetch(`${baseUrl}/`, { headers: { cookie: adminCookie } })).text()

  assert.match(discover, /class="browse-nav"/)
  assert.match(discover, /href="\/networks"/)
  assert.match(discover, /href="\/studios"/)
  assert.match(discover, /href="\/genres\/movie"/)
  assert.match(discover, /href="\/genres\/tv"/)
  assert.match(discover, /href="\/recommendations"/)

  for (const path of ['/networks', '/studios', '/genres/movie', '/genres/tv', '/recommendations']) {
    const response = await fetch(`${baseUrl}${path}`, { headers: { cookie: adminCookie } })
    const html = await response.text()
    assert.equal(response.status, 200, `${path} should render without a TMDB key`)
    assert.match(html, /TMDB API key/, `${path} should explain the missing key`)
  }
})

test('discover search suggests titles while typing', async () => {
  const anonymous = await fetch(`${baseUrl}/search/suggest?q=du`)
  assert.equal(anonymous.status, 401)

  const page = await (await fetch(`${baseUrl}/`, { headers: { cookie: adminCookie } })).text()
  assert.match(page, /data-suggest="\/search\/suggest"/)
  assert.match(page, /data-search-status/)
  assert.match(page, /data-search-cancel/)
  assert.match(page, /data-search-auto/)
  assert.match(page, /class="page-head discover-head"/)
  // The stylesheet is versioned so a new build is never served from cache.
  assert.match(page, /styles\.css\?v=[0-9a-f]{10}/)

  const response = await fetch(`${baseUrl}/search/suggest?q=du`, { headers: { cookie: adminCookie } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')

  const { results } = await response.json()
  assert.ok(Array.isArray(results) && results.length > 0, 'the seeded catalog should answer a query')
  const dune = results.find((entry) => entry.title === 'Dune: Part Two')
  assert.ok(dune, 'Dune should be suggested for "du"')
  assert.match(dune.href, /^\/media\/\d+$/)
  assert.equal(dune.meta, 'Movie · 2024')
  assert.equal(typeof dune.available, 'boolean')

  const short = await (await fetch(`${baseUrl}/search/suggest?q=d`, { headers: { cookie: adminCookie } })).json()
  assert.deepEqual(short.results, [], 'a single character is not worth a lookup')
})

test('a watchlisted title notifies when the sync finds it in the library', async () => {
  await postForm('/watchlist/toggle', {
    tmdbId: '4242',
    mediaType: 'movie',
    title: 'Watch Arrival',
    returnTo: '/watchlist',
  })

  const sync = await postForm('/settings/sync', {})
  assert.equal(sync.status, 303)

  const page = await (await fetch(`${baseUrl}/notifications`, { headers: { cookie: adminCookie } })).text()
  assert.match(page, /Watch Arrival is now available/)
})

test('the inline script parses as a browser script', async () => {
  // A stray escape once turned a regex into /^// and killed every dialog and
  // the live search in one go; parsing the rendered script catches that.
  const page = await (await fetch(`${baseUrl}/`, { headers: { cookie: adminCookie } })).text()
  // The tag carries a CSP nonce now, so the opening tag is matched with its attributes.
  const scripts = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  assert.ok(scripts.length > 0, 'the layout should inline its script')
  for (const script of scripts) assert.doesNotThrow(() => new Function(script))
})

test('settings download as a file and restore from one', async () => {
  const html = await (
    await fetch(`${baseUrl}/settings?tab=tasks`, { headers: { cookie: adminCookie } })
  ).text()

  assert.match(html, /href="\/settings\/export"/)
  assert.match(html, /href="\/settings\/export\?secrets=1"/)
  assert.match(html, /data-restore-file/)
  assert.match(html, /accept="\.json,application\/json"/)
})

test('auto-approval is a permission on the user, not a global switch', async () => {
  const users = await (await fetch(`${baseUrl}/settings?tab=users`, { headers: { cookie: adminCookie } })).text()
  assert.match(users, /Auto-approve own requests/)

  const general = await (
    await fetch(`${baseUrl}/settings?tab=general`, { headers: { cookie: adminCookie } })
  ).text()
  assert.doesNotMatch(general, /name="autoApprove"/)
})

test('a film Radarr already holds is blocked instead of filing another request', async () => {
  const catalog = await (await fetch(`${baseUrl}/api/v1/media`, { headers: { cookie: adminCookie } })).json()
  const film = (catalog.results ?? []).find(
    (item) =>
      item.mediaType === 'movie' &&
      item.status !== MediaStatus.AVAILABLE &&
      !item.activeRequests
  )
  assert.ok(film, 'the seeded catalog should hold a film that is not available yet')

  arr.movieExists = true
  arr.adoptTmdbId = film.tmdbId
  try {
    const sent = await postForm(`/media/${film.id}/request`, { returnTo: `/media/${film.id}` })
    assert.equal(sent.status, 303)
    assert.match(String(sent.headers.get('location') ?? ''), /err=/)
  } finally {
    arr.movieExists = false
    arr.adoptTmdbId = null
  }

  const list = await (await fetch(`${baseUrl}/api/v1/request?take=20`, { headers: { cookie: adminCookie } })).json()
  const request = (list.results ?? []).find((entry) => entry.media?.id === film.id)
  assert.equal(request, undefined, 'Radarr already holds the film, so no request should exist')
})

test('a series request leaves Sonarr monitoring the seasons to download', async () => {
  const tested = await (
    await postForm('/settings/test/sonarr', {
      appName: 'Discovarr',
      settingsSection: 'integrations',
      settingsTab: 'integrations',
      sonarrEnabled: 'on',
      sonarrUrl: arr.url,
      sonarrApiKey: API_KEY,
    })
  ).text()
  assert.match(tested, /Sonarr 5\.2\.6 is reachable/)

  const catalog = await (await fetch(`${baseUrl}/api/v1/media`, { headers: { cookie: adminCookie } })).json()
  const series = (catalog.results ?? []).find(
    (item) => item.mediaType === 'tv' && item.status !== MediaStatus.AVAILABLE && !item.activeRequests
  )
  assert.ok(series, 'the seeded catalog should hold a series that is not available yet')

  const detail = await (
    await fetch(`${baseUrl}/api/v1/media/${series.id}`, { headers: { cookie: adminCookie } })
  ).json()
  const seasonNumbers = (detail.seasons ?? []).map((season) => season.seasonNumber)
  assert.ok(seasonNumbers.length > 0, 'the seeded series should list its seasons')

  const picked = seasonNumbers[0]
  arr.lastSeries = null
  const sent = await postForm(`/media/${series.id}/request`, {
    seasonsSubmitted: '1',
    season: String(picked),
    returnTo: `/media/${series.id}`,
  })
  assert.equal(sent.status, 303)

  const body = arr.lastSeries
  assert.ok(body, 'Sonarr should have been asked to add the series')
  // Regression: "none" told Sonarr to unmonitor the show and every episode, so
  // the series sat at 0/0 with nothing searching. "skip" keeps the flags below.
  assert.equal(body.addOptions?.monitor, 'skip')
  assert.equal(body.addOptions?.searchForMissingEpisodes, true)
  assert.equal(body.monitored, true)
  assert.deepEqual(
    body.seasons.filter((season) => season.monitored).map((season) => season.seasonNumber),
    [picked]
  )

  // The whole show, which is what the card dialog asks for by default.
  const list = await (await fetch(`${baseUrl}/api/v1/request?take=20`, { headers: { cookie: adminCookie } })).json()
  const filed = (list.results ?? []).find((entry) => entry.media?.id === series.id)
  assert.ok(filed, 'the season request should be listed')
  await fetch(`${baseUrl}/api/v1/request/${filed.id}`, { method: 'DELETE', headers: { cookie: adminCookie } })

  arr.lastSeries = null
  const whole = await postForm(`/media/${series.id}/request`, {
    allSeasons: 'on',
    returnTo: `/media/${series.id}`,
  })
  assert.equal(whole.status, 303)

  const monitored = arr.lastSeries.seasons
    .filter((season) => season.monitored)
    .map((season) => season.seasonNumber)
  // The stub lists seasons 1-3; every season the request covers is monitored.
  assert.deepEqual(monitored, [1, 2, 3].filter((number) => seasonNumbers.includes(number)))
  assert.ok(monitored.length > 0, 'a whole-show request must monitor something')
})
