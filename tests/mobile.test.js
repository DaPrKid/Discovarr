import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const ADMIN = { email: 'owner@discovarr.local', username: 'owner', password: 'ownerpass' }

let server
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

function get(path, headers = {}) {
  return fetch(`${baseUrl}${path}`, { redirect: 'manual', headers })
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'discovarr-mobile-'))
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
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_USERNAME: ADMIN.username,
      ADMIN_PASSWORD: ADMIN.password,
      SEED_DEMO_USER: 'false',
      DEMO_AUTO_LOGIN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.resume()
  server.stderr.resume()

  await waitForHealth()

  const login = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: ADMIN.username, password: ADMIN.password }),
  })
  const raw = login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')
  assert.ok(raw, 'expected a session cookie')
  cookie = raw.split(';')[0]
})

after(() => {
  server?.kill('SIGTERM')
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('the stylesheet is keyed by its content, not the app version', async () => {
  const css = readFileSync(join(projectRoot, 'public', 'styles.css'))
  const expected = createHash('sha256').update(css).digest('hex').slice(0, 10)
  const html = await (await get('/', { cookie })).text()

  // The version only moves on a tag, so `?v=1.0.0` left phones on an old
  // stylesheet for whole releases. The hash moves when the bytes do.
  assert.match(html, new RegExp(`/styles\\.css\\?v=${expected}`))
  assert.doesNotMatch(html, /styles\.css\?v=1\.0\.0/)
})

test('every page offers the phone shell and the install metadata', async () => {
  const html = await (await get('/', { cookie })).text()

  // Four tabs for the thumb, and the rest behind the account chip.
  assert.match(html, /<nav class="tabbar" aria-label="Sections">/)
  assert.equal(
    (html.match(/class="tab-icon"/g) ?? []).length,
    4,
    'the tab bar holds four destinations'
  )
  assert.match(html, /class="tab is-active"[^>]*aria-current="page"/)
  assert.match(html, /data-menu/)
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/)
  assert.match(html, /<meta name="theme-color" id="theme-color"/)
  assert.match(html, /rel="apple-touch-icon"/)
  // Desktop keeps the full row of links.
  assert.match(html, /<nav class="nav" aria-label="Sections">/)
})

test('the manifest installs the app instead of bookmarking a tab', async () => {
  const response = await get('/manifest.webmanifest')
  assert.equal(response.status, 200)
  assert.match(String(response.headers.get('content-type')), /application\/manifest\+json/)

  const manifest = await response.json()
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.name, 'Discovarr')
  assert.ok(manifest.icons.length >= 1)
})

test('tables carry a label for every value once they stack', async () => {
  // The token table only renders once there is a token to revoke, and the
  // creation response is the settings page itself, so the token shows once.
  const created = await postForm('/settings/tokens', { name: 'Phone check' })
  assert.equal(created.status, 200)

  const html = await created.text()
  assert.match(html, /New token, shown once/)
  assert.match(html, /<td data-label="Name">Phone check<\/td>/)
  assert.match(html, /<td data-label="Kind">API<\/td>/)
  assert.match(html, /<td data-label="Created">/)
  assert.match(html, /<td data-label="Last used">never<\/td>/)
})

