// iPhone (WebKit) smoke checks for the mobile layout: no input zoom, 44px
// targets, keyboard hints, Back closing overlays, and the install note.
// Kept apart from the Chromium smoke test because it downloads a second engine.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

let webkit
let chromium
let devices
try {
  ;({ webkit, chromium, devices } = await import('playwright'))
} catch {
  console.log('Playwright is not installed; skipping iPhone (WebKit) smoke tests.')
  process.exit(0)
}

// WebKit is the real iPhone engine and the default. IOS_BROWSER=chromium runs
// the same page checks with iPhone emulation on a machine without WebKit.
const engineName = process.env.IOS_BROWSER === 'chromium' ? 'chromium' : 'webkit'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const ADMIN = { email: 'admin@discovarr.local', username: 'admin', password: 'secret123' }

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

const dataDir = mkdtempSync(join(tmpdir(), 'discovarr-ios-smoke-'))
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
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_USERNAME: ADMIN.username,
    ADMIN_PASSWORD: ADMIN.password,
    SEED_DEMO_USER: 'false',
    DEMO_AUTO_LOGIN: '',
    TMDB_API_KEY: '',
    GOOGLE_BOOKS_API_KEY: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.resume()
server.stderr.resume()

async function assertNoZoom(page, label) {
  const small = await page.evaluate(() => {
    return [...document.querySelectorAll('input, select, textarea')]
      .filter((field) => {
        if (['hidden', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(field.type)) return false
        if (field.disabled) return false
        const rect = field.getBoundingClientRect()
        const style = getComputedStyle(field)
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      })
      .map((field) => ({
        name: field.name || field.id || field.tagName.toLowerCase(),
        type: field.type,
        size: Number.parseFloat(getComputedStyle(field).fontSize),
      }))
      .filter((field) => field.size < 16)
  })
  assert.deepEqual(small, [], `${label}: form fields below 16px make iOS zoom the page`)
}

async function assertNoSideScroll(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(overflow <= 1, `${label}: page scrolls sideways by ${overflow}px on an iPhone`)
}

let browser
try {
  await waitForHealth(baseUrl)
  browser = await (engineName === 'chromium' ? chromium : webkit).launch({ headless: true })
  const profile = devices['iPhone 15'] ?? devices['iPhone 14'] ?? devices['iPhone 13']
  assert.ok(profile, 'this Playwright build has no iPhone profile')
  const context = await browser.newContext({ ...profile })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  // The login page alone must not zoom when a field takes focus.
  await page.goto(`${baseUrl}/login`)
  await assertNoZoom(page, 'login')
  await assertNoSideScroll(page, 'login')

  // An iPhone Safari tab shows the install hint once, until dismissed.
  const hint = page.locator('[data-ios-install]')
  assert.equal(await hint.isVisible(), true, 'the install hint should show in an iOS Safari tab')
  await page.locator('[data-ios-install-close]').click()
  assert.equal(await hint.isVisible(), false, 'Not now should hide the install hint')
  await page.reload()
  assert.equal(await hint.isVisible(), false, 'a dismissed install hint stays hidden after reload')

  // Sign in and land on Cinema.
  await page.fill('input[name=username]', ADMIN.username)
  await page.fill('input[name=password]', ADMIN.password)
  await Promise.all([page.waitForURL(`${baseUrl}/`), page.click('button[type=submit]')])

  const pagesToCheck = [
    ['/', 'Cinema'],
    ['/books', 'Books'],
    ['/calendar', 'Calendar'],
    ['/watchlist', 'Watchlist'],
    ['/requests', 'Requests'],
    ['/account', 'Account'],
    ['/settings?tab=general', 'Settings general'],
    ['/settings?tab=notifications', 'Settings notifications'],
    ['/settings?tab=books', 'Settings books'],
    ['/settings?tab=tasks', 'Settings tasks'],
    ['/settings?tab=users', 'Settings users'],
  ]
  for (const [path, label] of pagesToCheck) {
    const response = await page.goto(`${baseUrl}${path}`)
    assert.ok(response && response.ok(), `${label} should load`)
    await assertNoZoom(page, label)
    await assertNoSideScroll(page, label)
  }

  // Search fields open the Search key with auto-capitalise and autocorrect off.
  await page.goto(`${baseUrl}/books`)
  const search = page.locator('form.search input[name=q]').first()
  if (await search.count()) {
    assert.equal(await search.getAttribute('enterkeyhint'), 'search')
    assert.equal(await search.getAttribute('autocapitalize'), 'off')
    assert.equal(await search.getAttribute('autocorrect'), 'off')
  }

  // Number fields open a number pad.
  await page.goto(`${baseUrl}/settings?tab=tasks`)
  const minutes = page.locator('input[name=syncIntervalMinutes]').first()
  assert.equal(await minutes.getAttribute('inputmode'), 'numeric')

  // Touch controls are at least 44px tall, and icon-only ones 44px wide.
  await page.goto(`${baseUrl}/`)
  const shortTargets = await page.evaluate(() => {
    const selector = '.btn, .tabbar .tab, .icon-btn, .chip, .link, .back, .panel-toggle, .bell'
    return [...document.querySelectorAll(selector)]
      .filter((element) => {
        if (element.closest('[inert], [hidden]')) return false
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      })
      .map((element) => {
        const rect = element.getBoundingClientRect()
        return {
          label: element.className || element.tagName.toLowerCase(),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        }
      })
      .filter((box) => box.height < 43.5 || (/\b(icon-btn|bell)\b/.test(box.label) && box.width < 43.5))
  })
  assert.deepEqual(shortTargets, [], 'touch controls must be at least 44px in both directions where needed')

  // Back closes the filter/menu sheet instead of leaving Cinema.
  const toggle = page.locator(".panel-toggle[data-panel='nav']").first()
  if (await toggle.isVisible()) {
    await toggle.click()
    await page.waitForFunction(() => document.documentElement.dataset.drawer === 'nav')
    await page.evaluate(() => history.back())
    await page.waitForFunction(() => !document.documentElement.dataset.drawer)
    assert.equal(new URL(page.url()).pathname, '/', 'Back closed the sheet without leaving the page')
  }

  // Back closes a dialog first, too.
  await page.evaluate(() => {
    const dialog = document.createElement('dialog')
    dialog.id = 'ios-smoke-dialog'
    dialog.innerHTML = '<p>Smoke</p><button type="button" data-dialog-close>Close</button>'
    document.body.appendChild(dialog)
    dialog.showModal()
  })
  const before = page.url()
  await page.evaluate(() => history.back())
  await page.waitForFunction(() => !document.getElementById('ios-smoke-dialog')?.open)
  assert.equal(page.url(), before, 'Back closed the dialog without leaving the page')

  assert.deepEqual(pageErrors, [], `pages raised browser errors: ${pageErrors.join(' | ')}`)
  console.log(`iPhone (${engineName === 'chromium' ? 'Chromium emulation' : 'WebKit'}) smoke tests passed`)
} catch (error) {
  console.error('iPhone (WebKit) smoke test failed:', error.message)
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
  server.kill('SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 150))
  rmSync(dataDir, { recursive: true, force: true })
}
