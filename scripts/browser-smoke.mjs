import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

let chromium
try {
  ;({ chromium } = await import('playwright'))
} catch {
  console.log('Playwright is not installed; skipping browser smoke tests.')
  process.exit(0)
}

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/v1/health`)
      if (response.ok) return
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('Server did not become healthy')
}

const dataDir = mkdtempSync(join(tmpdir(), 'discovarr-browser-smoke-'))
const port = await freePort()
const baseUrl = `http://127.0.0.1:${port}`
const server = spawn(process.execPath, ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATABASE_FILE: join(dataDir, 'db.sqlite'),
    IMAGE_CACHE_DIR: join(dataDir, 'images'),
    ADMIN_EMAIL: 'admin@discovarr.local',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'secret123',
    SEED_DEMO_USER: 'false',
    DEMO_AUTO_LOGIN: '',
    TMDB_API_KEY: '',
    GOOGLE_BOOKS_API_KEY: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.resume()
server.stderr.resume()

let browser
try {
  await waitForHealth(baseUrl)
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  // Sign in and land on Cinema.
  await page.goto(`${baseUrl}/login`)
  await page.fill('input[name=username]', 'admin')
  await page.fill('input[name=password]', 'secret123')
  await Promise.all([page.waitForURL(`${baseUrl}/`), page.click('button[type=submit]')])

  const navText = await page.locator('nav.nav').innerText()
  assert.match(navText, /\bCinema\b/)
  assert.doesNotMatch(navText, /\bDiscover\b/)

  const cards = page.locator('.media-card')
  assert.ok((await cards.count()) > 0, 'Discover should show seeded media cards')
  const card = cards.first()
  const posterBox = await card.locator('.poster-link').boundingBox()
  const actionsBox = await card.locator('.media-actions').boundingBox()
  assert.ok(posterBox && actionsBox, 'a card has a poster and action row')
  assert.ok(
    actionsBox.y > posterBox.y + posterBox.height - 8,
    'card actions sit at the bottom of the card, below the poster'
  )

  const firstHref = await card.locator('.media-title').getAttribute('href')
  assert.ok(firstHref?.startsWith('/media/'), 'a card title opens a media page')
  await page.goto(`${baseUrl}${firstHref}`)
  assert.match(await page.locator('h1').first().innerText(), /\S/)

  // Books page: auto-search shows a working state, and Cancel stops it.
  await page.goto(`${baseUrl}/books`)
  await page.locator('form.search[data-search-auto]').waitFor()
  const search = page.locator('form.search[data-search-auto]')
  await search.locator('input[name=q]').fill('dune')
  const status = search.locator('[data-search-status]')
  const cancel = search.locator('[data-search-cancel]')
  await status.waitFor({ state: 'visible' })
  assert.match(await status.innerText(), /Searching soon/)
  assert.equal(await cancel.isVisible(), true)
  await cancel.click()
  assert.equal(await status.isVisible(), false)
  assert.equal(await cancel.isVisible(), false)
  assert.equal(new URL(page.url()).pathname, '/books')

  // Manual search still works without the timer.
  await Promise.all([
    page.waitForURL(/\/books\?.*q=dune/),
    search.locator('button[type=submit]').click(),
  ])
  assert.match(await page.locator('h1').first().innerText(), /Books/)

  // Settings: About shows the build, Tasks shows the play-link warmup job.
  await page.goto(`${baseUrl}/settings?tab=about`)
  const aboutText = await page.locator('body').innerText()
  // Table headings are upper-cased by CSS, which innerText reports as capitals.
  assert.match(aboutText, /Version/i)
  assert.match(aboutText, /Build/i)
  assert.match(aboutText, /\d+\.\d+\.\d+/)

  const health = await page.evaluate(() => fetch('/api/v1/health').then((response) => response.json()))
  assert.equal(health.status, 'ok')
  assert.ok(health.build && typeof health.build.commit === 'string')

  await page.goto(`${baseUrl}/settings?tab=tasks`)
  assert.match(await page.locator('body').innerText(), /Streaming Play Links Warmup/)

  // Phone width: the page still fits without sideways scrolling.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${baseUrl}/`)
  assert.ok((await page.locator('.media-card').count()) > 0, 'cards still show on a phone')
  const overflows = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  )
  assert.ok(overflows <= 1, `phone layout should not scroll sideways (overflow ${overflows}px)`)

  assert.deepEqual(pageErrors, [], `pages raised browser errors: ${pageErrors.join(' | ')}`)
  console.log('Browser smoke tests passed')
} catch (error) {
  console.error('Browser smoke test failed:', error.message)
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
  server.kill('SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 150))
  rmSync(dataDir, { recursive: true, force: true })
}