test('the calendar also renders as a list for small screens', async () => {
  const html = await (await get('/calendar', { cookie })).text()
  assert.match(html, /class="cal-agenda/)
  assert.match(html, /class="cal-grid"/)
})

test('a theme picked on one device follows the account to another', async () => {
  // The picker posts here instead of reloading, so the account carries the
  // choice; a second device signing in has to paint it before the first frame.
  const saved = await postForm('/account/theme', { theme: 'teal' })
  assert.equal(saved.status, 204)

  const html = await (await get('/', { cookie })).text()
  assert.match(html, /<html lang="en" data-theme="teal">/)
  // The inline script reads it from the account, so a browser holding an older
  // localStorage value cannot win.
  assert.match(html, /var accountTheme = 'teal'/)

  // A theme nobody offered is refused rather than written to the row.
  const refused = await postForm('/account/theme', { theme: 'neon' })
  assert.ok(refused.status === 400, `expected 400 for an unknown theme, got ${refused.status}`)
  assert.match(await (await get('/', { cookie })).text(), /data-theme="teal"/)

  // Back to the default so later assertions start from a known state.
  assert.equal((await postForm('/account/theme', { theme: 'midnight' })).status, 204)
  assert.match(await (await get('/', { cookie })).text(), /data-theme="midnight"/)
})

test('the account page offers the theme, so every user can set it', async () => {
  const html = await (await get('/account', { cookie })).text()
  assert.match(html, /data-theme-picker/)
  for (const theme of ['midnight', 'cinema', 'teal', 'forest', 'sapphire', 'crimson']) {
    assert.match(html, new RegExp(`<option value="${theme}">`), `${theme} in the picker`)
  }
})

test('the sidebars are sheets over the grid, with both toggles pinned', async () => {
  const css = await (await get('/styles.css')).text()

  // A panel slides over the grid on a phone or tablet instead of taking a column
  // above or below it, and the scrim is what a stray tap closes it with.
  assert.match(css, /@media \(max-width: 1024px\) \{[\s\S]*?\.discover > \.browse-nav,[\s\S]*?position: fixed/)
  assert.match(css, /html\[data-drawer='nav'\] \.discover > \.browse-nav/)
  assert.match(css, /html\[data-drawer='rail'\] \.discover\.has-rail > \.filter-rail/)
  assert.match(css, /\.drawer-scrim \{[\s\S]{0,200}?position: fixed/)
  // The heading of a sheet holds still while its body scrolls.
  assert.match(css, /\.browse-head,\s*\.rail-head \{[\s\S]{0,160}?position: sticky/)
  // Both toggles ride above the bottom bar, which is what makes a panel
  // reachable at any scroll position rather than only at the top of the page.
  assert.match(css, /html \.discover-main \.panel-restore \{[\s\S]{0,200}?position: fixed/)
  assert.match(css, /--thumb-bar/)
  // The page itself must not move sideways; only a section inside it may.
  assert.match(css, /\.page:has\(> \.discover\) \{ overflow-x: clip; \}/)
  assert.match(css, /html\.has-drawer,\s*html\.has-drawer body \{ overflow: hidden; \}/)

  // The markup the script needs: one scrim, and a toggle in each panel header.
  const pages = readFileSync(join(projectRoot, 'src', 'pages.js'), 'utf8')
  assert.match(pages, /class="drawer-scrim" data-drawer-scrim hidden/)
  assert.match(pages, /data-panel="nav"/)
  assert.match(pages, /data-panel="rail"/)

  const views = readFileSync(join(projectRoot, 'src', 'views.js'), 'utf8')
  assert.match(views, /root\.dataset\.drawer = panel/)
  assert.match(views, /scrim\.hidden = !open/)
})

test('the phone rules exist in the stylesheet', async () => {
  const css = await (await get('/styles.css')).text()
  // The swap has to sit above the portrait-tablet band (768-834px), where a
  // six-link top row no longer fits and the bottom bar must already be on.
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.topbar \.nav \{ display: none; \}/)
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.tabbar \{/)
  assert.match(css, /\.tabbar\s*\{[^}]*position: fixed/)
  assert.match(css, /@media \(pointer: coarse\)/)
  assert.match(css, /font-size: 16px/)
  assert.match(css, /min-height: 44px/)
  assert.match(css, /\.table thead\s*\{\s*display: none/)
  assert.match(css, /\.cal-grid\s*\{\s*display: none/)
})

// Small stylesheet reader for the two static checks below. It returns every
// style rule with the at-rules around it and its declarations.
function parseCssRules(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  const stack = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '{') {
      stack.push(source.slice(start, i).trim())
      start = i + 1
    } else if (source[i] === '}') {
      const prelude = stack.pop()
      const body = source.slice(start, i)
      start = i + 1
      if (!prelude || prelude.startsWith('@')) continue
      // Skip keyframes and font-face frames; keep rules inside @media etc.
      if (!stack.every((outer) => /^@(media|supports|layer|container)\b/i.test(outer))) continue
      rules.push({ selector: prelude, media: stack.slice(), decls: parseDeclarations(body) })
    } else if (source[i] === ';' && stack.length === 0) {
      start = i + 1
    }
  }
  return rules
}

function parseDeclarations(body) {
  return body
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const colon = part.indexOf(':')
      if (colon < 0) return []
      const prop = part.slice(0, colon).trim().toLowerCase()
      const raw = part.slice(colon + 1).trim()
      const important = /!\s*important$/i.test(raw)
      return [{ prop, value: raw.replace(/!\s*important$/i, '').trim(), important }]
    })
}

function readStylesheet() {
  return readFileSync(join(projectRoot, 'public', 'styles.css'), 'utf8')
}

const NON_TEXT_TYPES = new Set([
  'checkbox',
  'radio',
  'file',
  'range',
  'color',
  'submit',
  'button',
  'reset',
  'image',
  'hidden',
])
const NON_TEXT_INPUT = /\[\s*type\s*=\s*['"]?(?:checkbox|radio|file|range|color|submit|button|reset|image|hidden)\b/i

function isFormFieldSelector(selector) {
  return selector.split(',').some((part) => {
    if (NON_TEXT_INPUT.test(part)) return false
    return /(?:^|[\s>+~(,])(input|select|textarea)(?=[^\w-]|$)/i.test(part.trim())
  })
}

// Text fields the app renders: a new input type must join the phone rule too,
// or iOS will zoom the page when it takes focus.
function renderedInputTypes() {
  const dir = join(projectRoot, 'src')
  const types = new Set()
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const source = readFileSync(join(dir, name), 'utf8')
    for (const tag of source.matchAll(/<input\b([^>]*)>/g)) {
      const attr = /\btype\s*=\s*["']([^"']*)["']/i.exec(tag[1])
      if (!attr) {
        types.add('text')
        continue
      }
      const kind = attr[1].toLowerCase()
      // Template types like ${type} only ever resolve to radio or checkbox.
      if (/^[a-z-]+$/.test(kind) && !NON_TEXT_TYPES.has(kind)) types.add(kind)
    }
  }
  return [...types].sort()
}

function selectorCoversField(selector, kind) {
  const before = '(?:^|[\\s>+~(,])'
  const pattern =
    kind === 'select' || kind === 'textarea'
      ? new RegExp(`${before}${kind}(?=[^\\w-]|$)`, 'i')
      : new RegExp(`${before}input\\s*\\[\\s*type\\s*=\\s*['"]?${kind}['"]?\\s*\\]`, 'i')
  return pattern.test(selector)
}

// Only px, rem and pt can be measured here. Any other unit (em, %, var(),
// clamp()) returns null, so an important rule that uses it fails the check.
function fontSizePx(value) {
  const match = /^(\d*\.?\d+)(px|rem|pt)$/i.exec(value.trim())
  if (!match) return null
  const n = Number(match[1])
  const unit = match[2].toLowerCase()
  if (unit === 'px') return n
  if (unit === 'pt') return n * (96 / 72)
  return n * 16
}

test('touch screens cannot shrink form fields below 16px', () => {
  const rules = parseCssRules(readStylesheet())

  // The phone rule must win by importance: a normal declaration can be undone
  // by any later rule, whatever its selector.
  const coarseRules = rules.filter(
    (rule) =>
      rule.media.some((media) => /pointer\s*:\s*coarse/i.test(media)) &&
      isFormFieldSelector(rule.selector) &&
      rule.decls.some((decl) => {
        if (decl.prop !== 'font-size' || !decl.important) return false
        const px = fontSizePx(decl.value)
        return px !== null && px >= 16
      })
  )
  assert.ok(coarseRules.length > 0, 'expected a (pointer: coarse) rule with font-size: 16px !important')

  const uncovered = [...renderedInputTypes(), 'select', 'textarea'].filter(
    (kind) => !coarseRules.some((rule) => selectorCoversField(rule.selector, kind))
  )
  assert.deepEqual(uncovered, [], 'the coarse-pointer font rule must cover every text field the app renders')

  // An !important declaration on a field outranks the coarse rule, so it must
  // never set a size below 16px. The font shorthand also resets font-size.
  const shrinkers = []
  for (const rule of rules) {
    if (!isFormFieldSelector(rule.selector)) continue
    for (const decl of rule.decls) {
      if (!decl.important) continue
      if (decl.prop === 'font') shrinkers.push(`${rule.selector} -> font: ${decl.value} !important`)
      if (decl.prop !== 'font-size') continue
      const px = fontSizePx(decl.value)
      if (px === null || px < 16) shrinkers.push(`${rule.selector} -> font-size: ${decl.value} !important`)
    }
  }
  assert.deepEqual(
    shrinkers,
    [],
    'no form field rule may force a size below 16px (use px or rem so it can be measured)'
  )
})

test('backdrop-filter and -webkit-backdrop-filter always come as a pair', () => {
  const problems = []
  for (const rule of parseCssRules(readStylesheet())) {
    const values = (prop) => rule.decls.filter((decl) => decl.prop === prop).map((decl) => decl.value)
    const plain = values('backdrop-filter')
    const webkit = values('-webkit-backdrop-filter')
    for (const value of plain) {
      if (!webkit.includes(value)) {
        problems.push(`${rule.selector} -> backdrop-filter: ${value} has no -webkit- pair`)
      }
    }
    for (const value of webkit) {
      if (!plain.includes(value)) {
        problems.push(`${rule.selector} -> -webkit-backdrop-filter: ${value} has no plain pair`)
      }
    }
  }
  assert.deepEqual(problems, [], 'add both properties with the same value in the same rule')
})

test('hover styles only apply on devices that can hover', () => {
  const rules = parseCssRules(readStylesheet())
  const hoverGuard = /hover\s*:\s*hover/i
  const problems = []
  for (const rule of rules) {
    if (!/:hover/.test(rule.selector)) continue
    if (!rule.media.some((media) => hoverGuard.test(media))) {
      problems.push(`${rule.selector} is not inside @media (hover: hover)`)
    }
  }
  assert.deepEqual(problems, [], 'every :hover rule must sit inside @media (hover: hover)')

  // A rule that pairs hover with another state must be split, so the other
  // state (keyboard focus, an active suggestion) still works on a phone.
  for (const selector of ['.suggest-item.is-active', '.plex-profile:focus-visible', '.plex-profile-locked:focus-within']) {
    const unguarded = rules.some((rule) => {
      if (rule.media.some((media) => hoverGuard.test(media))) return false
      if (/:hover/.test(rule.selector)) return false
      return rule.selector.split(',').some((part) => part.trim() === selector)
    })
    assert.ok(unguarded, `${selector} must stay outside the hover guard`)
  }
})

test('touch screens get 44px targets and readable small text', () => {
  const rules = parseCssRules(readStylesheet())
  const coarse = rules.filter((rule) => rule.media.some((media) => /pointer\s*:\s*coarse/i.test(media)))
  const parts = (rule) => rule.selector.split(',').map((part) => part.trim().replace(/\s+/g, ' '))
  const has = (selector, prop, min) =>
    coarse.some(
      (rule) =>
        parts(rule).includes(selector) &&
        rule.decls.some((decl) => {
          if (decl.prop !== prop) return false
          const px = fontSizePx(decl.value)
          return px !== null && px >= min
        })
    )

  const targets = [
    '.btn',
    '.chip',
    '.link',
    '.back',
    '.nav a',
    '.tab',
    '.watch-tab',
    '.suggest-item',
    '.rail-clear',
    '.rail-group > summary',
    '.menu-body a',
    '.menu-body .link',
    '.toggle > span',
    '.profile-bubble',
    '.plex-profile',
    '.panel-toggle',
    '.icon-btn',
    '.bell',
    '.panel-hide',
    '.hero-arrow',
  ]
  assert.deepEqual(
    targets.filter((selector) => !has(selector, 'min-height', 44)),
    [],
    'touch controls must be at least 44px tall'
  )
  const iconTargets = ['.icon-btn', '.bell', '.panel-hide', '.hero-arrow']
  assert.deepEqual(
    iconTargets.filter((selector) => !has(selector, 'min-width', 44)),
    [],
    'icon-only controls must be at least 44px wide'
  )

  // 0.78rem is 12.48px on a 16px root: the floor for tiny labels on a phone.
  const small = [
    '.badge',
    '.media-meta',
    '.small',
    '.rail-field',
    '.rail-group > summary',
    '.toggle > span',
    '.media-card .media-actions .btn',
    '.watch-row .media-actions .btn',
    '.detail-actions .btn',
  ]
  assert.deepEqual(
    small.filter((selector) => !has(selector, 'font-size', 12.48)),
    [],
    'small labels must stay readable on touch screens'
  )
  assert.ok(has('.tabbar .tab', 'font-size', 12.48), 'tab bar labels must stay readable')
})

test('mobile keyboards match each form field', () => {
  const problems = []
  const dir = join(projectRoot, 'src')
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const source = readFileSync(join(dir, name), 'utf8')
    for (const tag of source.matchAll(/<input\b([^>]*)>/g)) {
      const attr = tag[1]
      const typeMatch = /\btype\s*=\s*["']([^"']*)["']/i.exec(attr)
      const type = typeMatch ? typeMatch[1].toLowerCase() : ''
      if (!type || type.includes('${')) continue
      const need = []
      if (type === 'search') need.push('enterkeyhint="search"', 'autocapitalize="off"', 'autocorrect="off"')
      if (type === 'email') need.push('inputmode="email"', 'autocapitalize="off"', 'autocorrect="off"')
      if (type === 'url') need.push('inputmode="url"', 'autocapitalize="off"', 'autocorrect="off"')
      if (type === 'number') need.push('inputmode="numeric"')
      if (type === 'password') need.push('autocapitalize="off"', 'autocorrect="off"')
      for (const want of need) {
        if (!attr.includes(want)) {
          problems.push(`${name}: <input type="${type}" …> needs ${want}`)
        }
      }
    }
  }
  assert.deepEqual(problems, [], 'give each field the right keyboard, key label and autocorrect setting')
})

test('Back closes overlays and iPhone users are told how to install', async () => {
  const html = await (await get('/', { cookie })).text()

  // The install note exists, and the script only reveals it in an iOS Safari tab.
  assert.match(html, /data-ios-install hidden/)
  assert.match(html, /data-ios-install-close/)
  assert.match(html, /navigator\.standalone === true/)
  assert.match(html, /localStorage\.getItem\('discovarr-ios-install'\)/)

  // Dialogs and sheets share one history stack, and Back pops the top overlay.
  assert.match(html, /window\.DiscovarrBack = \{/)
  assert.match(html, /history\.pushState\(\{ discovarrOverlay: true \}, ''\)/)
  assert.match(html, /addEventListener\('popstate'/)
  assert.match(html, /window\.DiscovarrBack\.dismiss\(hide\)/)
  assert.match(html, /window\.DiscovarrBack\.open\(hide\)/)

  // Home-screen icons and launch images all exist and are served.
  assert.match(
    html,
    /<link rel="apple-touch-icon" id="apple-icon" sizes="180x180" href="\/apple-touch-icon-midnight\.png" \/>/
  )
  assert.match(html, /appleIcon\.href = '\/apple-touch-icon-' \+ theme \+ '\.png'/)
  const startup = [...html.matchAll(/rel="apple-touch-startup-image" href="([^"]+)"/g)].map((match) => match[1])
  assert.ok(startup.length >= 2, 'expected launch image links for portrait and landscape')
  for (const href of startup) {
    assert.ok(existsSync(join(projectRoot, 'public', href.replace(/^\//, ''))), `missing launch image ${href}`)
  }

  const manifest = await (await get('/manifest.webmanifest')).json()
  assert.ok(
    manifest.icons.some((icon) => icon.purpose === 'maskable'),
    'the manifest needs a maskable icon for Android home screens'
  )
  for (const icon of manifest.icons) {
    assert.ok(existsSync(join(projectRoot, 'public', icon.src.replace(/^\//, ''))), `missing manifest icon ${icon.src}`)
  }
  const iconResponse = await get('/apple-touch-icon-midnight.png')
  assert.equal(iconResponse.status, 200)
  assert.match(String(iconResponse.headers.get('content-type')), /image\/png/)
})

test('every full-height rule has a dynamic viewport fallback', () => {
  const problems = []
  for (const rule of parseCssRules(readStylesheet())) {
    rule.decls.forEach((decl, index) => {
      if (!decl.value.includes('100vh')) return
      const fallback = decl.value.replaceAll('100vh', '100dvh')
      const later = rule.decls.slice(index + 1).some((next) => next.prop === decl.prop && next.value === fallback)
      if (!later) problems.push(`${rule.selector} -> ${decl.prop}: ${decl.value} has no 100dvh fallback`)
    })
  }
  assert.deepEqual(problems, [], 'follow each 100vh with 100dvh so iOS toolbars do not clip the layout')
})
