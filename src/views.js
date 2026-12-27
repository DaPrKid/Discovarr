import {
  APP_VERSION,
  MEDIA_STATUS_LABEL,
  MediaRequestStatus,
  MediaStatus,
  MediaType,
  Permission,
  PERMISSION_LABELS,
  REQUEST_STATUS_LABEL,
  Role,
} from './constants.js'
import { stylesVersion } from './assets.js'
import { bookCatalogConfigured } from './bookcatalog.js'
import { countUnreadNotifications, listNotifications } from './db.js'
import { defaultBookRecipient, kindleButtonReady, kindleSendState, listBookRecipients } from './kindle.js'
import { serviceSummary } from './services.js'
import { imageUrl } from './tmdb.js'

export function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]
  )
}

// One icon box for every button, so play, close, star and arrow marks all
// render at the same 16 pixels whatever the button size is.
const BUTTON_ICONS = Object.freeze({
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  star: '<path d="m12 3.6 2.6 5.3 5.9.9-4.3 4.2 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.8l5.9-.9z"/>',
  starFilled: '<path d="m12 3.6 2.6 5.3 5.9.9-4.3 4.2 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.8l5.9-.9z" fill="currentColor"/>',
  muted: '<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="m16 9 5 6m0-6-5 6"/>',
  sound: '<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12"/>',
  arrowLeft: '<path d="M19 12H5m6-6-6 6 6 6"/>',
  arrowRight: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
})

export function btnIcon(name) {
  const path = BUTTON_ICONS[name] ?? ''
  return `<svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${path}</svg>`
}

/**
 * Attributes that turn any title element into a hover preview. The basics are
 * inline so the card can open instantly; the description is fetched once from
 * /preview when the title is first hovered.
 */
export function previewAttrs({ mediaType, tmdbId, title, meta = '', overview = '', posterPath = null } = {}) {
  if (!mediaType || !tmdbId) return ''

  const poster = posterPath ? `/img/w154/${String(posterPath).replace(/^\//, '')}` : ''
  const pairs = [
    ['data-preview', '1'],
    ['data-preview-url', `/preview/${mediaType}/${tmdbId}`],
    ['data-preview-title', title ?? ''],
    ['data-preview-meta', meta],
    ['data-preview-poster', poster],
  ]

  if (overview) pairs.push(['data-preview-overview', overview])

  return pairs.map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join('')
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/**
 * The mark beside the wordmark. Drawn inline rather than shipped as a PNG so it
 * can take the colour of whichever theme is active; the stops read the same
 * --brand-a/--brand-b variables the wordmark is painted with.
 */
function mark() {
  return `<svg class="mark" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="mark-tint" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="var(--brand-a)" />
          <stop offset="1" stop-color="var(--brand-b)" />
        </linearGradient>
      </defs>
      <path class="mark-handle" d="M40.5 40.5 L55 55" stroke="url(#mark-tint)" />
      <circle class="mark-ring" cx="27" cy="27" r="17.5" stroke="url(#mark-tint)" />
      <circle class="mark-disc" cx="27" cy="27" r="13.5" />
      <path class="mark-play" d="M23 20.5 L34.5 27 L23 33.5 Z" />
    </svg>`
}

/**
 * The six themes, in the order the picker lists them. The choice is saved on the
 * account, so a phone and a desktop signed in as the same person match.
 */
export const THEMES = [
  ['midnight', 'Midnight'],
  ['cinema', 'Cinema'],
  ['teal', 'Deep Teal'],
  ['forest', 'Enchanted Forest'],
  ['sapphire', 'Midnight Sapphire'],
  ['crimson', 'Imperial Crimson'],
]

export const THEME_NAMES = THEMES.map(([name]) => name)

/** The appearance picker: on the account page, and in settings for admins. */
export function themeSelect({ label = 'Theme', className = 'rail-field' } = {}) {
  return `<label class="${escapeHtml(className)}">${escapeHtml(label)}
      <select data-theme-picker aria-label="${escapeHtml(label)}">
        ${THEMES.map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}
      </select>
    </label>`
}

/** The last few notifications, for the panel the bell opens. */
function notificationPanel(items) {
  const list = items.length
    ? `<ul class="notif-list">${items
        .map(
          (item) => `<li class="notif-item${item.readAt ? '' : ' is-unread'}">
            <a href="${escapeHtml(item.href || '/notifications')}">${escapeHtml(item.title)}</a>
            <span class="muted small">${escapeHtml(item.createdAt.slice(0, 16).replace('T', ' '))}</span>
          </li>`
        )
        .join('')}</ul>`
    : '<p class="muted small notif-empty">Nothing yet. Approvals, declines and titles arriving show up here.</p>'

  return `<div class="notif-pop" id="notif-pop" hidden>
      <div class="notif-pop-head">
        <strong>Notifications</strong>
        <a class="inline-link small" href="/notifications">See all</a>
      </div>
      ${list}
      ${
        items.length
          ? `<form class="notif-pop-foot" method="post" action="/notifications/clear" data-notif-clear>
              <input type="hidden" name="returnTo" value="" />
              <button class="btn btn-sm btn-ghost" type="submit">Clear notifications</button>
            </form>`
          : ''
      }
    </div>`
}

function tabIcon(path) {
  return `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`
}

/**
 * Four destinations on the bottom bar, the rest under the account chip. Six
 * items never fitted a phone: `.nav` was a row that could not wrap, and the two
 * it clipped were Settings and Activity. A server with Readarr, Shelfarr or a
 * Google Books key gets a fifth, Books, right after Discover.
 */
const TABS = [
  ['discover', '/', 'Cinema', '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>'],
  ['calendar', '/calendar', 'Calendar', '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3.5v3M16 3.5v3"/>'],
  ['watchlist', '/watchlist', 'Watchlist', '<path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.2L5.5 20.5v-16a1 1 0 0 1 1-1z"/>'],
  ['requests', '/requests', 'Requests', '<path d="M3.5 12.5 6 5.5h12l2.5 7v5.5a1.5 1.5 0 0 1-1.5 1.5h-13a1.5 1.5 0 0 1-1.5-1.5z"/><path d="M3.5 12.5h4.5l1 2.5h6l1-2.5h4.5"/>'],
]

function navigation({ user, active, appName, canManageSettings }) {
  // Readarr, Shelfarr or a Google Books key means there is a book shelf to show.
  const booksOn =
    serviceSummary('readarr').enabled || serviceSummary('shelfarr').enabled || bookCatalogConfigured()
  const items = [
    ['discover', '/', 'Cinema'],
    ['calendar', '/calendar', 'Calendar'],
    ['watchlist', '/watchlist', 'Watchlist'],
    ['requests', '/requests', 'Requests'],
    ['activity', '/activity', 'Activity'],
  ]

  // Settings stays in the account menu: a destination that changes the server
  // does not need a top-level tab, and the row is shorter without it.
  if (booksOn) items.splice(1, 0, ['books', '/books', 'Books'])

  const unread = user?.id ? countUnreadNotifications(user.id) : 0
  const recent = user?.id ? listNotifications(user.id, 6) : []

  const tab = ([key, href, label, icon]) =>
    `<a class="tab${active === key ? ' is-active' : ''}" href="${href}"${
      active === key ? ' aria-current="page"' : ''
    }>${tabIcon(icon)}<span class="tab-label">${label}</span></a>`

  const bookTab = [
    'books',
    '/books',
    'Books',
    '<path d="M4.5 5.5A1.5 1.5 0 0 1 6 4h5v15.5H6a1.5 1.5 0 0 0-1.5 1.5z"/><path d="M19.5 5.5A1.5 1.5 0 0 0 18 4h-5v15.5h5a1.5 1.5 0 0 1 1.5 1.5z"/>',
  ]
  const tabs = booksOn ? [TABS[0], bookTab, ...TABS.slice(1)] : TABS
  return `<header class="topbar">
    <a class="brand" href="/">${mark()}<span class="brand-name">${escapeHtml(appName)}</span></a>
    <nav class="nav" aria-label="Sections">
      ${items
        .map(
          ([key, href, label]) =>
            `<a class="${active === key ? 'is-active' : ''}" href="${href}"${
              active === key ? ' aria-current="page"' : ''
            }>${label}</a>`
        )
        .join('')}
    </nav>
    <form class="search topbar-search" method="get" action="/" data-suggest="/search/suggest" data-search-auto>
      <input type="search" name="q" placeholder="Search films, series, books" aria-label="Search films, series and books" enterkeyhint="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      <button class="btn btn-ghost btn-sm" type="submit">Search</button>
    </form>
    <div class="account">
      <div class="notif">
        <a class="bell" href="/notifications" data-notif-toggle aria-expanded="false" aria-controls="notif-pop" aria-label="Notifications${unread ? `, ${unread} unread` : ''}" title="Notifications">
          <svg class="bell-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 9.4a5.8 5.8 0 0 1 11.6 0c0 3.6 1 4.9 1.7 5.8.3.4 0 1-.5 1H5c-.5 0-.8-.6-.5-1 .7-.9 1.7-2.2 1.7-5.8z"/><path d="M10 19.2a2.2 2.2 0 0 0 4 0"/></svg>${unread ? `<span class="bell-count">${unread > 99 ? '99+' : unread}</span>` : ''}
        </a>
        ${notificationPanel(recent)}
      </div>
      <details class="menu" data-menu>
        <summary class="chip" title="Your account">${escapeHtml(user.username)}</summary>
        <div class="menu-body">
          <a href="/account">Account</a>
          ${booksOn ? `<a href="/books"${active === 'books' ? ' aria-current="page"' : ''}>Books</a>` : ''}
          <a href="/notifications">Notifications${unread ? ` <span class="menu-count">${unread > 99 ? '99+' : unread}</span>` : ''}</a>
          <a href="/activity"${active === 'activity' ? ' aria-current="page"' : ''}>Activity</a>
          ${canManageSettings ? `<a href="/settings"${active === 'settings' ? ' aria-current="page"' : ''}>Settings</a>` : ''}
          <form method="post" action="/logout"><button class="link" type="submit">Sign out</button></form>
        </div>
      </details>
    </div>
  </header>
  <nav class="tabbar" aria-label="Sections">${tabs.map(tab).join('')}</nav>`

}

// Launch images for the iPhones and iPads people carry now. iOS shows one while
// the app starts in home-screen mode; without a size match it flashes white.
// Each entry is [pixel width, pixel height, point width, point height, ratio].
const IOS_STARTUP_SCREENS = [
  [1320, 2868, 440, 956, 3],
  [1290, 2796, 430, 932, 3],
  [1284, 2778, 428, 926, 3],
  [1206, 2622, 402, 874, 3],
  [1179, 2556, 393, 852, 3],
  [1170, 2532, 390, 844, 3],
  [1242, 2688, 414, 896, 3],
  [1125, 2436, 375, 812, 3],
  [828, 1792, 414, 896, 2],
  [750, 1334, 375, 667, 2],
]

function iosStartupLinks() {
  return IOS_STARTUP_SCREENS.flatMap(([w, h, pw, ph, dpr]) => [
    `<link rel="apple-touch-startup-image" href="/ios-startup-${w}x${h}.png" media="(device-width: ${pw}px) and (device-height: ${ph}px) and (-webkit-device-pixel-ratio: ${dpr}) and (orientation: portrait)" />`,
    `<link rel="apple-touch-startup-image" href="/ios-startup-${h}x${w}.png" media="(device-width: ${ph}px) and (device-height: ${pw}px) and (-webkit-device-pixel-ratio: ${dpr}) and (orientation: landscape)" />`,
  ]).join('\n    ')
}

export function layout({ appName = 'Discovarr', title = '', user = null, active = '', body = '', canManageSettings = false, version = APP_VERSION }) {
  // The account's theme is rendered into the markup, so a phone shows the same
  // look the desk chose before the first paint rather than after a flash.
  const accountTheme = THEME_NAMES.includes(user?.theme) ? user.theme : ''

  return `<!doctype html>
<html lang="en" data-theme="${escapeHtml(accountTheme || 'midnight')}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${escapeHtml(title)} · ${escapeHtml(appName)}</title>
    <link rel="stylesheet" href="/styles.css?v=${escapeHtml(stylesVersion)}" />
    <link rel="icon" type="image/png" href="/favicon-midnight.png" />
    <link rel="apple-touch-icon" id="apple-icon" sizes="180x180" href="/apple-touch-icon-midnight.png" />
    <link rel="manifest" href="/manifest.webmanifest" />
    ${iosStartupLinks()}
    <meta name="theme-color" id="theme-color" content="#0c0e14" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="apple-mobile-web-app-title" content="${escapeHtml(appName)}" />
    <script>
      // The look follows the account, so it is already in the markup. The copy
      // in localStorage is a fallback for signed-out pages, and it is refreshed
      // from the account on every render so an old browser choice cannot win.
      ;(function () {
        var root = document.documentElement
        var themes = ['midnight', 'cinema', 'teal', 'forest', 'sapphire', 'crimson']
        var accountTheme = '${accountTheme}'
        try {
          if (themes.indexOf(accountTheme) !== -1) {
            root.dataset.theme = accountTheme
            localStorage.setItem('discovarr-theme', accountTheme)
          } else {
            var saved = localStorage.getItem('discovarr-theme')
            if (themes.indexOf(saved) !== -1) root.dataset.theme = saved
          }
        } catch (error) {}
        // Hiding a sidebar is a per-browser choice, applied here so the grid
        // never jumps on load. Phones start with both panels tucked away.
        var panelFlags = { nav: 'hideNav', rail: 'hideRail' }
        Object.keys(panelFlags).forEach(function (panel) {
          var stored = null
          try { stored = localStorage.getItem('discovarr-' + panel) } catch (error) {}
          var hide = stored === null ? window.innerWidth < 900 : stored === 'hidden'
          if (hide) root.dataset[panelFlags[panel]] = '1'
          // With no saved choice the default follows the window, so a tablet
          // rotated into portrait folds its sidebars away without a reload.
          if (stored === null) {
            window.matchMedia('(max-width: 900px)').addEventListener('change', function (event) {
              if (event.matches) root.dataset[panelFlags[panel]] = '1'
              else delete root.dataset[panelFlags[panel]]
            })
          }
        })
        // Every theme has its own tab icon, drawn at 192px so the shape survives
        // the 16px a browser actually renders it at.
        var icon = document.querySelector('link[rel=icon]')
        var appleIcon = document.getElementById('apple-icon')
        var themeMeta = document.getElementById('theme-color')
        // The colours the CSS actually paints the window with, so the browser
        // chrome and a phone's status bar match the app instead of sitting black.
        var chrome = {
          midnight: '#0c0e14', cinema: '#0d0a08', teal: '#07100f',
          forest: '#0f1211', sapphire: '#060a15', crimson: '#0b0709'
        }
        function paintIcon(theme) {
          if (themes.indexOf(theme) === -1) return
          if (icon) icon.href = '/favicon-' + theme + '.png'
          if (appleIcon) appleIcon.href = '/apple-touch-icon-' + theme + '.png'
          if (themeMeta && chrome[theme]) themeMeta.content = chrome[theme]
        }
        paintIcon(root.dataset.theme)
        document.addEventListener('DOMContentLoaded', function () {
          var picker = document.querySelector('[data-theme-picker]')
          if (!picker) return
          picker.value = root.dataset.theme
          picker.addEventListener('change', function () {
            root.dataset.theme = picker.value
            paintIcon(picker.value)
            try { localStorage.setItem('discovarr-theme', picker.value) } catch (error) {}
            // Saved to the account too, so the next device to sign in paints
            // this theme instead of whatever that browser remembered.
            fetch('/account/theme', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: 'theme=' + encodeURIComponent(picker.value)
            }).catch(function () {})
          })
        })
      })()
    </script>
  </head>
  <body>
    ${
      user
        ? navigation({ user, active, appName, canManageSettings })
        : `<header class="topbar"><span class="brand">${mark()}<span class="brand-name">${escapeHtml(appName)}</span></span></header>`
    }
    <aside class="ios-install" data-ios-install hidden aria-label="Install app">
      <p>
        <strong><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4m0 0L8 8m4-4 4 4M5 13v5.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V13"/></svg>Install ${escapeHtml(appName)}</strong>
        <span>Tap Share, then Add to Home Screen.</span>
      </p>
      <button class="btn btn-sm btn-ghost" type="button" data-ios-install-close>Not now</button>
    </aside>
    <main class="page">${body}</main>
    <div class="hover-card" id="hover-card" hidden></div>
    <script>
      // Muted inline trailers: the hero carousel and the title page share one
      // player that clears captions and toggles sound.
      ;(function () {
        var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches

        function send(frame, func, args) {
          if (!frame || !frame.contentWindow) return
          try {
            frame.contentWindow.postMessage(
              JSON.stringify({ event: 'command', func: func, args: args || [] }),
              '*'
            )
          } catch (error) {}
        }

        function clearCaptions(frame) {
          ;['captions', 'cc'].forEach(function (name) {
            send(frame, 'unloadModule', [name])
          })
          send(frame, 'setOption', ['captions', 'track', {}])
        }

        function loadFrame(frame) {
          if (!frame || frame.src) return
          var src = frame.dataset.src || ''
          if (!src) return
          frame.src = src + '&origin=' + encodeURIComponent(window.location.origin)
        }

        function createTrailer(frame, button, onReady) {
          var captionTimer = null
          var soundIcon = function (on) {
            var path = on
              ? '<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12"/>'
              : '<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="m16 9 5 6m0-6-5 6"/>'
            return (
              '<svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
              'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>' +
              (on ? ' Sound on' : ' Sound off')
            )
          }
          var player = {
            play: function () {
              loadFrame(frame)
              send(frame, 'playVideo')
              clearCaptions(frame)
              if (captionTimer) clearInterval(captionTimer)
              captionTimer = setInterval(function () { clearCaptions(frame) }, 2000)
            },
            pause: function () {
              send(frame, 'mute')
              send(frame, 'pauseVideo')
              if (captionTimer) {
                clearInterval(captionTimer)
                captionTimer = null
              }
              if (button) {
                button.setAttribute('aria-pressed', 'false')
                button.innerHTML = soundIcon(false)
              }
            }
          }
          frame.addEventListener('load', function () {
            frame.classList.add('is-ready')
            clearCaptions(frame)
            setTimeout(function () { clearCaptions(frame) }, 700)
            setTimeout(function () { clearCaptions(frame) }, 1800)
            if (onReady) onReady(player)
          })
          if (button) {
            button.addEventListener('click', function () {
              var on = button.getAttribute('aria-pressed') !== 'true'
              button.setAttribute('aria-pressed', on ? 'true' : 'false')
              button.innerHTML = soundIcon(on)
              send(frame, on ? 'unMute' : 'mute')
            })
          }
          return player
        }

        // Hero carousel: cycles through trending titles, plays the active
        // trailer, and pauses for hover, focus, a hidden tab or reduced motion.
        var hero = document.querySelector('[data-hero]')
        if (hero) {
          var slides = Array.prototype.slice.call(hero.querySelectorAll('[data-hero-slide]'))
          var dots = Array.prototype.slice.call(hero.querySelectorAll('[data-hero-dot]'))
          var index = 0
          var timer = null
          var players = slides.map(function (slide, i) {
            var frame = slide.querySelector('[data-hero-video]')
            if (!frame) return null
            return createTrailer(frame, slide.querySelector('[data-hero-sound]'), function (player) {
              if (i === index && !document.hidden) player.play()
            })
          })

          var show = function (next) {
            var target = (next + slides.length) % slides.length
            if (target !== index && players[index]) players[index].pause()
            index = target
            slides.forEach(function (slide, i) {
              var active = i === index
              slide.classList.toggle('is-active', active)
              slide.setAttribute('aria-hidden', active ? 'false' : 'true')
            })
            dots.forEach(function (dot, i) {
              var active = i === index
              dot.classList.toggle('is-active', active)
              dot.setAttribute('aria-current', active ? 'true' : 'false')
            })
            if (players[index]) players[index].play()
          }

          var stop = function () {
            if (timer) clearTimeout(timer)
            timer = null
          }

          var start = function () {
            if (reduce || timer) return
            var dwell = players[index] ? 20000 : 8000
            timer = setTimeout(function () {
              timer = null
              show(index + 1)
              start()
            }, dwell)
          }

          var prev = hero.querySelector('[data-hero-prev]')
          var next = hero.querySelector('[data-hero-next]')
          if (prev) prev.addEventListener('click', function () { show(index - 1); stop(); start() })
          if (next) next.addEventListener('click', function () { show(index + 1); stop(); start() })
          dots.forEach(function (dot, i) {
            dot.addEventListener('click', function () { show(i); stop(); start() })
          })
          hero.addEventListener('mouseenter', stop)
          hero.addEventListener('mouseleave', start)
          hero.addEventListener('focusin', stop)
          hero.addEventListener('focusout', function (event) {
            if (!hero.contains(event.relatedTarget)) start()
          })
          document.addEventListener('visibilitychange', function () {
            var player = players[index]
            if (!player) return
            if (document.hidden) {
              stop()
              player.pause()
            } else {
              player.play()
              start()
            }
          })
          if (slides.length) {
            show(0)
            start()
          }
        }

        // Title page trailer: the same player, loaded straight away.
        var detail = document.querySelector('[data-detail-trailer]')
        if (detail) {
          var detailFrame = detail.querySelector('[data-detail-video]')
          if (detailFrame) {
            var detailPlayer = createTrailer(
              detailFrame,
              detail.querySelector('[data-detail-sound]'),
              function (player) {
                if (!document.hidden) player.play()
              }
            )
            loadFrame(detailFrame)
            document.addEventListener('visibilitychange', function () {
              if (document.hidden) detailPlayer.pause()
              else detailPlayer.play()
            })
          }
        }
      })()

      // iOS has no Escape key. Back and the edge swipe close the top dialog or
      // sheet on the page first, and only then walk the browser history.
      ;(function () {
        var stack = []
        var dialogClosers = typeof WeakMap === 'function' ? new WeakMap() : null

        function isEntry() {
          return Boolean(history.state && history.state.discovarrOverlay)
        }

        function forget(close) {
          var index = stack.lastIndexOf(close)
          if (index !== -1) stack.splice(index, 1)
        }

        window.DiscovarrBack = {
          open: function (close) {
            stack.push(close)
            try {
              history.pushState({ discovarrOverlay: true }, '')
            } catch (error) {}
          },
          // A button, the scrim or Escape asked to close: the history entry goes
          // away first, so Back stays in step with what the screen shows.
          dismiss: function (close) {
            if (stack[stack.length - 1] === close && isEntry()) {
              history.back()
              return
            }
            forget(close)
            close()
          },
          // The overlay went away on its own (a link left the page, the window
          // grew): drop the entry without another Back.
          silent: function (close) {
            forget(close)
          },
          // Called from a dialog's own close event: drop the pushed entry unless
          // Back is what closed it.
          closed: function (close) {
            if (stack[stack.length - 1] !== close) {
              forget(close)
              return
            }
            if (isEntry()) history.back()
            else stack.pop()
          },
        }

        window.addEventListener('popstate', function () {
          if (!stack.length) return
          var close = stack.pop()
          try {
            close()
          } catch (error) {}
        })

        if (typeof HTMLDialogElement === 'function') {
          var proto = HTMLDialogElement.prototype
          var nativeShow = proto.showModal
          if (typeof nativeShow === 'function') {
            proto.showModal = function () {
              if (this.open) return nativeShow.apply(this, arguments)
              var dialog = this
              var close = function () {
                if (dialog.open) dialog.close()
              }
              nativeShow.apply(this, arguments)
              if (dialogClosers) dialogClosers.set(dialog, close)
              window.DiscovarrBack.open(close)
            }
            document.addEventListener(
              'close',
              function (event) {
                var dialog = event.target
                if (!dialog || dialog.tagName !== 'DIALOG' || !dialogClosers) return
                var close = dialogClosers.get(dialog)
                if (!close) return
                dialogClosers.delete(dialog)
                window.DiscovarrBack.closed(close)
              },
              true
            )
          }
        }
      })()

      // An iPhone installs the app, and can receive web push, only through
      // Share -> Add to Home Screen. Safari hides that in a normal tab, so a
      // small note says where it is, once, until dismissed.
      ;(function () {
        var note = document.querySelector('[data-ios-install]')
        if (!note) return
        var ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
        var standalone =
          navigator.standalone === true ||
          (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
        var dismissed = false
        try {
          dismissed = localStorage.getItem('discovarr-ios-install') === 'hidden'
        } catch (error) {}
        if (!ios || standalone || dismissed) return
        note.hidden = false
        var close = note.querySelector('[data-ios-install-close]')
        if (close) {
          close.addEventListener('click', function () {
            note.hidden = true
            try {
              localStorage.setItem('discovarr-ios-install', 'hidden')
            } catch (error) {}
          })
        }
      })()

      // Profile dialogs and "where to watch" toggles: tiny, no dependencies.
      document.addEventListener('click', (event) => {
        // Destructive buttons ask first through data-confirm: a nonce-based
        // policy means an inline onclick attribute would never run at all.
        const guarded = event.target.closest('[data-confirm]')
        if (guarded && !window.confirm(guarded.dataset.confirm)) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        const opener = event.target.closest('[data-dialog-open]')
        if (opener) {
          const dialog = document.getElementById(opener.dataset.dialogOpen)
          if (dialog) dialog.showModal()
          return
        }
        const closer = event.target.closest('[data-dialog-close]')
        if (closer) closer.closest('dialog')?.close()
      })

      // A Request button on a card opens the same dialog the title page offers,
      // so the quality profile is chosen rather than assumed. Without this
      // script the form still posts, it just takes the default profile.
      ;(function () {
        var dialog = document.getElementById('card-request-dialog')
        if (!dialog) return
        var form = dialog.querySelector('[data-card-request-form]')
        if (!form) return
        var titleNode = dialog.querySelector('[data-card-request-title]')
        var submitNode = dialog.querySelector('[data-card-request-submit]')

        function setField(name, value) {
          var field = form.querySelector('[name="' + name + '"]')
          if (field) field.value = value
        }

        document.addEventListener('submit', function (event) {
          var trigger = event.target.closest ? event.target.closest('form[data-request-card]') : null
          if (!trigger) return
          event.preventDefault()
          var data = trigger.dataset
          var isTv = data.mediaType === 'tv'
          form.action = trigger.getAttribute('action') || '/media/import'
          setField('returnTo', data.returnTo || '/')
          setField('tmdbId', data.tmdbId || '')
          setField('mediaType', data.mediaType || 'movie')
          if (titleNode) titleNode.textContent = 'Request ' + (data.title || 'this title')
          if (submitNode) submitNode.textContent = 'Request ' + (isTv ? 'series' : 'movie')
          dialog.querySelectorAll('[data-card-request-profiles]').forEach(function (group) {
            var active = group.dataset.cardRequestProfiles === (isTv ? 'tv' : 'movie')
            group.hidden = !active
            group.querySelectorAll('select').forEach(function (select) {
              select.disabled = !active
              if (active) select.name = 'profile'
              else select.removeAttribute('name')
            })
          })
          dialog.showModal()
        })
      })()

      // A request asked from a card is answered in place: the dialog posts the
      // form itself, closes, and the card becomes the Requested badge a reload
      // would have drawn. The grid keeps its scroll position instead of jumping
      // to the requests page. Without script the same form still posts.
      ;(function () {
        var dialog = document.getElementById('card-request-dialog')
        if (!dialog || !window.fetch || !window.FormData) return
        var form = dialog.querySelector('form[data-card-request-form]')
        var submit = dialog.querySelector('[data-card-request-submit]')
        if (!form) return

        function mark() {
          var badge = document.createElement('span')
          badge.className = 'badge badge-pending'
          badge.textContent = 'Requested'
          return badge
        }

        function say(message) {
          var line = form.querySelector('[data-card-request-error]')
          if (!line) {
            line = document.createElement('p')
            line.className = 'error small'
            line.setAttribute('role', 'alert')
            line.setAttribute('data-card-request-error', '')
            form.insertBefore(line, form.querySelector('.request-actions'))
          }
          line.textContent = message
        }

        form.addEventListener('submit', function (event) {
          event.preventDefault()
          if (submit) submit.disabled = true

          var asked = String(form.tmdbId ? form.tmdbId.value : '')
          say('')

          fetch(form.action, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              accept: 'application/json',
              'content-type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams(new FormData(form)).toString()
          })
            .then(function (response) {
              return response.json().then(function (body) {
                return {
                  ok: response.ok && body.ok !== false,
                  message: body.error || body.notice || 'Request failed'
                }
              })
            })
            .then(function (result) {
              if (submit) submit.disabled = false
              if (!result.ok) {
                say(result.message)
                return
              }

              dialog.close()
              document.querySelectorAll('form[data-request-card]').forEach(function (card) {
                if (card.dataset.tmdbId === asked) card.replaceWith(mark())
              })
              // The title page asks through its own dialog; the button that
              // opened it becomes the badge there.
              var opener = document.querySelector('[data-dialog-open="request-dialog"]')
              if (opener) opener.replaceWith(mark())
            })
            .catch(function () {
              if (submit) submit.disabled = false
              say('The request could not be sent. Try again.')
            })
        })
      })()

      // The account menu is a <details>, so it opens without script; closing it
      // on an outside click and on Escape is what a menu is expected to do.
      ;(function () {
        var menu = document.querySelector('[data-menu]')
        if (!menu) return
        document.addEventListener('click', function (event) {
          if (menu.open && !menu.contains(event.target)) menu.open = false
        })
        document.addEventListener('keydown', function (event) {
          if (event.key === 'Escape' && menu.open) menu.open = false
        })
      })()

      // The bell opens a small panel over the page instead of leaving it, and
      // the same button closes it again, so a glance never loses your place.
      ;(function () {
        var toggle = document.querySelector('[data-notif-toggle]')
        var pop = document.getElementById('notif-pop')
        if (!toggle || !pop) return
        var clearForm = pop.querySelector('[data-notif-clear]')
        if (clearForm) {
          var returnField = clearForm.querySelector('[name="returnTo"]')
          var here = window.location.pathname + window.location.search
          if (returnField) returnField.value = here
          clearForm.addEventListener('submit', function (event) {
            if (!window.fetch) return
            event.preventDefault()
            var button = clearForm.querySelector('button[type="submit"]')
            if (button) button.disabled = true
            fetch(clearForm.action, {
              method: 'POST',
              credentials: 'same-origin',
              headers: {
                accept: 'application/json',
                'content-type': 'application/x-www-form-urlencoded'
              },
              body: 'returnTo=' + encodeURIComponent(here)
            })
              .then(function (response) {
                if (!response.ok) throw new Error('Could not clear notifications')
                pop.querySelectorAll('.notif-list, .notif-pop-foot').forEach(function (node) {
                  node.remove()
                })
                if (!pop.querySelector('.notif-empty')) {
                  var empty = document.createElement('p')
                  empty.className = 'muted small notif-empty'
                  empty.textContent = 'Nothing yet. Approvals, declines and titles arriving show up here.'
                  var head = pop.querySelector('.notif-pop-head')
                  if (head) head.insertAdjacentElement('afterend', empty)
                }
                var badge = toggle.querySelector('.bell-count')
                if (badge) badge.remove()
                document.querySelectorAll('.menu-count').forEach(function (node) {
                  node.remove()
                })
                toggle.setAttribute('aria-label', 'Notifications')
                toggle.setAttribute('title', 'Notifications')
              })
              .catch(function () {
                if (button) button.disabled = false
              })
          })
        }
        function close() {
          pop.hidden = true
          toggle.setAttribute('aria-expanded', 'false')
        }
        function open() {
          pop.hidden = false
          toggle.setAttribute('aria-expanded', 'true')
        }
        toggle.addEventListener('click', function (event) {
          event.preventDefault()
          if (pop.hidden) open()
          else close()
          return false
        })
        document.addEventListener('click', function (event) {
          if (pop.hidden) return
          if (pop.contains(event.target) || toggle.contains(event.target)) return
          close()
        })
        document.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') close()
        })
      })()

      // Sidebar panels: a column beside the grid on a desk, a sheet that slides
      // over it on a phone or tablet. The desk remembers the choice per browser;
      // the sheet simply opens and closes, and the page behind it does not move.
      // The settings sections collapse into a picker in the narrow shell, so
      // choosing one is a submit; the noscript button covers scripts being off.
      // A series lists every volume. "Select all" ticks the books still
      // missing, and the button counts them before the request goes out.
      ;(function () {
        var form = document.querySelector('[data-series-form]')
        if (!form) return
        var toggle = form.querySelector('[data-select-all]')

        function boxes() {
          return Array.prototype.slice
            .call(form.querySelectorAll('[data-series-book]'))
            .filter(function (box) {
              return !box.disabled
            })
        }

        function refresh() {
          var list = boxes()
          var chosen = list.filter(function (box) {
            return box.checked
          }).length
          if (toggle) {
            toggle.checked = list.length > 0 && chosen === list.length
            toggle.indeterminate = chosen > 0 && chosen < list.length
          }
        }

        if (toggle) {
          toggle.addEventListener('change', function () {
            boxes().forEach(function (box) {
              box.checked = toggle.checked
            })
            refresh()
          })
        }
        form.addEventListener('change', function (event) {
          if (event.target && event.target.hasAttribute('data-series-book')) refresh()
        })
        refresh()
      })()

      ;(function () {
        document.querySelectorAll('[data-settings-picker]').forEach(function (picker) {
          picker.addEventListener('change', function () {
            if (picker.form) picker.form.submit()
          })
        })
      })()

      ;(function () {
        var root = document.documentElement
        var panelFlags = { nav: 'hideNav', rail: 'hideRail' }
        var sheet = window.matchMedia('(max-width: 1024px)')
        var scrim = document.querySelector('[data-drawer-scrim]')

        // The filter panel is a plain GET form, so choosing a network is a
        // full page load. Without carrying the open sheet across it, the panel
        // slammed shut on the first tick and the rest of the list was hidden
        // behind the thumb that closed it.
        function syncSheetField() {
          var field = document.querySelector('form.filter-rail [data-sheet-field]')
          if (field) field.value = sheet.matches ? root.dataset.drawer || '' : ''
        }

        function refresh() {
          var open = root.dataset.drawer || ''
          if (scrim) scrim.hidden = !open
          root.classList.toggle('has-drawer', Boolean(open))
          // A closed sheet is only moved off-screen, so its links stay in the
          // Tab order and in a screen reader's way. The inert attribute removes it from
          // both, and comes off again when the panel is a visible column.
          var panels = {
            nav: document.querySelector('.discover > .browse-nav'),
            rail: document.querySelector('.discover.has-rail > .filter-rail'),
          }
          Object.keys(panels).forEach(function (name) {
            var panel = panels[name]
            if (!panel) return
            var tucked = sheet.matches && open !== name
            if (tucked) {
              panel.setAttribute('inert', '')
              panel.setAttribute('aria-hidden', 'true')
            } else {
              panel.removeAttribute('inert')
              panel.removeAttribute('aria-hidden')
            }
          })
          syncSheetField()
          document.querySelectorAll('[data-panel]').forEach(function (button) {
            var panel = button.dataset.panel
            var pressed = sheet.matches ? open === panel : root.dataset[panelFlags[panel]] !== '1'
            button.setAttribute('aria-pressed', pressed ? 'true' : 'false')
          })
        }

        function hide() {
          var open = root.dataset.drawer
          if (!open) return
          delete root.dataset.drawer
          refresh()
          // The sheet that held focus is inert now, so hand focus back to the
          // button that opened it instead of dropping it on the body.
          if (sheet.matches) {
            var opener = document.querySelector("[data-panel='" + open + "']")
            if (opener) opener.focus()
          }
        }

        // Back on a phone closes the open sheet before it leaves the page.
        function requestClose() {
          if (!root.dataset.drawer) return
          if (window.DiscovarrBack) window.DiscovarrBack.dismiss(hide)
          else hide()
        }

        document.querySelectorAll('[data-panel]').forEach(function (button) {
          var panel = button.dataset.panel
          button.addEventListener('click', function (event) {
            if (sheet.matches) {
              // One button opens and closes its sheet, so a thumb never has to
              // find a second target behind the panel it just opened.
              event.preventDefault()
              if (root.dataset.drawer === panel) requestClose()
              else {
                root.dataset.drawer = panel
                refresh()
                if (window.DiscovarrBack) window.DiscovarrBack.open(hide)
              }
              return
            }
            var hidden = root.dataset[panelFlags[panel]] === '1'
            if (hidden) delete root.dataset[panelFlags[panel]]
            else root.dataset[panelFlags[panel]] = '1'
            try {
              localStorage.setItem('discovarr-' + panel, hidden ? 'shown' : 'hidden')
            } catch (error) {}
            refresh()
            // The grid changes width when a panel goes, so anything laid out
            // against the old column count needs to know it moved.
            document.dispatchEvent(new CustomEvent('discovarr:panels'))
          })
        })

        if (scrim) scrim.addEventListener('click', requestClose)
        document.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') requestClose()
        })
        // Picking something in the sheet is the end of the job, so it closes.
        document.querySelectorAll('.browse-nav a, .filter-rail a').forEach(function (link) {
          link.addEventListener('click', function () {
            if (!root.dataset.drawer) return
            if (window.DiscovarrBack) window.DiscovarrBack.silent(hide)
            hide()
          })
        })
        sheet.addEventListener('change', function () {
          if (!root.dataset.drawer) {
            refresh()
            return
          }
          if (window.DiscovarrBack) window.DiscovarrBack.silent(hide)
          hide()
          refresh()
        })
        // A sheet the previous page handed over reopens, so applying a filter
        // does not lose the panel it was applied from. Back closes it first.
        if (sheet.matches) {
          var carried = ''
          try {
            carried = new URLSearchParams(window.location.search).get('sheet') || ''
          } catch (error) {}
          if (carried === 'nav' || carried === 'rail') {
            root.dataset.drawer = carried
            if (window.DiscovarrBack) window.DiscovarrBack.open(hide)
          }
        }
        refresh()
      })()

      // Networks and studios are long lists: the rail keeps the first few,
      // searches them, and offers the rest behind a button. Nothing is hidden
      // in the markup, so a browser without this script still sees every entry.
      ;(function () {
        var lists = document.querySelectorAll('[data-brand-list]')
        Array.prototype.forEach.call(lists, function (list) {
          var items = list.querySelectorAll('[data-brand-items] .toggle')
          var limit = Number(list.getAttribute('data-brand-limit')) || 8
          var more = list.querySelector('[data-brand-more]')
          var search = list.querySelector('[data-brand-search]')
          var empty = list.querySelector('[data-brand-empty]')
          var found = list.querySelector('[data-brand-found]')
          var results = list.querySelector('[data-brand-results]')
          var note = list.querySelector('[data-brand-note]')
          var remote = list.getAttribute('data-brand-remote')
          var field = list.getAttribute('data-brand-name') || 'network'
          var expanded = false
          var remoteShown = 0
          var pending = null
          var timer = null

          if (more) more.setAttribute('data-more-label', more.textContent)

          function localMatch(term) {
            for (var index = 0; index < items.length; index += 1) {
              if (items[index].textContent.toLowerCase().indexOf(term) !== -1) return true
            }
            return false
          }

          function paint(term) {
            var shown = 0
            Array.prototype.forEach.call(items, function (item, index) {
              var hit = !term || item.textContent.toLowerCase().indexOf(term) !== -1
              var visible = hit && (term || expanded || index < limit)
              item.hidden = !visible
              if (visible) shown += 1
            })
            if (more) more.hidden = Boolean(term) || expanded
            if (empty) empty.hidden = shown > 0 || remoteShown > 0
          }

          function setNote(text) {
            if (!note) return
            note.textContent = text
            note.hidden = !text
          }

          function clearRemote() {
            remoteShown = 0
            if (results) results.textContent = ''
            if (found) found.hidden = true
            setNote('')
          }

          // A name the panel does not carry comes back as ordinary checkboxes,
          // so ticking one submits the same form as the ones already printed.
          function showRemote(rows) {
            clearRemote()

            if (!rows.length) {
              setNote('TMDB has no match for that either.')
              if (empty) empty.hidden = true
              return
            }

            rows.forEach(function (row) {
              var label = document.createElement('label')
              label.className = 'toggle'

              var input = document.createElement('input')
              input.type = 'checkbox'
              // A network search that only matched a streaming service sends the
              // row back as a provider, so ticking it filters by provider.
              input.name = row.field || field
              input.value = String(row.id)

              var span = document.createElement('span')
              span.textContent = row.name

              label.appendChild(input)
              label.appendChild(span)
              results.appendChild(label)
            })

            remoteShown = rows.length
            found.hidden = false
            setNote('From TMDB — tick one to filter')
            if (empty) empty.hidden = true
          }

          function lookup(term) {
            if (!remote || !results) return
            if (pending) pending.abort()

            var controller = new AbortController()
            pending = controller
            setNote('Searching TMDB…')

            fetch(remote + '&q=' + encodeURIComponent(term), {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
              signal: controller.signal
            })
              .then(function (response) {
                return response.ok ? response.json() : { items: [] }
              })
              .then(function (body) {
                if (!controller.signal.aborted) showRemote(body.items || [])
              })
              .catch(function () {
                if (!controller.signal.aborted) clearRemote()
              })
          }

          paint('')

          if (search) {
            search.addEventListener('input', function () {
              var term = search.value.trim().toLowerCase()
              clearRemote()
              paint(term)

              if (timer) clearTimeout(timer)
              if (pending) pending.abort()

              // Only when the printed list has no answer: otherwise the match is
              // already on screen and a request per keystroke would be waste.
              if (term.length >= 2 && !localMatch(term)) {
                timer = setTimeout(function () {
                  lookup(term)
                }, 250)
              }
            })
            // Enter belongs to the search box, not to the filter form.
            search.addEventListener('keydown', function (event) {
              if (event.key === 'Enter') event.preventDefault()
            })
          }

          if (more) {
            more.addEventListener('click', function () {
              expanded = !expanded
              more.setAttribute('aria-expanded', expanded ? 'true' : 'false')
              more.textContent = expanded ? 'Show fewer' : more.getAttribute('data-more-label')
              paint('')
            })
          }
        })
      })()

      // Push notifications. The permission prompt only opens from a click, so
      // nothing is registered until the card asks for it, and a browser that is
      // not on HTTPS says so instead of failing at the prompt.
      ;(function () {
        var card = document.querySelector('[data-push-card]')
        if (!card) return

        var status = card.querySelector('[data-push-status]')
        var enable = card.querySelector('[data-push-enable]')
        var disable = card.querySelector('[data-push-disable]')
        var test = card.querySelector('[data-push-test]')

        function say(text, kind) {
          if (!status) return
          status.textContent = text
          status.dataset.kind = kind || ''
        }

        function show(subscribed) {
          if (enable) enable.hidden = subscribed
          if (disable) disable.hidden = !subscribed
          if (test) test.hidden = !subscribed
        }

        function bytes(base64) {
          var raw = atob(String(base64).replace(/-/g, '+').replace(/_/g, '/'))
          var out = new Uint8Array(raw.length)
          for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
          return out
        }

        // A subscription is bound to the VAPID key that created it. After a
        // reinstall with a fresh database this server holds a new key pair, and
        // a subscription made under the old one can never be delivered to: the
        // push service rejects the signature. Comparing the keys is the only way
        // to tell, because the subscription itself looks healthy.
        function sameKey(subscription, base64) {
          try {
            var current = subscription.options && subscription.options.applicationServerKey
            if (!current) return false
            var wanted = bytes(base64)
            var have = new Uint8Array(current)
            if (have.length !== wanted.length) return false
            for (var i = 0; i < have.length; i++) {
              if (have[i] !== wanted[i]) return false
            }
            return true
          } catch (error) {
            return false
          }
        }

        if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
          if (enable) enable.disabled = true
          say('This browser cannot show push notifications.')
          return
        }

        if (!window.isSecureContext) {
          if (enable) enable.disabled = true
          say('Notifications need an HTTPS address. Open Discovarr through your reverse proxy to turn them on.', 'error')
          return
        }

        var registered = null

        function worker() {
          if (!registered) {
            registered = navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function () {
              return navigator.serviceWorker.ready
            })
          }
          return registered
        }

        function subscribe() {
          if (enable) enable.disabled = true
          say('Asking the browser for permission…')

          Notification.requestPermission()
            .then(function (permission) {
              if (permission !== 'granted') {
                say('Permission was not granted, so this device stays quiet.', 'error')
                return null
              }
              return Promise.all([
                worker(),
                fetch('/api/v1/push', { credentials: 'same-origin' }).then(function (response) {
                  return response.json()
                })
              ])
            })
            .then(function (result) {
              if (!result) return null
              var ready = result[0]
              var keys = result[1]
              return ready.pushManager.getSubscription().then(function (subscription) {
                var fresh = function () {
                  return ready.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: bytes(keys.publicKey)
                  })
                }

                if (!subscription) return fresh()
                if (sameKey(subscription, keys.publicKey)) return subscription

                // Made under an older key, so it has to be replaced rather than
                // handed back: a stale subscription that looks fine is worse than
                // no subscription, because nothing ever arrives.
                return subscription.unsubscribe().then(fresh)
              })
            })
            .then(function (subscription) {
              if (!subscription) return null
              return fetch('/api/v1/push/subscribe', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(subscription.toJSON())
              }).then(function (response) {
                if (!response.ok) throw new Error('the server did not accept the subscription')
                show(true)
                say('This device will notify you about your requests.', 'ok')
              })
            })
            .catch(function (error) {
              say('Could not turn notifications on: ' + error.message, 'error')
            })
            .then(function () {
              if (enable) enable.disabled = false
            })
        }

        function unsubscribe() {
          if (disable) disable.disabled = true
          worker()
            .then(function (ready) {
              return ready.pushManager.getSubscription()
            })
            .then(function (subscription) {
              if (!subscription) return null
              return fetch('/api/v1/push/unsubscribe', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ endpoint: subscription.endpoint })
              }).then(function () {
                return subscription.unsubscribe()
              })
            })
            .then(function () {
              show(false)
              say('This device will no longer be notified.')
            })
            .catch(function (error) {
              say('Could not turn notifications off: ' + error.message, 'error')
            })
            .then(function () {
              if (disable) disable.disabled = false
            })
        }

        function sendTest() {
          if (test) test.disabled = true
          say('Sending a test…')
          fetch('/api/v1/push/test', { method: 'POST', credentials: 'same-origin' })
            .then(function (response) {
              return response.json()
            })
            .then(function (result) {
              var sent = Number(result.sent) > 0
              say(
                sent
                  ? 'Test sent. It should appear in a moment.'
                  : 'Nothing was delivered — check that this device is still subscribed.',
                sent ? 'ok' : 'error'
              )
            })
            .catch(function (error) {
              say('The test failed: ' + error.message, 'error')
            })
            .then(function () {
              if (test) test.disabled = false
            })
        }

        if (enable) enable.addEventListener('click', subscribe)
        if (disable) disable.addEventListener('click', unsubscribe)
        if (test) test.addEventListener('click', sendTest)

        // A device that subscribed on an earlier visit shows the right buttons,
        // but only when its subscription was made with the key this server holds.
        Promise.all([
          worker().then(function (ready) {
            return ready.pushManager.getSubscription()
          }),
          fetch('/api/v1/push', { credentials: 'same-origin' }).then(function (response) {
            return response.json()
          })
        ])
          .then(function (result) {
            var subscription = result[0]
            var usable = Boolean(subscription) && sameKey(subscription, result[1].publicKey)
            show(usable)
            // The card is rendered with the HTTPS hint, so say plainly where this
            // device stands once the answer is known.
            say(
              usable
                ? 'This device is subscribed.'
                : subscription
                  ? 'This device needs setting up again after the server changed.'
                  : 'Notifications are off for this device.',
              usable ? 'ok' : ''
            )
          })
          .catch(function () {})
      })()

      // A last row that stops short of the edge reads as a broken grid, so the
      // grid borrows just enough titles from the next page to finish the row it
      // is on. It reuses the server's own card markup, and asks for nothing when
      // the row already ends flush or there is no next page.
      ;(function () {
        var grid = document.querySelector('.grid[data-fill]')
        if (!grid) return
        var next = document.querySelector('.pager a[rel=next]')
        if (!next) return

        var base = grid.children.length
        var pool = null
        var requested = false
        var appended = []

        function columns() {
          var first = grid.firstElementChild
          if (!first) return 0
          var top = Math.round(first.getBoundingClientRect().top)
          var count = 0
          for (var node = first; node; node = node.nextElementSibling) {
            if (Math.round(node.getBoundingClientRect().top) !== top) break
            count++
          }
          return count
        }

        function wanted() {
          var cols = columns()
          if (cols < 2) return 0
          return (cols - (base % cols)) % cols
        }

        function trim(keep) {
          while (appended.length > keep) appended.pop().remove()
        }

        function extend(keep) {
          while (appended.length < keep && pool && pool[appended.length]) {
            var card = pool[appended.length].cloneNode(true)
            card.setAttribute('data-filler', '')
            grid.appendChild(card)
            appended.push(card)
          }
        }

        function fill() {
          var keep = wanted()
          if (appended.length > keep) return trim(keep)
          if (appended.length === keep) return
          if (pool) return extend(keep)
          if (requested) return
          requested = true
          fetch(next.href, { credentials: 'same-origin' })
            .then(function (response) { return response.ok ? response.text() : '' })
            .then(function (html) {
              var doc = new DOMParser().parseFromString(html, 'text/html')
              pool = Array.prototype.slice.call(doc.querySelectorAll('.grid > .media-card'))
              fill()
            })
            .catch(function () { pool = [] })
        }

        fill()
        var timer = null
        function refill() {
          clearTimeout(timer)
          timer = setTimeout(fill, 150)
        }
        window.addEventListener('resize', refill)
        document.addEventListener('discovarr:panels', refill)
      })()

      // Discover search suggests titles as you type. Leaving the field and
      // pressing the button still runs the plain GET form, so nothing depends
      // on this script or on the suggestion endpoint being reachable.
      ;(function () {
        var forms = document.querySelectorAll('form.search[data-suggest]')
        if (!forms.length) return
        Array.prototype.forEach.call(forms, function (form) {
        var input = form.querySelector('input[type=search]')
        if (!input) return
        var panel = document.createElement('div')
        panel.className = 'search-suggest'
        panel.setAttribute('role', 'listbox')
        panel.hidden = true
        form.appendChild(panel)

        var timer = null
        var controller = null
        var active = -1
        var items = []

        function escapeText(value) {
          return String(value == null ? '' : value).replace(/[&<>"']/g, function (character) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
          })
        }

        function close() {
          panel.hidden = true
          panel.innerHTML = ''
          items = []
          active = -1
        }

        function paint() {
          if (!items.length) return close()
          panel.innerHTML = items
            .map(function (entry, index) {
              var poster = entry.posterPath ? String(entry.posterPath) : ''
              var directPoster =
                poster.indexOf('http://') === 0 ||
                poster.indexOf('https://') === 0 ||
                poster.indexOf('/img/') === 0
              var thumbSrc = directPoster
                ? poster
                : '/img/w92/' + (poster.charAt(0) === '/' ? poster.slice(1) : poster)
              var thumb = poster
                ? '<img class="suggest-poster" src="' + escapeText(thumbSrc) +
                  '" alt="" loading="lazy" />'
                : '<span class="suggest-poster is-empty" aria-hidden="true"></span>'
              return (
                '<a class="suggest-item' + (index === active ? ' is-active' : '') +
                '" role="option" aria-selected="' + (index === active) +
                '" href="' + escapeText(entry.href) + '">' + thumb +
                '<span class="suggest-text"><span class="suggest-title">' + escapeText(entry.title) +
                '</span><span class="suggest-meta">' + escapeText(entry.meta) + '</span></span>' +
                (entry.available ? '<span class="badge badge-available">Available</span>' : '') +
                '</a>'
              )
            })
            .join('')
          panel.hidden = false
        }

        function load() {
          var value = input.value.trim()
          if (value.length < 2) return close()
          var type = form.querySelector('input[name=type]')
          var url =
            form.dataset.suggest + '?q=' + encodeURIComponent(value) +
            (type && type.value ? '&type=' + encodeURIComponent(type.value) : '')
          if (controller) controller.abort()
          controller = new AbortController()
          fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin', signal: controller.signal })
            .then(function (response) { return response.ok ? response.json() : { results: [] } })
            .then(function (data) {
              items = Array.isArray(data.results) ? data.results : []
              active = -1
              paint()
            })
            .catch(function () {})
        }

        input.setAttribute('autocomplete', 'off')
        input.addEventListener('input', function () {
          clearTimeout(timer)
          timer = setTimeout(load, 3000)
        })
        input.addEventListener('keydown', function (event) {
          if (panel.hidden || !items.length) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            active = (active + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
            paint()
          } else if (event.key === 'Enter' && active >= 0) {
            event.preventDefault()
            window.location.href = items[active].href
          } else if (event.key === 'Escape') {
            close()
          }
        })
        document.addEventListener('click', function (event) {
          if (!form.contains(event.target)) close()
        })
        })
      })()

      // A search box starts its search after a short pause in typing, so a
      // person does not have to press Enter or the Search button. The button
      // and Enter still submit at once, and without this script the form works
      // the same way it did before.
      ;(function () {
        var forms = document.querySelectorAll('form.search[data-search-auto]')
        if (!forms.length) return
        forms.forEach(function (form) {
          var input = form.querySelector('input[type=search]')
          if (!input) return
          var status = form.querySelector('[data-search-status]')
          var cancel = form.querySelector('[data-search-cancel]')
          var timer = null
          var initial = input.value.trim()

          function stop() {
            clearTimeout(timer)
            timer = null
            if (cancel) cancel.hidden = true
          }

          function paint(text, waiting) {
            if (status) {
              status.hidden = !text
              status.textContent = text || ''
            }
            if (cancel) cancel.hidden = !waiting
          }

          if (cancel) {
            cancel.addEventListener('click', function () {
              stop()
              paint('', false)
              input.focus()
            })
          }

          input.addEventListener('input', function () {
            stop()
            var value = input.value.trim()
            if (!value.length || value === initial) {
              paint('', false)
              return
            }
            paint('Searching in 3 seconds…', true)
            timer = setTimeout(function () {
              if (input.value.trim() === initial) return
              paint('Searching…', false)
              if (form.requestSubmit) form.requestSubmit()
              else form.submit()
            }, 3000)
          })
          form.addEventListener('submit', function () {
            stop()
            if (input.value.trim().length >= 1) paint('Searching…', false)
          })
        })
      })()

      // The Send to Kindle button follows the latest send: Sending…, then
      // Sent or Failed, without a reload. Only a page with a pending send polls.
      ;(function () {
        var forms = document.querySelectorAll('form[data-kindle-send]')
        if (!forms.length) return

        function paint(form, data) {
          var button = form.querySelector('button[type=submit]')
          if (!button) return
          var state = data.state || 'idle'
          form.dataset.sendState = state
          button.classList.remove('is-pending', 'is-sent', 'is-failed')
          if (state !== 'idle') button.classList.add('is-' + state)
          button.textContent = data.label || 'Send to Kindle'
          button.disabled = state === 'pending'
          if (state === 'pending') button.title = 'Sending to ' + data.recipient + '…'
          else if (state === 'sent') button.title = 'Sent to ' + data.recipient + '. Press to send again.'
          else if (state === 'failed') button.title = data.error ? 'Failed: ' + data.error : 'Send failed. Press to try again.'
          else if (data.recipient) button.title = 'Send to ' + data.recipient
        }

        function poll() {
          var pending = false
          var requests = Array.prototype.map.call(forms, function (form) {
            var url = '/api/v1/kindle/status?mediaId=' + encodeURIComponent(form.dataset.mediaId || '')
            return fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
              .then(function (response) { return response.ok ? response.json() : null })
              .then(function (data) {
                if (!data) return
                paint(form, data)
                if (data.state === 'pending') pending = true
              })
              .catch(function () {})
          })
          Promise.all(requests).then(function () {
            if (pending) setTimeout(poll, 1500)
          })
        }

        var anyPending = Array.prototype.some.call(forms, function (form) {
          return form.dataset.sendState === 'pending'
        })
        if (anyPending) setTimeout(poll, 500)
      })()

      // The header search carries the current query on a results page.
      ;(function () {
        if (window.location.pathname !== '/') return
        var input = document.querySelector('.topbar-search input[name=q]')
        if (!input || input.value) return
        var value = new URLSearchParams(window.location.search).get('q')
        if (value) input.value = value
      })()

      // A camera scan fills the Books search box with the ISBN barcode.
      // Browsers without BarcodeDetector (iOS Safari) keep the manual box.
      ;(function () {
        var button = document.querySelector('[data-barcode-scan]')
        var dialog = document.querySelector('[data-barcode-dialog]')
        if (!button || !dialog) return
        if (!('BarcodeDetector' in window) || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return
        button.hidden = false
        var form = button.closest('form')
        var input = form ? form.querySelector('input[name=q]') : null
        var video = dialog.querySelector('[data-barcode-video]')
        var status = dialog.querySelector('[data-barcode-status]')
        var closeButton = dialog.querySelector('[data-barcode-close]')
        var stream = null
        var timer = null
        var scanning = false
        var detector = null
        try {
          detector = new window.BarcodeDetector({ formats: ['ean_13'] })
        } catch (error) {
          try { detector = new window.BarcodeDetector() } catch (second) { detector = null }
        }
        function stop() {
          scanning = false
          clearTimeout(timer)
          if (stream) {
            stream.getTracks().forEach(function (track) { track.stop() })
            stream = null
          }
          try { video.pause() } catch (error) {}
          video.srcObject = null
          if (dialog.open) dialog.close()
        }
        function found(raw) {
          var digits = String(raw || '').replace(/[^0-9]/g, '')
          if (digits.length !== 13 && digits.length !== 10) return false
          stop()
          if (input) {
            input.value = digits
            if (form.requestSubmit) form.requestSubmit()
            else form.submit()
          }
          return true
        }
        function scan() {
          if (!scanning || !detector) return
          detector.detect(video).then(function (codes) {
            if (!scanning) return
            var raw = codes && codes.length ? codes[0].rawValue : ''
            if (raw && found(raw)) return
            timer = setTimeout(scan, 250)
          }).catch(function () {
            if (scanning) timer = setTimeout(scan, 400)
          })
        }
        function open() {
          if (typeof dialog.showModal === 'function') dialog.showModal()
          else dialog.setAttribute('open', '')
          if (status) status.textContent = "Hold the book's barcode in the frame."
          if (!detector) {
            if (status) status.textContent = 'This browser cannot scan barcodes. Type the ISBN instead.'
            return
          }
          navigator.mediaDevices
            .getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
            .then(function (media) {
              stream = media
              video.srcObject = media
              var playing = video.play()
              if (playing && playing.catch) playing.catch(function () {})
              scanning = true
              scan()
            })
            .catch(function (error) {
              if (status) {
                status.textContent =
                  error && error.name === 'NotAllowedError'
                    ? 'Camera permission was blocked. Type the ISBN instead.'
                    : 'Could not start the camera. Type the ISBN instead.'
              }
            })
        }
        button.addEventListener('click', open)
        if (closeButton) closeButton.addEventListener('click', stop)
        dialog.addEventListener('cancel', function (event) {
          event.preventDefault()
          stop()
        })
        dialog.addEventListener('close', stop)
      })()

      // The filter panel applies as soon as a toggle or menu changes; the
      // Apply button keeps it usable (and submit-only) without this script.
      ;(function () {
        var panel = document.querySelector('form.filter-rail[data-filter-form]')
        if (!panel) return
        panel.addEventListener('change', function (event) {
          var field = event.target
          if (field.matches('input[type=checkbox], input[type=radio], select')) panel.requestSubmit()
        })
      })()

      // Each filter group remembers whether it was open. Without this the page
      // redraws the panel on every change and unticking the last network or
      // studio folds the group you were working in.
      ;(function () {
        var rail = document.querySelector('form.filter-rail')
        if (!rail) return
        var key = 'discovarr-rail-groups'
        var saved = {}
        try {
          saved = JSON.parse(localStorage.getItem(key) || '{}') || {}
        } catch (error) {
          saved = {}
        }
        rail.querySelectorAll('details.rail-group[data-group]').forEach(function (group) {
          var name = group.dataset.group
          if (typeof saved[name] === 'boolean') group.open = saved[name]
          group.addEventListener('toggle', function () {
            saved[name] = group.open
            try {
              localStorage.setItem(key, JSON.stringify(saved))
            } catch (error) {}
          })
        })
      })()
    
      // "All seasons" hides and disables the season boxes; without this script
      // the same fields still post, just with the list open.
      document.querySelectorAll('[data-season-all]').forEach(function (toggle) {
        var form = toggle.closest('form')
        var list = form ? form.querySelector('[data-season-list]') : null
        if (!list) return
        var sync = function () {
          list.hidden = toggle.checked
          list.querySelectorAll('input[type=checkbox]').forEach(function (input) {
            input.disabled = toggle.checked
          })
        }
        toggle.addEventListener('change', sync)
        sync()
      })

      // A backed-up settings file restores by picking the file, not by pasting
      // its contents. The textarea stays for anyone without JavaScript.
      ;(function () {
        var form = document.querySelector('[data-restore-form]')
        if (!form) return
        var input = form.querySelector('[data-restore-file]')
        var payload = form.querySelector('[data-restore-payload]')
        var label = form.querySelector('[data-restore-name]')
        if (!input || !payload) return
        input.addEventListener('change', function () {
          var file = input.files && input.files[0]
          if (!file) {
            if (label) label.hidden = true
            return
          }
          file.text().then(function (text) {
            payload.value = text
            if (label) {
              label.textContent = 'Loaded ' + file.name + ' · ' + Math.round(file.size / 1024) + ' KB'
              label.hidden = false
            }
          }).catch(function () {})
        })
      })()

      // A database snapshot is binary, so it is posted as the body of one
      // request instead of being pasted into a field the way settings are.
      ;(function () {
        var form = document.querySelector('[data-db-restore-form]')
        if (!form) return
        var input = form.querySelector('[data-db-restore-file]')
        var confirmInput = form.querySelector('[data-db-restore-confirm]')
        var status = form.querySelector('[data-db-restore-status]')
        if (!input || !confirmInput) return

        var say = function (text) {
          if (!status) return
          status.textContent = text
          status.hidden = false
        }

        form.addEventListener('submit', function (event) {
          event.preventDefault()
          var file = input.files && input.files[0]
          if (!file) {
            say('Choose a snapshot file first.')
            return
          }
          if (confirmInput.value.trim().toUpperCase() !== 'RESTORE') {
            say('Type RESTORE to confirm.')
            return
          }

          say('Uploading ' + file.name + '…')
          fetch('/settings/backup/restore', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/vnd.sqlite3',
              'x-restore-confirm': 'RESTORE'
            },
            body: file
          })
            .then(function (response) {
              return response
                .json()
                .catch(function () { return {} })
                .then(function (body) {
                  if (!response.ok) throw new Error(body.error || 'The restore failed.')
                  return body
                })
            })
            .then(function (body) {
              window.location.href =
                '/settings?tab=tasks&notice=' +
                encodeURIComponent('Restored ' + (body.source || 'the snapshot') + ' over the database.')
            })
            .catch(function (error) { say(error.message) })
        })
      })()

      // Episode lists load the first time a season is opened.
      document.querySelectorAll('details[data-episodes]').forEach(function (block) {
        block.addEventListener('toggle', function () {
          if (!block.open || block.dataset.loaded) return
          block.dataset.loaded = '1'
          var target = block.querySelector('.episode-list')
          fetch(block.dataset.episodes, { headers: { accept: 'text/html' }, credentials: 'same-origin' })
            .then(function (response) { return response.ok ? response.text() : 'Episodes could not be loaded.' })
            .then(function (html) { if (target) target.innerHTML = html })
            .catch(function () { if (target) target.textContent = 'Episodes could not be loaded.' })
        })
      })

      // "Select all" in the collection panel leaves films already held alone.
      document.querySelectorAll('[data-collection-all]').forEach(function (toggle) {
        var form = toggle.closest('form')
        if (!form) return
        toggle.addEventListener('change', function () {
          form.querySelectorAll('[data-collection-part]').forEach(function (input) {
            if (!input.disabled) input.checked = toggle.checked
          })
        })
      })

      // Hover previews: every title carries its own summary inline, and the
      // description is fetched once the first time it is hovered. Pointer, touch
      // and keyboard all work, and the card is kept inside the window.
      ;(function () {
        var card = document.getElementById('hover-card')
        if (!card || !window.fetch) return

        var cache = {}
        var showing = null

        card.innerHTML =
          '<div class="hover-art"><img alt="" loading="lazy" /></div>' +
          '<div class="hover-text"><strong class="hover-title"></strong>' +
          '<span class="hover-meta"></span><p class="hover-overview"></p></div>'

        var art = card.querySelector('.hover-art')
        var image = card.querySelector('img')
        var titleNode = card.querySelector('.hover-title')
        var metaNode = card.querySelector('.hover-meta')
        var overviewNode = card.querySelector('.hover-overview')

        function place(x, y) {
          card.style.left = '0px'
          card.style.top = '0px'
          var box = card.getBoundingClientRect()
          var left = Math.max(12, Math.min(x + 16, window.innerWidth - box.width - 12))
          var top = y + 18
          if (top + box.height > window.innerHeight - 12) top = Math.max(12, y - box.height - 18)
          card.style.left = left + 'px'
          card.style.top = top + 'px'
        }

        function hide() {
          showing = null
          card.hidden = true
        }

        function fill(node) {
          titleNode.textContent = node.dataset.previewTitle || ''
          metaNode.textContent = node.dataset.previewMeta || ''
          overviewNode.textContent = node.dataset.previewOverview || 'Loading the description…'
          var poster = node.dataset.previewPoster || ''
          art.hidden = !poster
          if (poster) image.src = poster
          return node
        }

        function overviewFor(node) {
          if (node.dataset.previewOverview) return
          var url = node.dataset.previewUrl
          if (!url) return
          if (!cache[url]) {
            cache[url] = fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
              .then(function (response) { return response.ok ? response.json() : null })
              .catch(function () { return null })
          }
          cache[url].then(function (data) {
            if (showing !== node) return
            overviewNode.textContent =
              data && data.overview ? data.overview : 'No description is available for this title yet.'
            if (data && data.meta && !node.dataset.previewMeta) metaNode.textContent = data.meta
            if (data && data.posterPath && !node.dataset.previewPoster) {
              art.hidden = false
              var art = String(data.posterPath)
              if (art.charAt(0) === '/') art = art.slice(1)
              image.src = '/img/w154/' + art
            }
          })
        }

        function consider(target, x, y) {
          var node = target && target.closest ? target.closest('[data-preview]') : null
          if (!node || node === showing) return
          showing = fill(node)
          card.hidden = false
          place(x, y)
          overviewFor(node)
        }

        document.addEventListener('pointerover', function (event) {
          consider(event.target, event.clientX, event.clientY)
        })
        document.addEventListener('pointermove', function (event) {
          if (!showing) return
          var node = event.target.closest ? event.target.closest('[data-preview]') : null
          if (!node) return hide()
          place(event.clientX, event.clientY)
        })
        document.addEventListener('focusin', function (event) {
          var node = event.target.closest ? event.target.closest('[data-preview]') : null
          if (!node) return
          var box = node.getBoundingClientRect()
          consider(node, box.left, box.bottom - 10)
        })
        document.addEventListener('focusout', hide)
        document.addEventListener('scroll', hide, true)
        document.addEventListener('keydown', function (event) { if (event.key === 'Escape') hide() })
      })()

</script>
  </body>
</html>`
}

export function alert({ notice, error } = {}) {
  return `${notice ? `<p class="alert alert-ok">${escapeHtml(notice)}</p>` : ''}${
    error ? `<p class="alert alert-err">${escapeHtml(error)}</p>` : ''
  }`
}

// ---------------------------------------------------------------------------
// Media pieces
// ---------------------------------------------------------------------------

export function poster(media, extraClass = '') {
  // TMDB paths are relative to /img; a book cover is an absolute URL or a
  // same-host /img/cover address, so both are used as they arrived.
  const raw = media.posterPath
  const remote = typeof raw === 'string' && /^https?:\/\//i.test(raw)
  const coverProxy = typeof raw === 'string' && raw.startsWith('/img/cover')
  const artwork = remote || coverProxy ? raw : imageUrl(raw, 'w342')

  if (artwork) {
    const src = remote || coverProxy ? raw : `/img/w342/${String(raw).replace(/^\//, '')}`
    return `<div class="poster ${extraClass}">
      <img src="${escapeHtml(src)}" alt="${escapeHtml(media.title)} poster" loading="lazy" />
    </div>`
  }

  const hue = ((Number(media.id) || Number(media.tmdbId) || 1) * 47 + 205) % 360
  const initials = String(media.title ?? '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0] ?? '')
    .join('')
    .toUpperCase()

  return `<div class="poster ${extraClass}" style="--hue:${hue}"><span>${escapeHtml(initials)}</span></div>`
}

/**
 * The Send to Kindle button for an available ebook, beside the play button
 * spot on a card or title page. It sends straight to the default address.
 */
export function kindleSendButton(media, returnTo = '/', user = null) {
  if (!media?.id || !kindleButtonReady()) return ''

  const recipients = listBookRecipients(user)
  const recipient = defaultBookRecipient(user) ?? recipients[0] ?? null
  const state = kindleSendState(media.id, user)
  const title = media.title ?? 'book'
  let hint
  if (state.state === 'pending') hint = `Sending to ${state.recipient}…`
  else if (state.state === 'sent') hint = `Sent to ${state.recipient}. Press to send again.`
  else if (state.state === 'failed') hint = state.error ? `Failed: ${state.error}` : 'Send failed. Press to try again.'
  else
    hint = recipient
      ? `Send to ${recipient.email}`
      : user && user.role !== 'admin'
        ? 'Add your Kindle email under Account'
        : 'Set a default email in Settings → Books'

  const picker =
    recipients.length > 1
      ? `<select class="kindle-recipient" name="recipient" aria-label="Send ${escapeHtml(title)} to">${recipients
          .map(
            (entry) =>
              `<option value="${escapeHtml(entry.email)}"${
                entry.email === (recipient?.email ?? '') ? ' selected' : ''
              }>${escapeHtml(entry.label ? `${entry.label} — ${entry.email}` : entry.email)}</option>`
          )
          .join('')}</select>`
      : recipient
        ? `<input type="hidden" name="recipient" value="${escapeHtml(recipient.email)}" />`
        : ''
  const stateClass = state.state === 'idle' ? '' : ` is-${state.state}`
  const disabled = state.state === 'pending' ? ' disabled' : ''
  return `<form method="post" action="/media/${escapeHtml(String(media.id))}/send-kindle" class="kindle-send" data-kindle-send data-media-id="${escapeHtml(
    String(media.id)
  )}" data-send-state="${escapeHtml(state.state)}">
      <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}" />
      ${picker}
      <button class="btn btn-sm btn-kindle${stateClass}" type="submit" title="${escapeHtml(hint)}" aria-label="Send ${escapeHtml(title)} to Kindle"${disabled}>${escapeHtml(state.label)}</button>
    </form>`
}

export function requestAction(item, local, returnTo, plex = null, user = null) {
  if (local && local.status === MediaStatus.AVAILABLE) {
    const type = local.mediaType ?? item?.mediaType
    const entry = { id: local.id ?? item?.id, title: local.title ?? item?.title }
    return `<span class="badge badge-available">Available</span>${
      type === MediaType.BOOK ? kindleSendButton(entry, returnTo, user) : ''
    }`
  }

  // Already playable in Plex: offering Request again would file a duplicate
  // for something the household can watch right now.
  if (plex) {
    return '<span class="badge badge-available">Available</span>'
  }

  // A title the download manager already holds is on its way even when the
  // request that put it there has been closed or failed, so the card says so
  // instead of offering a request the *arr would refuse.
  const queued =
    local &&
    (local.activeRequests > 0 ||
      local.myActiveRequests > 0 ||
      local.status === MediaStatus.PENDING ||
      local.status === MediaStatus.PROCESSING ||
      local.status === MediaStatus.PARTIALLY_AVAILABLE)

  if (queued) return '<span class="badge badge-pending">Requested</span>'

  const bookType = (local?.mediaType ?? item?.mediaType) === MediaType.BOOK
  const audioType = (local?.mediaType ?? item?.mediaType) === MediaType.AUDIOBOOK

  // A book or audiobook row is always in our own catalogue, so the card files
  // the same request a film card does. The card says nothing about which
  // catalogue supplied the row; the request button is the whole action.
  if (bookType || audioType) {
    const entry = local ?? item
    if (!entry?.id) return '<span class="badge badge-pending">Not synced</span>'
    return `<form method="post" action="/media/${escapeHtml(String(entry.id))}/request">
      <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}" />
      <button class="btn btn-sm" type="submit">Request</button>
    </form>`
  }

  const action = local ? `/media/${local.id}/request` : '/media/import'
  const tmdbId = local?.tmdbId ?? item?.tmdbId ?? ''
  const mediaType = local?.mediaType ?? item?.mediaType ?? MediaType.MOVIE
  const title = local?.title ?? item?.title ?? ''

  // The hidden fields keep this a working request without JavaScript. With it,
  // the layout script opens the same dialog the title page uses, so the quality
  // profile is asked for instead of assumed.
  return `<form method="post" action="${escapeHtml(action)}" data-request-card
      data-return-to="${escapeHtml(returnTo)}" data-tmdb-id="${escapeHtml(tmdbId)}"
      data-media-type="${escapeHtml(mediaType)}" data-title="${escapeHtml(title)}">
    <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}" />
    ${
      local
        ? ''
        : `<input type="hidden" name="tmdbId" value="${escapeHtml(tmdbId)}" />
           <input type="hidden" name="mediaType" value="${escapeHtml(mediaType)}" />`
    }
    <button class="btn btn-sm" type="submit">Request</button>
  </form>`
}

/** A collection in the poster grid, for the collections filter. */
export function collectionCard(collection) {
  const parts = Array.isArray(collection.parts) ? collection.parts : []
  const cover = collection.posterPath ?? parts.find((part) => part.posterPath)?.posterPath ?? null
  const years = parts
    .map((part) => String(part.releaseDate ?? '').slice(0, 4))
    .filter(Boolean)
    .sort()
  const span = years.length > 1 ? `${years[0]}–${years[years.length - 1]}` : ''
  const href = `/collection/${escapeHtml(String(collection.id))}`

  return `<article class="media-card collection-card">
    <a href="${href}" class="poster-link">${poster({
      id: collection.id,
      title: collection.name,
      posterPath: cover,
    })}<span class="collection-ribbon">Collection</span></a>
    <div class="media-body">
      <a class="media-title" href="${href}">${escapeHtml(collection.name)}</a>
      <p class="media-meta">${parts.length} film${parts.length === 1 ? '' : 's'}${
        span ? ` · ${escapeHtml(span)}` : ''
      }</p>
      <div class="media-actions"><a class="btn btn-sm btn-ghost" href="${href}">Open collection</a></div>
    </div>
  </article>`
}

/**
 * The quality-profile picker inside the shared request dialog. The select only
 * gets its name when the dialog decides which media type is being requested, so
 * the two pickers never both submit.
 */
function profilePickerBlock(profiles) {
  const list = Array.isArray(profiles) ? profiles : []

  if (list.length === 0) {
    return '<p class="muted small">No Radarr or Sonarr profile is set up for this yet, so the request waits for an administrator.</p>'
  }

  if (list.length === 1) {
    return `<div class="request-profile profile-readout">
      <span class="muted small">Quality profile</span>
      <strong>${escapeHtml(list[0].name)}</strong>
      ${list[0].profileName ? `<span class="muted small">${escapeHtml(list[0].profileName)}</span>` : ''}
    </div>`
  }

  return `<label class="request-profile">Quality profile
    <select data-profile-select>
      ${list
        .map(
          (profile, index) =>
            `<option value="${index}" ${profile.isDefault ? 'selected' : ''}>${escapeHtml(profile.name)}${
              profile.isDefault ? ' (default)' : ''
            }</option>`
        )
        .join('')}
    </select>
  </label>`
}

/**
 * One request dialog for the whole page, so the Request button on any card asks
 * the same questions as the title page instead of filing with a guessed profile.
 */
export function cardRequestDialog({ movieProfiles = [], tvProfiles = [] } = {}) {
  return `<dialog class="dialog request-dialog" id="card-request-dialog">
    <form method="post" action="/media/import" class="stack" data-card-request-form>
      <input type="hidden" name="returnTo" value="/" />
      <input type="hidden" name="tmdbId" value="" />
      <input type="hidden" name="mediaType" value="movie" />
      <div class="dialog-head">
        <h2 data-card-request-title>Request</h2>
        <button class="icon-btn" type="button" data-dialog-close aria-label="Close">${btnIcon('close')}</button>
      </div>
      <p class="muted small" data-card-request-note>Pick the quality profile the download should use. A series request covers every season; open its page to pick single seasons.</p>
      <div data-card-request-profiles="movie">${profilePickerBlock(movieProfiles)}</div>
      <div data-card-request-profiles="tv" hidden>${profilePickerBlock(tvProfiles)}</div>
      <div class="request-actions">
        <button class="btn" type="submit" data-card-request-submit>Request</button>
        <button class="btn btn-ghost" type="button" data-dialog-close>Cancel</button>
      </div>
    </form>
  </dialog>`
}

export function mediaCard(item, { returnTo = '/', local = null, plex = null, watch = null, user = null } = {}) {
  const entry = local ?? (item.id ? item : null)
  // A seeded or imported row can lack artwork while TMDB has it; prefer the
  // local record but borrow the poster rather than falling back to initials.
  const view = { ...(entry ?? item) }
  if (!view.posterPath && item?.posterPath) view.posterPath = item.posterPath

  const mediaType = view.mediaType ?? item.mediaType
  const meta =
    mediaType === MediaType.TV
      ? `Series${view.seasonsCount ? ` · ${view.seasonsCount} seasons` : ''}`
      : mediaType === MediaType.BOOK
        ? `Book${view.author ? ` · ${view.author}` : ''}`
        : mediaType === MediaType.AUDIOBOOK
          ? `Audiobook${view.author ? ` · ${view.author}` : ''}`
          : `Movie${view.runtime ? ` · ${view.runtime} min` : ''}`

  const year = view.releaseDate?.slice(0, 4)
  // Every card opens a detail page: the local record when it exists, otherwise
  // the TMDB-backed page for a title that has not been requested yet.
  const href = entry ? `/media/${entry.id}` : `/title/${mediaType}/${item.tmdbId}`
  const title = escapeHtml(view.title ?? item.title)
  // Plex takes the badge and play action when a title is on Plex and on a
  // streaming service at the same time. A card can carry more than one owned
  // service; each gets a button so none of them is hidden.
  const streams = plex ? [] : Array.isArray(watch) ? watch.filter(Boolean) : watch ? [watch] : []
  const stream = streams[0] ?? null
  // Every media type reads the same way: an open request puts the ribbon on
  // the poster, and the action row carries the Requested badge.
  const queued =
    !plex &&
    streams.length === 0 &&
    entry &&
    (entry.activeRequests > 0 ||
      entry.myActiveRequests > 0 ||
      entry.status === MediaStatus.PENDING ||
      entry.status === MediaStatus.PROCESSING ||
      entry.status === MediaStatus.PARTIALLY_AVAILABLE)
  // Hover previews look a title up on TMDB; a book id is a Readarr id and
  // would ask for a film with the same number, so books get no preview.
  const preview =
    mediaType === MediaType.BOOK || mediaType === MediaType.AUDIOBOOK
      ? ''
      : previewAttrs({
          mediaType,
          tmdbId: view.tmdbId ?? item.tmdbId,
          title: view.title ?? item.title,
          meta: `${meta}${year ? ` · ${year}` : ''}`,
          overview: view.overview ?? item.overview ?? '',
          posterPath: view.posterPath ?? item.posterPath ?? null,
        })

  const cardTitle = view.title ?? item.title ?? ''
  const bookAuthor =
    mediaType === MediaType.BOOK || mediaType === MediaType.AUDIOBOOK
      ? String(view.author ?? '').split(',')[0].trim()
      : ''
  const watchButtons = streams
    .map(
      (service) =>
        `<a class="btn btn-sm btn-watch" href="${escapeHtml(service.url)}" target="_blank" rel="noreferrer noopener" title="Play ${escapeHtml(
          cardTitle
        )} on ${escapeHtml(service.name)}" aria-label="Play ${escapeHtml(cardTitle)} on ${escapeHtml(
          service.name
        )}">${btnIcon('play')}${streams.length > 1 ? escapeHtml(service.name) : 'Play'}</a>`
    )
    .join('')

  return `<article class="media-card">
    <a href="${href}" class="poster-link"${preview}>${poster(view)}${
      plex
        ? '<span class="plex-ribbon" title="Available on Plex">Plex</span>'
        : stream
          ? `<span class="watch-ribbon" title="Available on ${escapeHtml(
              streams.map((service) => service.name).join(', ')
            )}">▶ ${escapeHtml(streams.map((service) => service.name).join(' · '))}</span>`
          : queued
            ? '<span class="request-ribbon" title="Requested">Requested</span>'
            : ''
    }</a>
    <div class="media-body">
      <a class="media-title" href="${href}"${preview}>${title}</a>
      <p class="media-meta">${escapeHtml(meta)}${year ? ` · ${escapeHtml(year)}` : ''}</p>
      ${bookAuthor ? `<a class="book-author-link" href="/books/author?name=${escapeHtml(encodeURIComponent(bookAuthor))}">More by ${escapeHtml(bookAuthor)}</a>` : ''}
      <div class="media-actions">${requestAction(item, entry, returnTo, plex, user)}${
        plex
          ? `<a class="btn btn-sm btn-plex" href="${escapeHtml(plex.playUrl)}" target="_blank" rel="noreferrer noopener" title="Play ${title} on Plex" aria-label="Play ${title} on Plex">${btnIcon('play')}Play</a>`
          : watchButtons
      }</div>
    </div>
  </article>`
}

export function requestStatusBadge(status) {
  const key = { 1: 'pending', 2: 'approved', 3: 'declined', 4: 'failed', 5: 'completed' }[status] ?? 'pending'
  return `<span class="badge badge-${key}">${escapeHtml(REQUEST_STATUS_LABEL[status] ?? 'Unknown')}</span>`
}

export function requestCard(request, { canManage = false, bulk = false } = {}) {
  const seasons = request.seasons?.length
    ? `Season${request.seasons.length > 1 ? 's' : ''} ${request.seasons.join(', ')}`
    : request.media?.mediaType === MediaType.MOVIE
      ? 'Movie'
      : ''

  const actions = []

  if (canManage && (request.status === MediaRequestStatus.PENDING || request.status === MediaRequestStatus.FAILED)) {
    actions.push(
      `<form method="post" action="/requests/${request.id}/approve"><button class="btn btn-sm" type="submit">${request.status === MediaRequestStatus.FAILED ? 'Retry' : 'Approve'}</button></form>`
    )
  }

  if (canManage && request.status === MediaRequestStatus.PENDING) {
    actions.push(
      `<form method="post" action="/requests/${request.id}/decline"><button class="btn btn-sm btn-ghost" type="submit">Decline</button></form>`
    )
  }

  if (canManage) {
    actions.push(
      `<form method="post" action="/media/${request.mediaId}/available"><button class="btn btn-sm btn-ghost" type="submit">Mark available</button></form>`
    )
  }

  if (canManage || request.status === MediaRequestStatus.PENDING) {
    actions.push(
      `<form method="post" action="/requests/${request.id}/delete"><button class="btn btn-sm btn-danger" type="submit">Remove</button></form>`
    )
  }

  // The checkbox belongs to the bulk form outside the list: forms cannot be
  // nested, so it opts in with the form attribute instead.
  const tick = bulk
    ? `<input class="request-tick" type="checkbox" name="ids" value="${request.id}" form="bulk" aria-label="Select request ${request.id}" />`
    : ''

  return `<article class="request-card${bulk ? ' has-tick' : ''}">
    ${tick}
    <div class="request-head">
      <a class="request-title" href="/media/${request.mediaId}">${escapeHtml(request.media?.title ?? 'Unknown title')}</a>
      ${requestStatusBadge(request.status)}
    </div>
    <p class="media-meta">${escapeHtml(seasons)}${request.requester ? ` · requested by ${escapeHtml(request.requester.username)}` : ''} · ${escapeHtml(request.createdAt.slice(0, 10))}</p>
    ${request.note ? `<p class="note">${escapeHtml(request.note)}</p>` : ''}
    <div class="request-actions">${actions.join('')}</div>
  </article>`
}

export function pagination({ page, totalPages, basePath, params = {}, center = false }) {
  if (totalPages <= 1) return ''

  const link = (target, label, className = 'tab', rel = '') => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) if (value) search.set(key, String(value))
    search.set('page', String(target))
    return `<a class="${className}"${rel ? ` rel="${rel}"` : ''} href="${basePath}?${search}">${label}</a>`
  }

  return `<nav class="pager${center ? ' pager-center' : ''}">
    ${page > 1 ? link(page - 1, '← Previous', 'tab', 'prev') : '<span class="tab is-disabled">← Previous</span>'}
    <span class="muted small">Page ${page} of ${totalPages}</span>
    ${page < totalPages ? link(page + 1, 'Next →', 'tab', 'next') : '<span class="tab is-disabled">Next →</span>'}
  </nav>`
}

export function statusBadge(status) {
  const key =
    status === MediaStatus.AVAILABLE
      ? 'available'
      : status === MediaStatus.PENDING
        ? 'pending'
        : status === MediaStatus.PARTIALLY_AVAILABLE
          ? 'processing'
          : 'processing'

  return `<span class="badge badge-${key}">${escapeHtml(MEDIA_STATUS_LABEL[status] ?? 'Unknown')}</span>`
}

export function permissionList(permissions, role) {
  if (role === Role.ADMIN) return '<span class="badge badge-approved">all permissions</span>'

  const labels = Object.entries(Permission)
    .filter(([, flag]) => (permissions & flag) === flag)
    .map(([name]) => PERMISSION_LABELS[Permission[name]] ?? name)

  return labels.length
    ? labels.map((label) => `<span class="badge badge-pending">${escapeHtml(label)}</span>`).join(' ')
    : '<span class="muted small">none</span>'
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

