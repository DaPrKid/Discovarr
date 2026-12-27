import { dirname } from 'node:path'

import { saveServiceSelection } from './core.js'
import { backupState } from './backup.js'
import { cacheRows } from './caches.js'
import {
  APP_VERSION,
  MIN_PASSWORD_LENGTH,
  PERMISSION_LABELS,
  Permission,
  Role,
  TokenScope,
} from './constants.js'
import { cacheStats } from './cache.js'
import * as store from './db.js'
import { diagnosticsSnapshot } from './diagnostics.js'
import { listJobs } from './jobs.js'
import { listBookRecipients } from './kindle.js'
import { plexSettings } from './plex.js'
import { loadServiceOptions, serviceProfiles, serviceSummary } from './services.js'
import { syncState } from './sync.js'
import { cachedProviderChoices } from './tmdb.js'
import { alert, btnIcon, escapeHtml, formatBytes, formatDuration, themeSelect } from './views.js'


// The settings, users, tokens and tasks pages. They were the densest part of
// pages.js and share almost nothing with the browse pages, so they live here
// now; pages.js keeps the routes and imports these bodies.

export const SETTINGS_TABS = Object.freeze([
  ['general', 'General'],
  ['integrations', 'Integrations'],
  ['books', 'Books'],
  ['users', 'Users'],
  ['notifications', 'Notifications'],
  ['tasks', 'Tasks'],
  ['logs', 'Logs'],
  ['about', 'About'],
])

const LANGUAGE_OPTIONS = Object.freeze([
  ['en', 'English'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['hi', 'Hindi'],
  ['pt', 'Portuguese'],
  ['zh', 'Chinese'],
  ['sv', 'Swedish'],
  ['da', 'Danish'],
  ['no', 'Norwegian'],
])

/** The one Save button at the top of a settings form. */
function saveBar() {
  return '<div class="settings-save-bar"><button class="btn" type="submit">Save</button></div>'
}

/** A switch in place of a checkbox, for the on/off toggles in Settings. */
function switchField({ name, checked, label, value = null, badgeHtml = '' }) {
  return `<label class="switch"><input type="checkbox" name="${escapeHtml(name)}"${
    value !== null ? ` value="${escapeHtml(value)}"` : ''
  } ${checked ? 'checked' : ''} /><span class="switch-track" aria-hidden="true"></span><span>${escapeHtml(
    label
  )}${badgeHtml}</span></label>`
}

/** The SMTP fields shared by the Notifications tab and the Books tab. */
function smtpFields(settings) {
  return `<div class="row-grid">
          <label>Server <input type="text" name="smtpHost" value="${escapeHtml(settings['smtp.host'])}" placeholder="smtp.example.com" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
          <label>Port <input type="number" name="smtpPort" inputmode="numeric" min="1" max="65535" value="${escapeHtml(settings['smtp.port'])}" /></label>
          <label>Security
            <select name="smtpSecurity">
              <option value="starttls" ${settings['smtp.security'] === 'starttls' ? 'selected' : ''}>STARTTLS (587)</option>
              <option value="ssl" ${settings['smtp.security'] === 'ssl' ? 'selected' : ''}>Implicit TLS (465)</option>
              <option value="none" ${settings['smtp.security'] === 'none' ? 'selected' : ''}>None (relay on this host)</option>
            </select>
          </label>
          <label>Username <input type="text" name="smtpUser" value="${escapeHtml(settings['smtp.user'])}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
          <label>Password <input type="password" name="smtpPassword" value="${escapeHtml(settings['smtp.password'])}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
          <label>From address <input type="email" name="smtpFrom" value="${escapeHtml(settings['smtp.from'])}" placeholder="discovarr@example.com" inputmode="email" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
          <label>From name <input type="text" name="smtpFromName" value="${escapeHtml(settings['smtp.fromName'])}" /></label>
          <label><input type="checkbox" name="smtpVerifyTls" ${settings['smtp.verifyTls'] === 'false' ? '' : 'checked'} /> Verify the server certificate</label>
          <p class="muted small">Leave this on. Turn it off only for a relay on your own network with a self-signed certificate.</p>
        </div>`
}

function languageToggles(name, stored) {
  const chosen = String(stored ?? '')
    .split(',')
    .map((code) => code.trim())
    .filter(Boolean)

  return `<div class="toggle-list">${LANGUAGE_OPTIONS.map(
    ([code, label]) =>
      `<label class="toggle"><input type="checkbox" name="${escapeHtml(name)}" value="${code}"${
        chosen.includes(code) ? ' checked' : ''
      } /><span>${escapeHtml(label)}</span></label>`
  ).join('')}</div>`
}

function jobNextLabel(job) {
  if (job.available === false || !job.enabled) return 'Disabled'
  if (!job.minutes || !job.nextRun) return 'Not scheduled'
  const diff = Date.parse(job.nextRun) - Date.now()
  if (diff <= 0) return 'due now'
  const minutes = Math.ceil(diff / 60_000)
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? '' : 's'}`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `in ${hours} hour${hours === 1 ? '' : 's'}`
  const days = Math.round(hours / 24)
  return `in ${days} day${days === 1 ? '' : 's'}`
}

const WATCH_REGIONS = [
  ['US', 'United States'],
  ['CA', 'Canada'],
  ['GB', 'United Kingdom'],
  ['IE', 'Ireland'],
  ['AU', 'Australia'],
  ['NZ', 'New Zealand'],
  ['DE', 'Germany'],
  ['FR', 'France'],
  ['NL', 'Netherlands'],
  ['SE', 'Sweden'],
  ['DK', 'Denmark'],
  ['NO', 'Norway'],
  ['ES', 'Spain'],
  ['IT', 'Italy'],
  ['BR', 'Brazil'],
  ['IN', 'India'],
  ['JP', 'Japan'],
]

/**
 * The push card, shared by the settings notifications tab and the account page.
 * Push cannot be turned on from a plain form - the browser only prompts from a
 * click inside a script - so the card carries buttons and a status line and the
 * page script does the rest.
 */
export function pushCard(user, devices = []) {
  const labels = devices.length
    ? `<span class="push-devices">${devices.map((device) => escapeHtml(device.label || 'This device')).join(' \u00b7 ')}</span>`
    : '<span class="push-devices">No device is set up yet.</span>'

  return `<section class="panel push-card" data-push-card>
      <h2 style="margin: 0">Push notifications</h2>
      <p class="muted small">Get a notification on this device when a request is approved, declined or arrives, or when a followed author or actor has new content, even with the app closed. It follows the events you ticked above.</p>
      <p class="muted small">Devices on your account: ${labels}</p>
      <div class="row">
        <button class="btn btn-sm" type="button" data-push-enable>Turn on for this device</button>
        <button class="btn btn-sm btn-ghost" type="button" data-push-disable hidden>Turn off for this device</button>
        <button class="btn btn-sm btn-ghost" type="button" data-push-test hidden>Send a test</button>
      </div>
      <p class="muted small" data-push-status>Push needs an HTTPS address; on an iPhone, add the app to the home screen first.</p>
    </section>`
}

function settingsTabs(tab) {
  // Seven sections as a row of links is a wall of words on a phone. The phone
  // and tablet shell gets a picker instead: a real GET form, so it still works
  // with JavaScript off, with the button only there when nothing else can submit.
  return `<nav class="tabs settings-tabs">
    ${SETTINGS_TABS.map(
      ([key, label]) => `<a class="tab ${tab === key ? 'is-active' : ''}" href="/settings?tab=${key}">${label}</a>`
    ).join('')}
  </nav>
  <form class="settings-picker" method="get" action="/settings">
    <label for="settings-section">Section</label>
    <select id="settings-section" name="tab" data-settings-picker>
      ${SETTINGS_TABS.map(
        ([key, label]) => `<option value="${escapeHtml(key)}"${tab === key ? ' selected' : ''}>${escapeHtml(label)}</option>`
      ).join('')}
    </select>
    <noscript><button class="btn btn-sm" type="submit">Show</button></noscript>
  </form>`
}

const TOKEN_KINDS = Object.freeze({
  [TokenScope.API]: 'API',
  [TokenScope.CALENDAR]: 'Calendar',
  [TokenScope.TV]: 'TV',
})

export function tokensPanel({ tokens, newToken, newTokenScope = null }) {
  return `<section class="panel">
      <h2 style="margin: 0">Your API tokens</h2>
      <p class="muted small">For scripts and home automation: send <code>Authorization: Bearer &lt;token&gt;</code> to <code>/api/v1/…</code>. A token acts as your account, so treat it like a password.</p>
      ${
        newToken && newTokenScope !== TokenScope.CALENDAR
          ? `<p class="alert alert-ok">New token, shown once: <code>${escapeHtml(newToken)}</code></p>`
          : ''
      }
      ${
        newToken && newTokenScope === TokenScope.CALENDAR
          ? `<p class="alert alert-ok">New calendar link, shown once: <code>${escapeHtml(
              `/calendar.ics?token=${newToken}`
            )}</code></p>
             <p class="muted small">This token can only read the feed, so a link that leaks into a log or a shared phone does not hand out your account.</p>`
          : ''
      }
      ${
        tokens.length
          ? `<table class="table">
              <thead><tr><th>Name</th><th>Kind</th><th>Token</th><th>Created</th><th>Last used</th><th></th></tr></thead>
              <tbody>${tokens
                .map(
                  (token) => `<tr>
                    <td data-label="Name">${escapeHtml(token.name)}</td>
                    <td data-label="Kind">${escapeHtml(TOKEN_KINDS[token.scope] ?? token.scope)}</td>
                    <td data-label="Token"><code>${escapeHtml(token.prefix)}…</code></td>
                    <td data-label="Created">${escapeHtml(token.createdAt.slice(0, 10))}</td>
                    <td data-label="Last used">${token.lastUsedAt ? escapeHtml(token.lastUsedAt.slice(0, 16).replace('T', ' ')) : 'never'}</td>
                    <td><form method="post" action="/settings/tokens/${token.id}/delete"><button class="btn btn-sm btn-danger" type="submit">Revoke</button></form></td>
                  </tr>`
                )
                .join('')}</tbody>
            </table>`
          : '<p class="muted small">No tokens yet.</p>'
      }
      <form method="post" action="/settings/tokens" class="row">
        <label>Name <input type="text" name="name" maxlength="60" placeholder="Home Assistant" /></label>
        <button class="btn btn-sm" type="submit">Create token</button>
      </form>
      <form method="post" action="/settings/tokens" class="row">
        <input type="hidden" name="scope" value="${TokenScope.CALENDAR}" />
        <div>
          <button class="btn btn-sm btn-ghost" type="submit">Create calendar link</button>
          <p class="muted small">A read-only feed for a phone or calendar app. It works only on <code>/calendar.ics</code>, so treat the link as a subscription, never as a password.</p>
        </div>
      </form>
      <form method="post" action="/settings/tokens" class="row">
        <input type="hidden" name="scope" value="${TokenScope.TV}" />
        <div>
          <button class="btn btn-sm btn-ghost" type="submit">Create TV token</button>
          <p class="muted small">For the Android TV app and anything else that keeps its credential in plain storage. It browses, searches and files requests, but cannot change the account it belongs to, so a token lifted off a TV box is not a way into the account.</p>
        </div>
      </form>
    </section>`
}

function regionOptions(current, { allowAll = false } = {}) {
  const value = allowAll ? String(current ?? '').toUpperCase() : String(current || 'US').toUpperCase()
  const known = (allowAll && value === '') || WATCH_REGIONS.some(([code]) => code === value)
  return `${allowAll ? `<option value="" ${value === '' ? 'selected' : ''}>All Regions</option>` : ''}${
    known ? '' : `<option value="${escapeHtml(value)}" selected>${escapeHtml(value)}</option>`
  }${WATCH_REGIONS.map(
    ([code, name]) => `<option value="${code}" ${code === value ? 'selected' : ''}>${escapeHtml(name)}</option>`
  ).join('')}`
}

// The real Radarr and Sonarr marks, inlined so they render offline and stay
// crisp at 20px. Radarr's dark strokes take the panel colour, its arrow keeps
// the brand yellow.
const SERVICE_ICONS = Object.freeze({
  radarr:
    '<svg viewBox="0 0 512 512" width="20" height="20" aria-hidden="true"><g transform="translate(70 21)"><path fill="currentColor" d="m10.3 59.8 3.9 372.4c-31.4 3.9-54.9-11.8-54.9-43.1l-3.9-309.7c0-98 90.2-121.5 145.1-82.3l278.3 160.7c39.2 27.4 47 78.4 27.4 113.7-3.9-27.4-15.7-43.1-39.2-58.8L53.4 36.2C29.9 20.6 10.3 24.5 10.3 59.8"/><path fill="currentColor" d="M-13.2 451.8c23.5 7.8 47 3.9 66.6-7.8l321.5-188.2c19.6 27.4 15.7 54.9-7.8 70.6L96.5 483.2c-39.2 19.6-90.1 0-109.7-31.4"/><path fill="#ffc230" d="M80.9 342 273 232.3 84.8 126.4z"/></g></svg>',
  readarr:
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19"/><path d="M8 7h7M8 10h5"/></svg>',
  googlebooks:
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6.5C10.3 4.9 8.1 4 5.5 4H3v13h3.4c2.2 0 4.2.8 5.6 2.3 1.4-1.5 3.4-2.3 5.6-2.3H21V4h-2.5C15.9 4 13.7 4.9 12 6.5Z"/><path d="M12 6.5V21"/></svg>',
  plex:
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M4 3h16v18H4z" opacity=".18"/><path fill="currentColor" d="M8 6h3l5 6-5 6H8l5-6z"/></svg>',
  sonarr:
    '<svg viewBox="0 0 512 512" width="20" height="20" aria-hidden="true"><path fill="#eee" d="M511.8 256c0 70.4-24.9 130.8-74.6 181.1-1.7 2-3.5 3.8-5.5 5.4-8.2 8-16.8 15.3-26 21.8Q341.05 512 256.3 512c-56.6 0-106.3-15.9-149.2-47.7-11.3-8-22-17.1-31.9-27.3C36.5 398.7 12.8 354 4 303.2c-1.7-9.9-2.9-20-3.4-30.2-.2-5.7-.4-11.3-.4-17 0-6 .1-11.7.4-17.1 0-.6.2-1.1.5-1.7 3.7-62.8 28.4-117 74.1-162.8C125.5 24.8 185.8 0 256.2 0c70.7 0 131 24.8 180.9 74.5q74.7 75.9 74.7 181.5"/><path fill="#3a3f51" d="m459.7 100.3-52.9 52.9c-30.9 30.9-33.6 57.8-33.6 105.3 0 42.3 6.7 81.1 38.2 112.6 23 23 44.9 44.7 44.9 44.7-5.9 7.2-12.3 14.3-19.1 21.2-1.7 2-3.5 3.8-5.5 5.4-6 5.9-12.2 11.4-18.6 16.4l-41.4-41.4C334.9 380.6 305.6 377 257 377c-46.7 0-78.4 4.3-112.6 38.5-20.4 20.4-43.8 43.9-43.8 43.9-8.9-6.8-17.3-14.2-25.3-22.4-6.6-6.6-12.8-13.4-18.5-20.3 0 0 23.1-23.2 45.2-45.3 32.7-32.7 38-70.6 38-113 0-41.3-6.8-79.8-36.8-109.9C82.2 127.7 53.3 99 53.3 99c6.7-8.5 14-16.7 21.8-24.5 6.9-6.8 14-13.1 21.2-19l48 48c30.7 30.7 70 38.6 112.4 38.6 43.6 0 82.8-8.4 114.7-40.4C391 82.1 417 56.3 417 56.3c6.8 5.6 13.5 11.6 20.1 18.2 8.3 8.3 15.8 16.9 22.6 25.8"/><path fill="#0cf" d="M186 269.1c-.5-2.8-.8-5.5-.9-8.4-.1-1.6-.1-3.1-.1-4.7 0-1.7 0-3.2.1-4.7 0-.2 0-.3.1-.5 1-17.4 7.9-32.4 20.5-45.1 13.9-13.8 30.6-20.7 50.2-20.7s36.3 6.9 50.2 20.7c13.8 14 20.7 30.8 20.7 50.3s-6.9 36.2-20.7 50.2c-.5.5-1 1.1-1.5 1.5q-3.45 3.3-7.2 6-18 13.2-41.4 13.2c-23.4 0-29.4-4.4-41.3-13.2-3.1-2.2-6.1-4.7-8.9-7.6-10.8-10.6-17.3-22.9-19.8-37"/></svg>',
})

function serviceIcon(kind) {
  return SERVICE_ICONS[kind] ?? SERVICE_ICONS.radarr
}

/** One saved profile as a bubble: toggle, icon, name and edit/delete buttons. */
function profileBubble(kind, profile, index, total) {
  const name = escapeHtml(profile.name)
  const icon = serviceIcon(kind)
  const enabled = profile.enabled !== false

  return `<div class="profile-bubble${profile.isDefault ? ' is-default' : ''} profile-bubble-${kind}">
    <label class="switch switch-compact" title="Turn ${name} on or off">
      <input type="checkbox" name="profileOn" value="${kind}:${name}" ${enabled ? 'checked' : ''} aria-label="${name} enabled" />
      <span class="switch-track" aria-hidden="true"></span>
    </label>
    <span class="bubble-icon bubble-icon-${kind}" aria-hidden="true">${icon}</span>
    <span class="bubble-text">
      <span class="bubble-name"><strong>${name}</strong>${
        profile.isDefault ? ' <span class="badge badge-approved">default</span>' : ''
      }${enabled ? '' : ' <span class="badge badge-pending">off</span>'}</span>
      <span class="muted small">${escapeHtml(profile.profileName)} · <code>${escapeHtml(
        profile.rootFolder || '—'
      )}</code></span>
    </span>
    <span class="bubble-actions">
      <button class="icon-btn" type="button" data-dialog-open="profile-${kind}-${index}" title="Edit ${name}" aria-label="Edit ${name}">
        <svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 20h4l10-10-4-4L4 16v4Zm12.7-12.7 2-2a1 1 0 0 0 0-1.4l-1.6-1.6a1 1 0 0 0-1.4 0l-2 2 4 4Z"/></svg>
      </button>
      <button class="icon-btn icon-btn-danger" type="submit" formaction="/settings/profiles/${kind}/delete" name="name" value="${name}" title="Delete ${name}" aria-label="Delete ${name}" ${
        total <= 1 ? 'disabled' : ''
      }>
        <svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-3 6h12l-1 12H7L6 9Zm4 2v8h2v-8h-2Zm4 0v8h2v-8h-2Z"/></svg>
      </button>
    </span>
  </div>`
}

/** The add dialog (profile = null) or the edit dialog for one saved profile. */
function profileDialog(kind, label, options, profile = null, index = null) {
  const list = options?.[kind] ?? null
  const editing = Boolean(profile)
  const id = editing ? `profile-${kind}-${index}` : `profile-${kind}`
  const selectedId = profile?.profileId ?? null

  const qualityField = list?.qualityProfiles?.length
    ? `<label>Quality profile
        <select name="profileSelect" required>
          ${list.qualityProfiles
            .map(
              (entry) =>
                `<option value="${entry.id}|${escapeHtml(entry.name)}"${
                  String(entry.id) === String(selectedId) ? ' selected' : ''
                }>${escapeHtml(entry.name)}</option>`
            )
            .join('')}
        </select>
      </label>`
    : `<label>Quality profile
        <input type="text" name="profileSelect" required value="${escapeHtml(
          profile ? `${profile.profileId}|${profile.profileName}` : ''
        )}" placeholder="4|HD-1080p" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
        <span class="muted small">Format: id|name — load folders and profiles first for a list.</span>
      </label>`

  const rootField = list?.rootFolders?.length
    ? `<label>Root folder
        <select name="rootFolder" required>
          ${list.rootFolders
            .map(
              (folder) =>
                `<option value="${escapeHtml(folder.path)}"${
                  folder.path === profile?.rootFolder ? ' selected' : ''
                }>${escapeHtml(folder.path)}</option>`
            )
            .join('')}
          ${
            profile?.rootFolder && !list.rootFolders.some((folder) => folder.path === profile.rootFolder)
              ? `<option value="${escapeHtml(profile.rootFolder)}" selected>${escapeHtml(profile.rootFolder)}</option>`
              : ''
          }
        </select>
      </label>`
    : `<label>Root folder
        <input type="text" name="rootFolder" required value="${escapeHtml(profile?.rootFolder ?? '')}" placeholder="/media/movies" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </label>`

  return `<dialog class="dialog" id="${id}">
    <form method="post" action="/settings/profiles/${kind}/${editing ? 'edit' : 'add'}" class="stack">
      <h2 style="margin: 0">${editing ? `Edit ${escapeHtml(profile.name)}` : `Add a ${label} profile`}</h2>
      <p class="muted small">${
        editing
          ? 'Change the name, quality profile or root folder. Requests already sent keep the profile they were filed with.'
          : `The name is what requesters see. The quality profile and root folder are what ${label} uses for that choice.`
      }</p>
      ${
        editing
          ? `<input type="hidden" name="originalName" value="${escapeHtml(profile.name)}" />`
          : ''
      }
      <label>Profile name <input type="text" name="name" required maxlength="60" value="${escapeHtml(
        profile?.name ?? ''
      )}" placeholder="4K Movies" /></label>
      ${qualityField}
      ${rootField}
      ${
        profile?.isDefault
          ? '<p class="muted small">This is the default profile. Pick another one to make it the default instead.</p>'
          : `<label class="checkbox"><input type="checkbox" name="makeDefault" /> <span>Make this the default profile</span></label>`
      }
      <div class="request-actions">
        <button class="btn" type="submit">${editing ? 'Save profile' : 'Add profile'}</button>
        <button class="btn btn-ghost" type="button" data-dialog-close>Cancel</button>
      </div>
    </form>
  </dialog>`
}

function profileStrip(kind, label, options) {
  const profiles = serviceProfiles(kind)

  return `<div class="profiles">
    <div class="panel-head">
      <h3>${label} profiles</h3>
      <button class="btn btn-sm btn-ghost" type="button" data-dialog-open="profile-${kind}">+ Add profile</button>
    </div>
    <p class="muted small">Each bubble is a quality profile and root folder. Switch it off to take it out of the request form; requesters choose from the profiles that are on.</p>
    <div class="profile-bubbles">
      ${
        profiles.length
          ? profiles.map((profile, index) => profileBubble(kind, profile, index, profiles.length)).join('')
          : '<p class="empty small">No profiles yet — add one so requests know which quality and folder to use.</p>'
      }
    </div>
  </div>`
}

/** The add and edit dialogs for a service's profiles, kept outside the main form. */
function profileDialogs(kind, label, options) {
  const profiles = serviceProfiles(kind)
  return `${profiles.map((profile, index) => profileDialog(kind, label, options, profile, index)).join('')}${profileDialog(
    kind,
    label,
    options
  )}`
}

/** One service: its connection fields and its profile bubbles. */
function servicePanel(kind, label, settings, options) {
  const service = serviceSummary(kind)

  return `<section class="panel service-panel">
    <div class="service-head">
      <span class="service-icon service-icon-${kind}">${serviceIcon(kind)}</span>
      <h2>${escapeHtml(label)}</h2>
      <span class="badge badge-${service.enabled ? 'approved' : 'pending'}">${service.enabled ? 'enabled' : 'disabled'}</span>
    </div>
    <div class="stack">
      <input type="hidden" name="${kind}EnabledSubmitted" value="1" />
      ${switchField({ name: `${kind}Enabled`, checked: service.enabled, label: `Enable ${label} integration` })}
      <label>Base URL
        <input type="url" name="${kind}Url" value="${escapeHtml(
          settings[`services.${kind}.url`]
        )}" placeholder="http://192.168.1.20:8989" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </label>
      <label>API key
        <input type="password" name="${kind}ApiKey" value="${escapeHtml(
          settings[`services.${kind}.apiKey`]
        )}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </label>
      <div class="request-actions">
        <button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/options/${kind}">Load folders and profiles</button>
        <button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/test/${kind}">Test connection</button>
      </div>
    </div>
    ${profileStrip(kind, label, options)}
  </section>`
}

/** The app the single Books panel shows: the one that is switched on. */
function activeBookApp(settings) {
  const readarr = serviceSummary('readarr')
  const shelfarr = serviceSummary('shelfarr')
  // Shelfarr wins when both are on; otherwise the last saved choice shows.
  if (shelfarr.enabled) return 'shelfarr'
  if (readarr.enabled) return 'readarr'
  return settings['books.app'] === 'shelfarr' ? 'shelfarr' : 'readarr'
}

/** The app a Books form post picked; Readarr when the form says nothing. */
export function bookAppFromBody(body) {
  return body.bookApp === 'shelfarr' ? 'shelfarr' : 'readarr'
}

/**
 * One Books section for both apps: Readarr or Shelfarr, whichever the
 * household uses. Only the chosen app is switched on, so a book request always
 * goes to one place.
 */
function booksPanel(settings, options) {
  const kind = activeBookApp(settings)
  const service = serviceSummary(kind)
  const shelfarr = kind === 'shelfarr'
  const chosen = String(settings[`services.${kind}.libraries`] ?? '')
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter(Boolean)

  let libraryBlock
  if (shelfarr) {
    const types = [
      ['book', 'Ebooks'],
      ['audiobook', 'Audiobooks'],
    ]
    libraryBlock = `<div class="rail-field">
        <span>Libraries to sync</span>
        <div class="toggle-list">${types
          .map(
            ([value, label]) =>
              `<label class="switch"><input type="checkbox" name="bookLibrary" value="${value}" ${
                !chosen.length || chosen.includes(value) ? 'checked' : ''
              } /><span class="switch-track" aria-hidden="true"></span><span>${label}</span></label>`
          )
          .join('')}</div>
        <p class="muted small">Untick a library type to leave it out of the Books sync.</p>
        <input type="hidden" name="bookLibrariesSubmitted" value="1" />
      </div>`
  } else {
    const folders = options?.readarr?.rootFolders ?? []
    libraryBlock = folders.length
      ? `<div class="rail-field">
          <span>Libraries to sync</span>
          <div class="toggle-list">${folders
            .map(
              (folder) =>
                `<label class="switch"><input type="checkbox" name="bookLibrary" value="${escapeHtml(folder.path)}" ${
                  !chosen.length || chosen.includes(folder.path) ? 'checked' : ''
                } /><span class="switch-track" aria-hidden="true"></span><span>${escapeHtml(folder.path)}</span></label>`
            )
            .join('')}</div>
          <p class="muted small">Untick a root folder to leave it out of the Books sync.</p>
          <input type="hidden" name="bookLibrariesSubmitted" value="1" />
        </div>`
      : service.configured
        ? '<p class="muted small">Save the connection and test it to list the Readarr libraries.</p>'
        : '<p class="muted small">Enter the Readarr URL and API key, then test the connection to list the libraries.</p>'
  }

  return `<section class="panel service-panel">
    <div class="service-head">
      <span class="service-icon service-icon-readarr">${serviceIcon('readarr')}</span>
      <h2>Books</h2>
      <span class="badge badge-${service.enabled ? 'approved' : 'pending'}">${service.enabled ? 'enabled' : 'disabled'}</span>
    </div>
    <p class="muted small">Choose the book application you use. Readarr keeps your library and searches for a missing book.
      Shelfarr searches, downloads the file and imports it itself. For Shelfarr, make an API token under
      Settings → General → Your API tokens with the <code>search:read,requests:write</code> scope.
      Google Books fills the shelf without either app.</p>
    <div class="stack">
      <label>Book application
        <select name="bookApp">
          <option value="readarr" ${shelfarr ? '' : 'selected'}>Readarr</option>
          <option value="shelfarr" ${shelfarr ? 'selected' : ''}>Shelfarr</option>
        </select>
      </label>
      <input type="hidden" name="bookEnabledSubmitted" value="1" />
      ${switchField({ name: 'bookEnabled', checked: service.enabled, label: 'Enable the book integration' })}
      <label>Base URL
        <input type="url" name="bookUrl" value="${escapeHtml(
          settings[`services.${kind}.url`]
        )}" placeholder="${shelfarr ? 'http://192.168.1.20:8787' : 'http://192.168.1.20:8788'}" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </label>
      <label>${shelfarr ? 'API token' : 'API key'}
        <input type="password" name="bookApiKey" value="${escapeHtml(
          settings[`services.${kind}.apiKey`]
        )}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${shelfarr ? 'shf_…' : ''}" />
      </label>
      ${libraryBlock}
      <div class="request-actions">
        ${
          shelfarr
            ? ''
            : '<button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/options/book">Load folders and profiles</button>'
        }
        <button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/test/book">Test connection</button>
      </div>
    </div>
    ${shelfarr ? '' : profileStrip('readarr', 'Readarr', options)}
  </section>`
}

function plexPanel(settings, plexLibraries = []) {
  const plex = plexSettings()
  const chosen = String(settings['plex.libraries'] ?? '')
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter(Boolean)
  const libraries = Array.isArray(plexLibraries) ? plexLibraries : []
  const hasConnection = Boolean(
    String(settings['plex.url'] ?? '').trim() && String(settings['plex.token'] ?? '').trim()
  )

  const libraryBlock = libraries.length
    ? `<div class="rail-field">
        <span>Libraries to sync</span>
        <div class="toggle-list">${libraries
          .map(
            (library) =>
              `<label class="switch"><input type="checkbox" name="plexLibrary" value="${escapeHtml(library.key)}" ${
                !chosen.length || chosen.includes(library.key) ? 'checked' : ''
              } /><span class="switch-track" aria-hidden="true"></span><span>${escapeHtml(library.title)} <span class="muted small">${
                library.type === 'show' ? 'Shows' : 'Movies'
              }</span></span></label>`
          )
          .join('')}</div>
        <p class="muted small">Untick a library to leave it out of Plex scans and badges.</p>
        <input type="hidden" name="plexLibrariesSubmitted" value="1" />
      </div>`
    : hasConnection
      ? '<p class="muted small">Plex did not list its libraries. Check the URL and token, then test the connection.</p>'
      : '<p class="muted small">Enter the Plex URL and token, then save to list the libraries.</p>'

  return `<section class="panel service-panel">
    <div class="service-head">
      <span class="service-icon service-icon-plex">${serviceIcon('plex')}</span>
      <h2>Plex</h2>
      <span class="badge badge-${plex.enabled ? 'approved' : 'pending'}">${
        plex.enabled ? 'enabled' : 'disabled'
      }</span>
    </div>
    <div class="stack">
      <input type="hidden" name="plexEnabledSubmitted" value="1" />
      ${switchField({ name: 'plexEnabled', checked: plex.enabled, label: 'Enable Plex integration' })}
      <label>Plex URL
        <input type="url" name="plexUrl" value="${escapeHtml(settings['plex.url'])}" placeholder="http://192.168.1.20:32400" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </label>
      <label>Plex token
        <input type="password" name="plexToken" value="${escapeHtml(settings['plex.token'])}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </label>
      <input type="hidden" name="plexLoginSubmitted" value="1" />
      ${switchField({ name: 'plexLogin', checked: settings['plex.login'] === 'true', label: 'Allow signing in with Plex' })}
      <input type="hidden" name="plexImportSubmitted" value="1" />
      ${switchField({
        name: 'plexImportWatchlist',
        checked: settings['plex.importWatchlist'] === 'true',
        label: "Copy a profile's Plex watchlist into its Discovarr watchlist when it signs in",
      })}
      ${libraryBlock}
      <p class="muted small">A Plex account that has never used this instance gets its own Discovarr account the first time it
        signs in, and picks its Plex profile when the account has more than one. A profile with a Plex Home PIN has to
        enter that PIN before it signs in.</p>
      <p class="muted small">Used to check that a title really is in Plex and to link cards straight to playback. The token is the
        <code>X-Plex-Token</code> value in any Plex item's <code>Get Info → View XML</code> link.</p>
      <div class="request-actions">
        <button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/test/plex">Test connection</button>
      </div>
    </div>
  </section>`
}

function userRow(member, actor) {
  const isSelf = member.id === actor.id
  return `<form method="post" action="/settings/users/${member.id}" class="user-row">
    <div class="user-id">
      <strong>${escapeHtml(member.username)}</strong>
      <span class="muted small">${escapeHtml(member.email)}</span>
    </div>
    <label>Role
      <select name="role" ${isSelf ? 'disabled' : ''}>
        <option value="user" ${member.role === Role.USER ? 'selected' : ''}>User</option>
        <option value="admin" ${member.role === Role.ADMIN ? 'selected' : ''}>Admin</option>
      </select>
    </label>
    <div class="permissions">
      ${Object.entries(Permission)
        .map(
          ([name, flag]) => `<label class="checkbox">
            <input type="checkbox" name="permission" value="${flag}" ${(member.permissions & flag) === flag || member.role === Role.ADMIN ? 'checked' : ''} ${member.role === Role.ADMIN || isSelf ? 'disabled' : ''} />
            <span>${escapeHtml(PERMISSION_LABELS[flag] ?? name)}</span>
          </label>`
        )
        .join('')}
    </div>
    <div class="quota">
      <label>Movie quota <input type="number" name="quotaMovie" inputmode="numeric" min="0" value="${member.quotaMovie}" /></label>
      <label>Series quota <input type="number" name="quotaTv" inputmode="numeric" min="0" value="${member.quotaTv}" /></label>
    </div>
    <div class="user-actions">
      <button class="btn btn-sm" type="submit" ${isSelf ? 'disabled' : ''}>Save</button>
      ${
        isSelf
          ? ''
          : `<button class="btn btn-sm btn-danger" type="submit" formaction="/settings/users/${member.id}/delete"
              data-confirm="Delete this user? Their requests, sessions and watchlist go with the account.">Delete</button>`
      }
    </div>
  </form>`
}

export function settingsBody({
  user,
  settings,
  users,
  audit,
  options,
  tab,
  tokens = [],
  newToken = null,
  notice,
  error,
  newTokenScope,
  plexLibraries = [],
}) {
  const sync = syncState()
  const current = SETTINGS_TABS.some(([key]) => key === tab) ? tab : 'general'

  // The services this household already pays for. A ticked one becomes a play
  // button on every title it carries, which is the same idea as the Plex
  // button: the title opens where it can actually be watched.
  const chosenServices = String(settings['tmdb.services'] ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
  const services = cachedProviderChoices(40)
  const displayLanguage = String(settings['discover.displayLanguage'] ?? 'en')

  const general = `<form method="post" action="/settings" class="stack">
      <input type="hidden" name="settingsSection" value="general" />
      <input type="hidden" name="settingsTab" value="general" />
      ${saveBar()}
      <fieldset class="panel">
        <legend>Application</legend>
        <label>Application name <input type="text" name="appName" value="${escapeHtml(settings['app.name'])}" maxlength="60" /></label>
        <p class="muted small">Auto-approval is a per-account permission: tick
          <strong>Auto-approve own requests</strong> for someone in the Users tab and their
          requests go straight to Radarr or Sonarr instead of waiting for review.</p>
      </fieldset>
      <fieldset class="panel">
        <legend>API keys</legend>
        <label>TMDB API key
          <input type="password" name="tmdbApiKey" value="${escapeHtml(settings['tmdb.apiKey'])}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="v3 key or v4 read token" />
        </label>
        <label>Google Books API key
          <input type="password" name="googleBooksApiKey" value="${escapeHtml(settings['books.googleApiKey'])}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="AIza…" />
        </label>
        <p class="muted small">A Google Books API key fills the Books tab, search and the calendar with books.
          Audiobooks come from the Apple Books catalogue, because the Google Books API has no audiobook editions.
          Neither book app is needed for any of it.</p>
        <div class="request-actions">
          <button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/test/googlebooks">Test Google Books</button>
        </div>
      </fieldset>
      <fieldset class="panel">
        <legend>Streaming services</legend>
        <label>Streaming region
          <select name="tmdbRegion">${regionOptions(settings['tmdb.region'])}</select>
        </label>
        <p class="muted small">Show streaming sites by regional availability.</p>
        <div class="rail-field">
          <span>Streaming services you have</span>
          ${
            services.length
              ? `<div class="toggle-list toggle-scroll">${services
                  .map(
                    (service) => `<label class="toggle"><input type="checkbox" name="tmdbService" value="${escapeHtml(
                      String(service.id)
                    )}"${
                      chosenServices.includes(String(service.id)) ? ' checked' : ''
                    } /><span>${escapeHtml(service.name)}</span></label>`
                  )
                  .join('')}</div>`
              : '<p class="muted small">Add a TMDB key in API keys above and save to list the streaming services in your region.</p>'
          }
          <p class="muted small">A ticked service gets a ▶ Play button on the titles it carries, and the button opens
            that title on the service. Untick everything to turn the buttons off.</p>
          <input type="hidden" name="tmdbServicesSubmitted" value="1" />
        </div>
      </fieldset>
      <fieldset class="panel">
        <legend>Discovery and blocklist</legend>
        <label>Display language
          <select name="displayLanguage">${LANGUAGE_OPTIONS.map(
            ([code, label]) => `<option value="${code}" ${code === displayLanguage ? 'selected' : ''}>${escapeHtml(label)}</option>`
          ).join('')}</select>
        </label>
        <label>Discover region
          <select name="discoverRegion">${regionOptions(settings['discover.region'], { allowAll: true })}</select>
        </label>
        <p class="muted small">Filter content by regional availability.</p>
        <div class="rail-field">
          <span>Discover language</span>
          ${languageToggles('discoverLanguage', settings['discover.languages'])}
          <p class="muted small">Filter content by original language. Leave every language unticked for All Languages.</p>
        </div>
        <label>Blocklist region
          <select name="blocklistRegion">${regionOptions(settings['blocklist.region'], { allowAll: true })}</select>
        </label>
        <p class="muted small">Region used for blocklist content scanning (independent of discover settings).</p>
        <div class="rail-field">
          <span>Blocklist language</span>
          ${languageToggles('blocklistLanguage', settings['blocklist.languages'])}
          <p class="muted small">Language used for blocklist content scanning (independent of discover settings). Leave every language unticked for All Languages.</p>
        </div>
        <label>Blocklist content with tags
          <input type="text" name="blocklistTags" value="${escapeHtml(settings['blocklist.tags'])}" placeholder="Search keywords…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
        </label>
        <p class="muted small">Automatically add content with tags to the blocklist using the "Process Blocklisted Tags" job. Separate tags with commas.</p>
        <label>Limit content blocklisted per tag <span class="badge badge-danger">Advanced</span>
          <input type="number" name="blocklistLimitPerTag" inputmode="numeric" min="1" max="200" value="${escapeHtml(settings['blocklist.limitPerTag'])}" />
        </label>
        <p class="muted small">The "Process Blocklisted Tags" job will blocklist this many pages into each sort. Larger numbers create a more accurate blocklist, but use more space.</p>
        <div class="stack">
          ${switchField({
            name: 'hideAvailable',
            checked: settings['discover.hideAvailable'] === 'true',
            label: 'Hide Available Media',
            badgeHtml: ' <span class="badge badge-warning">Experimental</span>',
          })}
          <p class="muted small">Hide available media from the discover pages but not search results.</p>
          ${switchField({
            name: 'hideBlocklisted',
            checked: settings['discover.hideBlocklisted'] === 'true',
            label: 'Hide Blocklisted Items',
          })}
          <p class="muted small">Hide blocklisted items from discover pages for all users with the "Manage Blocklist" permission.</p>
          ${switchField({
            name: 'hideRequested',
            checked: settings['discover.hideRequested'] === 'true',
            label: 'Hide Requested Media',
          })}
          <p class="muted small">Hide media that has been requested from the discover pages but not search results.</p>
          <input type="hidden" name="discoverSubmitted" value="1" />
        </div>
      </fieldset>
    </form>

    <section class="panel">
      <h2 style="margin: 0">Appearance</h2>
      <p class="muted small">The theme is saved to the account, so every device signed in as you paints the same one. It applies straight away.</p>
      ${themeSelect({ label: 'Theme' })}
    </section>

    ${tokensPanel({ tokens, newToken, newTokenScope })}`

  const bookKind = activeBookApp(settings)
  const integrationDialogs = `${profileDialogs('radarr', 'Radarr', options)}${profileDialogs(
    'sonarr',
    'Sonarr',
    options
  )}${bookKind === 'shelfarr' ? '' : profileDialogs('readarr', 'Readarr', options)}`

  const integrations = `<form method="post" action="/settings" class="stack">
      <input type="hidden" name="settingsSection" value="integrations" />
      <input type="hidden" name="settingsTab" value="integrations" />
      <input type="hidden" name="profileTogglesSubmitted" value="1" />
      ${saveBar()}
      ${servicePanel('radarr', 'Radarr', settings, options)}
      ${servicePanel('sonarr', 'Sonarr', settings, options)}
      ${booksPanel(settings, options)}
      ${plexPanel(settings, plexLibraries)}
    </form>
    ${integrationDialogs}`

  const usersTab = `<h2>Users</h2>
    <div class="user-list">${users.map((member) => userRow(member, user)).join('')}</div>

    <form method="post" action="/settings/users" class="stack panel">
      <h2 style="margin: 0">Add a user</h2>
      <div class="row-grid">
        <label>Username <input type="text" name="username" required minlength="3" maxlength="40" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
        <label>Email <input type="email" name="email" required inputmode="email" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
        <label>Password <input type="password" name="password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
        <label>Role
          <select name="role">
            <option value="user">User</option>
            <option value="admin">Admin</option>
          </select>
        </label>
      </div>
      <button class="btn btn-sm" type="submit">Create user</button>
    </form>`

  const notifications = `${pushCard(user, store.listPushSubscriptions(user.id))}
    <form method="post" action="/settings" class="stack">
      <input type="hidden" name="settingsSection" value="notifications" />
      <input type="hidden" name="settingsTab" value="notifications" />
      ${saveBar()}
      <fieldset class="panel">
        <legend>Webhook</legend>
        <label>Webhook URL
          <input type="url" name="webhookUrl" value="${escapeHtml(settings['notifications.webhookUrl'])}" placeholder="https://discord.com/api/webhooks/..." inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
        </label>
        <label class="checkbox"><input type="checkbox" name="onRequest" ${settings['notifications.onRequest'] === 'true' ? 'checked' : ''} /> <span>New requests</span></label>
        <label class="checkbox"><input type="checkbox" name="onApproval" ${settings['notifications.onApproval'] === 'true' ? 'checked' : ''} /> <span>Approvals and declines</span></label>
        <label class="checkbox"><input type="checkbox" name="onAvailable" ${settings['notifications.onAvailable'] === 'true' ? 'checked' : ''} /> <span>Titles becoming available</span></label>
        <label class="checkbox"><input type="checkbox" name="onFailure" ${settings['notifications.onFailure'] === 'true' ? 'checked' : ''} /> <span>Failed dispatch to Radarr/Sonarr</span></label>
        <p class="muted small">A Discord or Slack incoming webhook works; the payload is a plain JSON message.</p>
      </fieldset>
      <fieldset class="panel">
        <legend>Email (SMTP)</legend>
        <input type="hidden" name="smtpEnabledSubmitted" value="1" />
        <label class="checkbox">
          <input type="checkbox" name="smtpEnabled" ${settings['smtp.enabled'] === 'true' ? 'checked' : ''} />
          <span>Send notification email</span>
        </label>
        ${smtpFields(settings)}
        <p class="muted small">Email goes to the users who turn it on in Account and tick the events they want. Books sent by email use this same mail server.</p>
        <div class="row">
          <button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/test/mail">Send me a test message</button>
        </div>
      </fieldset>
    </form>`

  const logs = `<section class="panel">
      <h2 style="margin: 0">Recent activity</h2>
      <p class="muted small">The last ${audit.length} actions, newest first. Container output is available in <code>docker logs discovarr</code>.</p>
      <table class="table">
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr></thead>
        <tbody>
          ${
            audit.length
              ? audit
                  .map(
                    (entry) =>
                      `<tr><td data-label="When">${escapeHtml(entry.createdAt.slice(0, 16).replace('T', ' '))}</td><td data-label="Who">${escapeHtml(entry.username)}</td><td data-label="Action">${escapeHtml(entry.action)}</td><td data-label="Detail">${escapeHtml(entry.detail)}</td></tr>`
                  )
                  .join('')
              : '<tr><td colspan="4" class="muted">Nothing logged yet.</td></tr>'
          }
        </tbody>
      </table>
    </section>`

  const diag = diagnosticsSnapshot()
  const cache = cacheStats()
  const shelfarrDiag = diag.services.shelfarr
  const shelfarrLine = shelfarrDiag
    ? shelfarrDiag.enabled
      ? shelfarrDiag.configured
        ? 'enabled'
        : 'enabled, but no URL or token saved'
      : 'disabled'
    : 'not configured'

  // The play buttons depend on a catalogue that is not TMDB: say so plainly,
  // with its endpoint, its cap and how the last lookup went, so a change on
  // their side is a line here rather than a feature that quietly vanished.
  const watchLine = diag.watch.services
    ? `${diag.watch.services} service(s) ticked · ${diag.watch.cachedTitles} title(s) cached${
        diag.watch.failedTitles ? `, ${diag.watch.failedTitles} unanswered` : ''
      } · ${diag.watch.endpoint} (${diag.watch.timeoutMs} ms cap) · ${
        diag.watch.lastLookup
          ? diag.watch.lastLookup.ok
            ? `last lookup ok ${diag.watch.lastLookup.at.replace('T', ' ').slice(0, 16)} UTC`
            : `last lookup failed ${diag.watch.lastLookup.at.replace('T', ' ').slice(0, 16)} UTC: ${
                diag.watch.lastLookup.detail ?? 'unknown error'
              }`
          : 'no lookup yet'
      }`
    : `no services ticked · ${diag.watch.endpoint} (${diag.watch.timeoutMs} ms cap)`

  // A failing sync used to be visible only in docker logs; surface it here with
  // the retry time so an administrator does not have to watch the container.
  const syncHealth = diag.sync.lastError
    ? `<section class="panel alert-panel">
        <h2 style="margin: 0">The last sync had errors</h2>
        <p class="muted small">${escapeHtml(diag.sync.lastError)}</p>
        ${
          diag.sync.nextAttemptAt
            ? `<p class="muted small">Attempt ${escapeHtml(String(diag.sync.attempts))}, retrying after ${escapeHtml(
                diag.sync.nextAttemptAt.replace('T', ' ').slice(0, 19)
              )}.</p>`
            : ''
        }
        <form method="post" action="/settings/sync"><button class="btn btn-sm" type="submit">Retry now</button></form>
      </section>`
    : ''

  const cachePanel = `<form method="post" action="/settings/cache/prune" class="panel">
      <h2 style="margin: 0">Prune now</h2>
      <p class="muted small">Removes images past those limits, least recently used first. Posters are fetched from TMDB again the next time they are shown.</p>
      <button class="btn btn-sm btn-ghost" type="submit">Prune cache</button>
    </form>`

  const backup = backupState()
  const backupRows = backup.backups.length
    ? `<table class="table">
        <thead><tr><th>Snapshot</th><th>Size</th><th>Taken</th><th></th></tr></thead>
        <tbody>${backup.backups
          .map(
            (entry) => `<tr>
              <td data-label="Snapshot"><code>${escapeHtml(entry.name)}</code>${
                entry.automatic ? ' <span class="muted small">automatic</span>' : ''
              }</td>
              <td data-label="Size">${formatBytes(entry.bytes)}</td>
              <td data-label="Taken">${escapeHtml(entry.createdAt.slice(0, 16).replace('T', ' '))}</td>
              <td><a class="btn btn-sm btn-ghost" href="/settings/backup/${encodeURIComponent(entry.name)}">Download</a></td>
            </tr>`
          )
          .join('')}</tbody>
      </table>`
    : '<p class="muted small">No snapshots yet. The first automatic one is written within an hour of the next start.</p>'

  const backupPanel = `<section class="panel">
      <h2 style="margin: 0">Backup and restore</h2>
      <p class="muted small">A database snapshot is the whole install: accounts, requests, settings, API keys and tokens. Treat a copy the way you treat a password.</p>
      <p class="muted small">Every setting as one JSON file, so a move to another machine does not mean retyping keys.</p>
      <p><a class="btn btn-sm" href="/settings/export">Download settings file</a>
        <a class="btn btn-sm btn-ghost" href="/settings/export?secrets=1">Download with secrets</a></p>
      <form method="post" action="/settings/import" class="stack" data-restore-form>
        <label class="file-pick">Restore from a settings file
          <input type="file" accept=".json,application/json" data-restore-file />
        </label>
        <p class="muted small" data-restore-name hidden></p>
        <label>Or paste the JSON
          <textarea name="payload" rows="6" data-restore-payload placeholder="Paste the contents of discovarr-settings.json"></textarea>
        </label>
        <button class="btn btn-sm btn-ghost" type="submit">Restore settings</button>
        <p class="muted small">Only known settings are written and unknown keys are ignored. Blank secrets are skipped, so a redacted file cannot wipe keys that are already saved.</p>
      </form>
    </section>

    <section class="panel">
      <h2 style="margin: 0">Database snapshots</h2>
      <p class="muted small">Written next to the database in <code>${escapeHtml(backup.directory)}</code>, by SQLite itself, so a copy is consistent while the app is running.</p>
      <p class="muted small">Last automatic snapshot: ${
        backup.lastRun ? escapeHtml(backup.lastRun.replace('T', ' ').slice(0, 19)) : 'never'
      }${
        backup.nextDue ? ` · next due ${escapeHtml(backup.nextDue.replace('T', ' ').slice(0, 16))}` : ''
      }</p>

      <form method="post" action="/settings/backup/now" class="row">
        <button class="btn btn-sm btn-ghost" type="submit">Back up now</button>
      </form>

      <h3>Snapshots on this server</h3>
      ${backupRows}
      ${
        backup.backups.length
          ? `<form method="post" action="/settings/backup/restore" class="stack">
              <label>Replace this install with
                <select name="name">${backup.backups
                  .map(
                    (entry) =>
                      `<option value="${escapeHtml(entry.name)}">${escapeHtml(entry.name)} · ${escapeHtml(
                        entry.createdAt.slice(0, 16).replace('T', ' ')
                      )}</option>`
                  )
                  .join('')}</select>
              </label>
              <label>Type <strong>RESTORE</strong> to confirm
                <input type="text" name="confirm" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="RESTORE" />
              </label>
              <button class="btn btn-sm btn-danger" type="submit">Restore this snapshot</button>
              <p class="muted small">Accounts, requests, settings and keys are replaced by the snapshot and the current database is saved first. Sign-in sessions are left alone, so nobody is signed out by a restore.</p>
            </form>`
          : ''
      }
      <form method="post" action="/settings/backup/restore" class="stack" data-db-restore-form>
        <label class="file-pick">Or restore a snapshot from this computer
          <input type="file" accept=".sqlite,application/vnd.sqlite3" data-db-restore-file />
        </label>
        <label>Type <strong>RESTORE</strong> to confirm
          <input type="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="RESTORE" data-db-restore-confirm />
        </label>
        <button class="btn btn-sm btn-ghost" type="submit">Upload and restore</button>
        <p class="muted small" data-db-restore-status hidden></p>
      </form>
    </section>`

  const diagnosticsPanel = `<section class="panel">
      <h2 style="margin: 0">Diagnostics</h2>
      <table class="table">
        <tbody>
          <tr><th>Version</th><td>${escapeHtml(diag.version)} · Node ${escapeHtml(diag.node)} · ${escapeHtml(diag.platform)}</td></tr>
          <tr><th>Build</th><td><code>${escapeHtml(diag.build.commit)}</code>${diag.build.time ? ` · ${escapeHtml(diag.build.time.replace('T', ' ').slice(0, 19))} UTC` : ''}</td></tr>
          <tr><th>Uptime</th><td>${escapeHtml(formatDuration(diag.uptimeSeconds))}</td></tr>
          <tr><th>Database</th><td>${formatBytes(diag.database.bytes)} (write-ahead log ${formatBytes(diag.database.walBytes)}) · schema ${escapeHtml(String(diag.database.schema))}</td></tr>
          <tr><th>Artwork cache</th><td>${diag.cache.files} file(s), ${formatBytes(diag.cache.bytes)}</td></tr>
          <tr><th>Catalog</th><td>${diag.counts.media} title(s) · ${diag.counts.users} user(s) · ${diag.counts.sessions} active session(s)</td></tr>
          <tr><th>Requests</th><td>${diag.counts.pending} pending · ${diag.counts.approved} approved · ${diag.counts.failed} failed · ${diag.counts.completed} completed · ${diag.counts.declined} declined</td></tr>
          <tr><th>Radarr</th><td>${escapeHtml(serviceLine(diag.services.radarr))}</td></tr>
          <tr><th>Sonarr</th><td>${escapeHtml(serviceLine(diag.services.sonarr))}</td></tr>
          <tr><th>Readarr</th><td>${escapeHtml(serviceLine(diag.services.readarr))}</td></tr>
          <tr><th>Shelfarr</th><td>${escapeHtml(shelfarrLine)}</td></tr>
          <tr><th>Last sync</th><td>${diag.sync.lastRun ? escapeHtml(diag.sync.lastRun.replace('T', ' ').slice(0, 19)) : 'never'}${diag.sync.lastError ? ' · last attempt failed' : ''}</td></tr>
          <tr><th>Play links</th><td>${escapeHtml(watchLine)}</td></tr>
        </tbody>
      </table>
    </section>`

  const jobList = listJobs()
  const cacheList = cacheRows()
  const cacheRowHtml = (row) => `<tr>
      <td data-label="Cache name">${escapeHtml(row.label)}</td>
      <td data-label="Hits">${row.hits.toLocaleString('en-US')}</td>
      <td data-label="Misses">${row.misses.toLocaleString('en-US')}</td>
      <td data-label="Total keys">${row.totalKeys.toLocaleString('en-US')}</td>
      <td data-label="Key size">${formatBytes(row.keyBytes)}</td>
      <td data-label="Value size">${formatBytes(row.valueBytes)}</td>
      <td><form method="post" action="/settings/cache/${encodeURIComponent(row.id)}/flush"><button class="btn btn-sm btn-danger" type="submit">Flush Cache</button></form></td>
    </tr>`

  const jobDialogs = jobList
    .filter((job) => job.available !== false)
    .map(
      (job) => `<dialog class="dialog" id="job-${escapeHtml(job.id)}">
        <form method="post" action="/settings/jobs/${encodeURIComponent(job.id)}" class="stack">
          <h2 style="margin: 0">Edit ${escapeHtml(job.name)}</h2>
          <p class="muted small">${job.type === 'COMMAND' ? 'Command job' : 'Process job'}. Last run: ${
            job.lastRun ? escapeHtml(job.lastRun.replace('T', ' ').slice(0, 19)) : 'never'
          }${job.lastResult ? ` · ${escapeHtml(job.lastResult.detail || (job.lastResult.ok ? 'ok' : 'failed'))}` : ''}</p>
          <label>Run every (minutes, 0 disables)
            <input type="number" name="jobMinutes" inputmode="numeric" min="0" value="${escapeHtml(String(job.minutes))}" />
          </label>
          <input type="hidden" name="jobEnabledSubmitted" value="1" />
          ${switchField({ name: 'jobEnabled', checked: job.enabled, label: 'Job is enabled' })}
          <div class="request-actions">
            <button class="btn" type="submit">Save schedule</button>
            <button class="btn btn-ghost" type="button" data-dialog-close>Cancel</button>
          </div>
        </form>
      </dialog>`
    )
    .join('')

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const dataDirectory = dirname(diag.database.file)
  const releaseUrl = `https://github.com/DaPrKid/Discovarr/releases/tag/v${APP_VERSION}`
  const about = `<section class="panel about-panel">
      <h2>About Discovarr</h2>
      <table class="table about-table"><tbody>
        <tr><th>Version</th><td><code>${escapeHtml(APP_VERSION)}</code> <span class="badge badge-approved">Up to Date</span></td></tr>
        <tr><th>Build</th><td><code>${escapeHtml(diag.build.commit)}</code>${diag.build.time ? ` · built ${escapeHtml(diag.build.time.replace('T', ' ').slice(0, 19))} UTC` : ''}</td></tr>
        <tr><th>Total Media</th><td>${diag.counts.media}</td></tr>
        <tr><th>Total Requests</th><td>${diag.counts.requests}</td></tr>
        <tr><th>Data Directory</th><td><code>${escapeHtml(dataDirectory)}</code></td></tr>
        <tr><th>Time Zone</th><td><code>${escapeHtml(timeZone)}</code></td></tr>
      </tbody></table>
      <h2>Getting Support</h2>
      <table class="table about-table"><tbody>
        <tr><th>Documentation</th><td><a class="inline-link" href="https://github.com/DaPrKid/Discovarr#readme" target="_blank" rel="noreferrer noopener">https://github.com/DaPrKid/Discovarr#readme</a></td></tr>
        <tr><th>GitHub Issues</th><td><a class="inline-link" href="https://github.com/DaPrKid/Discovarr/issues" target="_blank" rel="noreferrer noopener">https://github.com/DaPrKid/Discovarr/issues</a></td></tr>
        <tr><th>Releases</th><td><a class="inline-link" href="https://github.com/DaPrKid/Discovarr/releases" target="_blank" rel="noreferrer noopener">https://github.com/DaPrKid/Discovarr/releases</a></td></tr>
      </tbody></table>
      <h2>Support Discovarr</h2>
      <table class="table about-table"><tbody>
        <tr><th>Make a Contribution</th><td><a class="inline-link" href="https://github.com/DaPrKid/Discovarr" target="_blank" rel="noreferrer noopener">https://github.com/DaPrKid/Discovarr</a></td></tr>
      </tbody></table>
      <h2>Releases</h2>
      <div class="release-card">
        <div class="release-card-main">
          <span class="badge badge-approved">Latest</span>
          <span class="badge badge-info">Current</span>
          <strong>Release v${escapeHtml(APP_VERSION)}</strong>
        </div>
        <a class="btn btn-sm" href="${releaseUrl}" target="_blank" rel="noreferrer noopener">View Changelog</a>
      </div>
    </section>`

  const tasks = `<form method="post" action="/settings" class="stack">
      <input type="hidden" name="settingsSection" value="tasks" />
      <input type="hidden" name="settingsTab" value="tasks" />
      ${saveBar()}
      <fieldset class="panel">
        <legend>Library sync</legend>
        <label>Interval (minutes, 0 disables)
          <input type="number" name="syncIntervalMinutes" inputmode="numeric" min="0" value="${escapeHtml(settings['sync.intervalMinutes'])}" />
        </label>
        <label>Automatic retries of a failed dispatch
          <input type="number" name="maxAttempts" inputmode="numeric" min="0" max="10" value="${escapeHtml(settings['requests.maxAttempts'])}" />
        </label>
        <p class="muted small">A failed dispatch is retried after two minutes, then four, and so on. At 0 only a manual retry runs.</p>
        <p class="muted small">Last run: ${sync.lastRun ? escapeHtml(sync.lastRun.replace('T', ' ').slice(0, 19)) : 'never'}${sync.running ? ' · running now' : ''}</p>
        ${sync.lastSummary ? `<p class="muted small">Last result: ${escapeHtml(JSON.stringify(sync.lastSummary.services))}</p>` : ''}
      </fieldset>
      <fieldset class="panel">
        <legend>Artwork cache</legend>
        <p class="muted small">${cache.files} file(s), ${formatBytes(cache.bytes)}, in <code>${escapeHtml(cache.directory)}</code></p>
        <div class="row-grid">
          <label>Maximum size (MB, 0 = unlimited)
            <input type="number" name="cacheMaxMb" inputmode="numeric" min="0" value="${escapeHtml(settings['cache.maxMb'])}" />
          </label>
          <label>Delete images older than (days, 0 = never)
            <input type="number" name="cacheMaxAgeDays" inputmode="numeric" min="0" value="${escapeHtml(settings['cache.maxAgeDays'])}" />
          </label>
        </div>
      </fieldset>
      <fieldset class="panel">
        <legend>Database snapshots</legend>
        <div class="row-grid">
          <label>Take one every (days, 0 = never)
            <input type="number" name="backupIntervalDays" inputmode="numeric" min="0" value="${escapeHtml(String(backup.intervalDays))}" />
          </label>
          <label>Snapshots to keep
            <input type="number" name="backupKeep" inputmode="numeric" min="1" max="365" value="${escapeHtml(String(backup.keep))}" />
          </label>
        </div>
        <p class="muted small">Last automatic snapshot: ${
          backup.lastRun ? escapeHtml(backup.lastRun.replace('T', ' ').slice(0, 19)) : 'never'
        }${
          backup.nextDue ? ` · next due ${escapeHtml(backup.nextDue.replace('T', ' ').slice(0, 16))}` : ''
        }</p>
      </fieldset>
    </form>

    <section class="panel">
      <h2>Jobs</h2>
      <p class="muted small">Discovarr performs certain maintenance tasks as regularly scheduled jobs, but they can also be manually triggered below. Manually running a job will not alter its schedule.</p>
      <table class="table jobs-table">
        <thead><tr><th>Job name</th><th>Type</th><th>Next execution</th><th></th></tr></thead>
        <tbody>${jobList
          .map(
            (job) => `<tr>
              <td data-label="Job name">${escapeHtml(job.name)}</td>
              <td data-label="Type"><span class="badge ${job.type === 'COMMAND' ? 'badge-warning' : 'badge-info'}">${job.type}</span></td>
              <td data-label="Next execution">${
                job.available === false
                  ? `<span class="badge badge-danger">Disabled</span> <span class="muted small">${escapeHtml(job.disabledReason ?? '')}</span>`
                  : escapeHtml(jobNextLabel(job))
              }</td>
              <td class="job-actions">${
                job.available === false
                  ? ''
                  : `<button class="btn btn-sm btn-warning" type="button" data-dialog-open="job-${escapeHtml(job.id)}">Edit</button>
                <form method="post" action="/settings/jobs/${encodeURIComponent(job.id)}/run"><button class="btn btn-sm" type="submit">${btnIcon('play')}Run Now</button></form>`
              }</td>
            </tr>`
          )
          .join('')}</tbody>
      </table>
    </section>
    ${jobDialogs}

    <section class="panel">
      <h2>Cache</h2>
      <p class="muted small">Discovarr caches requests to external API endpoints to optimize performance and avoid making unnecessary API calls.</p>
      <table class="table cache-table">
        <thead><tr><th>Cache name</th><th>Hits</th><th>Misses</th><th>Total keys</th><th>Key size</th><th>Value size</th><th></th></tr></thead>
        <tbody>
          ${cacheList.map(cacheRowHtml).join('')}
          ${cacheRowHtml({ id: 'images', label: 'Artwork images', hits: 0, misses: 0, totalKeys: cache.files, keyBytes: 0, valueBytes: cache.bytes })}
        </tbody>
      </table>
    </section>

    <form method="post" action="/settings/sync" class="panel">
      <h2 style="margin: 0">Run a sync now</h2>
      <p class="muted small">Pulls the Radarr and Sonarr libraries and marks finished requests as available.</p>
      <button class="btn btn-sm btn-ghost" type="submit">Sync now</button>
    </form>

    ${syncHealth}
    ${cachePanel}
    ${backupPanel}
    ${diagnosticsPanel}`

  const recipients = listBookRecipients(user)
  const accountRecipients = recipients.filter((recipient) => recipient.source === 'account')
  const sharedRecipients = recipients.filter((recipient) => recipient.source !== 'account')
  const shelfarr = serviceSummary('shelfarr')
  const readarr = serviceSummary('readarr')
  const shelfarrReady = shelfarr.enabled && shelfarr.configured
  const readarrReady = readarr.enabled && readarr.configured
  const sendingReady = shelfarrReady || readarrReady
  const sends = store.listKindleSends(50)
  const sendStatusClass = { sent: 'badge-approved', pending: 'badge-pending', failed: 'badge-danger' }
  const sendRows = sends.length
    ? sends
        .map(
          (send) => `<tr>
            <td data-label="Book">${send.mediaId ? `<a class="inline-link" href="/media/${escapeHtml(String(send.mediaId))}">${escapeHtml(send.title)}</a>` : escapeHtml(send.title)}</td>
            <td data-label="Address">${escapeHtml(send.recipient)}</td>
            <td data-label="File">${escapeHtml(send.filename || '—')}</td>
            <td data-label="Size">${send.size ? escapeHtml(formatBytes(send.size)) : '—'}</td>
            <td data-label="Status"><span class="badge ${sendStatusClass[send.status] ?? 'badge-info'}">${escapeHtml(send.status)}</span>${send.error ? `<div class="muted small">${escapeHtml(send.error)}</div>` : ''}</td>
            <td data-label="Time">${escapeHtml(String(send.createdAt ?? '').replace('T', ' ').slice(0, 19))}</td>
            <td data-label="">${
              send.status === 'failed'
                ? `<form method="post" action="/settings/books/sends/${escapeHtml(String(send.id))}/retry"><button class="btn btn-sm" type="submit">Retry</button></form>`
                : ''
            }</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="7" class="muted">No books sent yet.</td></tr>'
  const accountRows = accountRecipients.length
    ? accountRecipients
        .map(
          (recipient) => `<article class="recipient-row">
            <div class="recipient-main">
              <strong>${escapeHtml(recipient.email)}</strong>
              <span class="muted small">${escapeHtml(recipient.label ?? '')}</span>
              <span class="badge badge-info">Account email</span>
            </div>
            <div class="request-actions">
              <form method="post" action="/settings/test/booksmail">
                <input type="hidden" name="testEmail" value="${escapeHtml(recipient.email)}" />
                <button class="btn btn-sm btn-ghost" type="submit">Send test</button>
              </form>
            </div>
          </article>`
        )
        .join('')
    : '<p class="muted small">No account email addresses yet. Each account adds its own on the Account page.</p>'
  const recipientRows = sharedRecipients.length
    ? sharedRecipients
        .map(
          (recipient) => `<article class="recipient-row">
            <div class="recipient-main">
              <strong>${escapeHtml(recipient.email)}</strong>
              ${recipient.label ? `<span class="muted small">${escapeHtml(recipient.label)}</span>` : ''}
              ${recipient.isDefault ? '<span class="badge badge-approved">Default</span>' : ''}
            </div>
            <div class="request-actions">
              <form method="post" action="/settings/test/booksmail">
                <input type="hidden" name="testEmail" value="${escapeHtml(recipient.email)}" />
                <button class="btn btn-sm btn-ghost" type="submit">Send test</button>
              </form>
              ${
                recipient.isDefault
                  ? ''
                  : `<form method="post" action="/settings/books/recipients/default">
                      <input type="hidden" name="email" value="${escapeHtml(recipient.email)}" />
                      <button class="btn btn-sm btn-ghost" type="submit">Make default</button>
                    </form>`
              }
              <form method="post" action="/settings/books/recipients/remove">
                <input type="hidden" name="email" value="${escapeHtml(recipient.email)}" />
                <button class="btn btn-sm btn-danger" type="submit" data-confirm="Remove this email address?">Remove</button>
              </form>
            </div>
          </article>`
        )
        .join('')
    : '<p class="muted small">No email addresses yet. Add one below.</p>'

  const books = `<form method="post" action="/settings" class="stack">
      <input type="hidden" name="settingsSection" value="books" />
      <input type="hidden" name="settingsTab" value="books" />
      ${saveBar()}
      <fieldset class="panel">
        <legend>Send books by email</legend>
        <input type="hidden" name="booksEmailSubmitted" value="1" />
        ${switchField({
          name: 'booksEmailEnabled',
          checked: settings['books.email.enabled'] === 'true',
          label: 'Allow books to be sent by email',
        })}
        <p class="muted small">Every available ebook gets a <strong>Send to Kindle</strong> button beside its Available badge. Each account sends to its own Kindle email from its Account page. The admin can pick between every account email and the shared addresses beside the button. The button shows <strong>Sending…</strong>, then <strong>Sent</strong> or <strong>Failed</strong>.</p>
        ${
          sendingReady
            ? `<p class="muted small">${
                shelfarrReady
                  ? 'Discovarr fetches the ebook file from Shelfarr and emails it as an attachment.'
                  : 'Discovarr reads the ebook file Readarr holds and emails it as an attachment.'
              }${shelfarrReady && readarrReady ? ' Readarr is the fallback when Shelfarr has no file.' : ''}</p>`
            : '<p class="alert alert-warn">Sending books needs Readarr or Shelfarr for the ebook file. Connect one in <a class="inline-link" href="/settings?tab=integrations">Settings → Integrations</a> first.</p>'
        }
        ${
          readarrReady
            ? '<p class="muted small">Readarr reports the file path on its own server. If Discovarr runs in another container and sees that folder under a different path, enter the folder Discovarr can read in <strong>Book folder</strong> below.</p>'
            : ''
        }
        <label>Book folder <span class="muted small">(optional, for Readarr)</span>
          <input type="text" name="booksEmailFolder" value="${escapeHtml(settings['books.email.folder'])}" placeholder="/books" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
        </label>
        ${switchField({
          name: 'booksEmailAuto',
          checked: settings['books.email.auto'] === 'true',
          label: 'Send a requested book to Kindle when it becomes available',
        })}
        <p class="muted small">When this is on, a book an account requested goes to that account's own Kindle email as soon as the library sync finds the ebook file, with no extra tap. Each automatic send logs and notifies the user.</p>
        <p class="muted small">Kindle only accepts mail from an approved sender address. Add the From address below to your Amazon Approved Personal Document E-mail List, and use the @kindle.com address from your Amazon account as a recipient.</p>
      </fieldset>
      <fieldset class="panel">
        <legend>Mail server (SMTP)</legend>
        ${smtpFields(settings)}
        <p class="muted small">These are the same mail settings as Settings → Notifications, used for book emails too.</p>
        <div class="row">
          <button class="btn btn-sm btn-ghost" type="submit" formaction="/settings/test/booksmail">Send a test message</button>
        </div>
      </fieldset>
    </form>

    <section class="panel">
      <h2 style="margin: 0">Email addresses</h2>
      <p class="muted small">Each account adds one Kindle email on its Account page. The admin can see every account email here and switch between them beside every <strong>Send to Kindle</strong> button. A normal account can send only to its own address. Shared addresses below are extra addresses the admin can also pick.</p>
      <h3>Account emails</h3>
      <div class="recipient-list">${accountRows}</div>
      <h3>Shared addresses</h3>
      <div class="recipient-list">${recipientRows}</div>
      <form method="post" action="/settings/books/recipients" class="stack recipient-add">
        <h3>Add an email address</h3>
        <label>Label <span class="muted small">(optional)</span>
          <input type="text" name="label" maxlength="60" placeholder="My Kindle" autocomplete="off" autocapitalize="sentences" />
        </label>
        <label>Email address
          <input type="email" name="email" required placeholder="reader@kindle.com" inputmode="email" autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false" />
        </label>
        <label class="checkbox"><input type="checkbox" name="makeDefault" value="on" /> <span>Make this the default</span></label>
        <button class="btn btn-sm" type="submit">Add email address</button>
      </form>
    </section>

    <section class="panel">
      <h2 style="margin: 0">Send history</h2>
      <p class="muted small">The last 50 Send to Kindle sends, newest first. Failed sends can be retried once the cause is fixed.</p>
      <table class="table kindle-history">
        <thead><tr><th>Book</th><th>Address</th><th>File</th><th>Size</th><th>Status</th><th>Time</th><th></th></tr></thead>
        <tbody>${sendRows}</tbody>
      </table>
    </section>`

  const content =
    current === 'users'
      ? usersTab
      : current === 'notifications'
        ? notifications
        : current === 'books'
          ? books
          : current === 'logs'
            ? logs
            : current === 'tasks'
              ? tasks
              : current === 'about'
                ? about
                : current === 'general'
                  ? general
                  : integrations

  return `<h1>Settings</h1>
    ${alert({ notice, error })}
    ${settingsTabs(current)}
    ${content}`
}

// ---------------------------------------------------------------------------
// Body parsing
// ---------------------------------------------------------------------------

export function serviceFromBody(body, kind) {
  const service = {}

  // Only fields that were actually submitted are written, so a partial post
  // cannot blank a URL or key that is already saved.
  for (const [field, suffix] of [
    ['url', 'Url'],
    ['apiKey', 'ApiKey'],
    ['rootFolder', 'RootFolder'],
  ]) {
    if (body[`${kind}${suffix}`] !== undefined) service[field] = body[`${kind}${suffix}`]
  }

  // A form that carries the marker can turn a service off; without it an
  // unchecked box is indistinguishable from a field that was never shown.
  if (body[`${kind}EnabledSubmitted`] !== undefined) {
    service.enabled = body[`${kind}Enabled`] !== undefined
  } else if (body[`${kind}Enabled`] !== undefined) {
    service.enabled = true
  }

  const profile = body[`${kind}QualityProfile`]
  if (profile !== undefined) {
    const [id, name] = String(profile).split('|')
    service.qualityProfileId = id ?? ''
    service.qualityProfileName = name ?? ''
  }

  if (body[`${kind}ProfilesSubmitted`] !== undefined) {
    const picked = body[`${kind}ExtraProfile`]
    service.qualityProfiles = picked === undefined ? [] : [].concat(picked)
  }

  return service
}

/**
 * Root folders and profiles for every configured service, so the settings page
 * can show dropdowns without the extra "load" round trip. Failures are
 * swallowed: the form then falls back to free-text inputs.
 */
export async function loadOptionsForPage({ fresh = false, kinds = ['radarr', 'sonarr', 'readarr'] } = {}) {
  const entries = await Promise.all(
    kinds.map(async (kind) => {
      if (!serviceSummary(kind).configured) return [kind, null]
      try {
        return [kind, await loadServiceOptions(kind, { fresh })]
      } catch {
        return [kind, null]
      }
    })
  )

  return Object.fromEntries(entries)
}

/** Stores the first folder and profile when the service has neither yet. */
export function applyFirstServiceDefaults(kind, loaded, actor) {
  const service = serviceSummary(kind)
  const selection = {
    rootFolder: service.rootFolder || loaded.rootFolders[0]?.path || '',
    qualityProfileId:
      service.qualityProfileId || (loaded.qualityProfiles[0] ? String(loaded.qualityProfiles[0].id) : ''),
    qualityProfileName: service.qualityProfileName || loaded.qualityProfiles[0]?.name || '',
  }

  const unchanged =
    selection.rootFolder === String(service.rootFolder ?? '') &&
    selection.qualityProfileId === String(service.qualityProfileId ?? '') &&
    selection.qualityProfileName === String(service.qualityProfileName ?? '')

  if (!unchanged) saveServiceSelection(kind, selection, actor)
}

export function settingsFromBody(body) {
  const section = body.settingsSection ?? ''
  const touchesServices =
    ['radarr', 'sonarr', 'readarr', 'shelfarr'].some((kind) =>
      ['Url', 'ApiKey', 'Enabled', 'EnabledSubmitted', 'RootFolder', 'QualityProfile', 'ProfilesSubmitted'].some(
        (suffix) => body[`${kind}${suffix}`] !== undefined
      )
    ) ||
    ['bookApp', 'bookUrl', 'bookApiKey', 'bookEnabled', 'bookEnabledSubmitted', 'bookLibrariesSubmitted'].some(
      (key) => body[key] !== undefined
    )

  const input = {}

  if (section === 'integrations' || touchesServices) {
    input.radarr = serviceFromBody(body, 'radarr')
    input.sonarr = serviceFromBody(body, 'sonarr')
    input.readarr = serviceFromBody(body, 'readarr')
    input.shelfarr = serviceFromBody(body, 'shelfarr')

    // The single Books panel posts one app and its connection. The other app
    // keeps its saved URL and key but is switched off, so a book request goes
    // to one place.
    if (
      body.bookApp !== undefined ||
      body.bookUrl !== undefined ||
      body.bookApiKey !== undefined ||
      body.bookEnabledSubmitted !== undefined ||
      body.bookLibrariesSubmitted !== undefined
    ) {
      const kind = bookAppFromBody(body)
      const other = kind === 'shelfarr' ? 'readarr' : 'shelfarr'
      input.bookApp = kind
      input[kind] = { ...input[kind] }
      if (body.bookUrl !== undefined) input[kind].url = body.bookUrl
      if (body.bookApiKey !== undefined) input[kind].apiKey = body.bookApiKey
      if (body.bookEnabledSubmitted !== undefined) {
        input[kind].enabled = body.bookEnabled !== undefined
        input[other] = { ...input[other], enabled: false }
      }
      if (body.bookLibrariesSubmitted !== undefined) {
        input[kind].libraries = [].concat(body.bookLibrary ?? []).map(String)
      }
    }

    if (body.profileTogglesSubmitted !== undefined) {
      input.profileToggles = [].concat(body.profileOn ?? []).map(String)
    }
  }

  const generalForm = section === '' || section === 'general' || section === 'integrations'

  if (generalForm) {
    if (body.appName !== undefined) input.appName = body.appName
    if (body.tmdbApiKey !== undefined) input.tmdbApiKey = body.tmdbApiKey
    if (body.tmdbRegion !== undefined) input.tmdbRegion = body.tmdbRegion
    // The hidden flag is what tells "no services ticked" from "another tab's
    // form was posted", so clearing the list is possible.
    if (body.tmdbServicesSubmitted !== undefined) input.tmdbServices = body.tmdbService ?? []
    if (body.googleBooksApiKey !== undefined) input.googleBooksApiKey = body.googleBooksApiKey

    if (body.discoverSubmitted !== undefined) {
      input.discover = {
        displayLanguage: body.displayLanguage,
        region: body.discoverRegion,
        languages: body.discoverLanguage ?? [],
        hideAvailable: body.hideAvailable !== undefined,
        hideBlocklisted: body.hideBlocklisted !== undefined,
        hideRequested: body.hideRequested !== undefined,
      }
      input.blocklist = {
        region: body.blocklistRegion,
        languages: body.blocklistLanguage ?? [],
        tags: body.blocklistTags,
        limitPerTag: body.blocklistLimitPerTag,
      }
    }
  }

  if (
    body.plexUrl !== undefined ||
    body.plexToken !== undefined ||
    body.plexEnabledSubmitted !== undefined ||
    body.plexLibrariesSubmitted !== undefined
  ) {
    input.plex = {}
    if (body.plexUrl !== undefined) input.plex.url = body.plexUrl
    if (body.plexToken !== undefined) input.plex.token = body.plexToken
    if (body.plexEnabledSubmitted !== undefined) input.plex.enabled = body.plexEnabled !== undefined
    if (body.plexLoginSubmitted !== undefined) input.plex.login = body.plexLogin !== undefined
    if (body.plexImportSubmitted !== undefined) {
      input.plex.importWatchlist = body.plexImportWatchlist !== undefined
    }
    if (body.plexLibrariesSubmitted !== undefined) {
      input.plex.libraries = [].concat(body.plexLibrary ?? []).map(String)
    }
  }

  if (section === 'notifications') {
    input.notifications = {
      webhookUrl: body.webhookUrl,
      onRequest: body.onRequest !== undefined,
      onApproval: body.onApproval !== undefined,
      onAvailable: body.onAvailable !== undefined,
      onFailure: body.onFailure !== undefined,
    }
  }

  const mailForm =
    section === 'mail' ||
    ((section === 'notifications' || section === 'books') &&
      [
        'smtpEnabled',
        'smtpEnabledSubmitted',
        'smtpHost',
        'smtpPort',
        'smtpSecurity',
        'smtpUser',
        'smtpPassword',
        'smtpFrom',
        'smtpFromName',
        'smtpVerifyTls',
      ].some((key) => body[key] !== undefined))

  if (mailForm) {
    const smtp = {
      host: body.smtpHost,
      port: body.smtpPort,
      security: body.smtpSecurity,
      user: body.smtpUser,
      password: body.smtpPassword,
      from: body.smtpFrom,
      fromName: body.smtpFromName,
      verifyTls: body.smtpVerifyTls !== undefined,
    }
    // The Books tab shares the mail server fields but has its own on/off
    // switch, so it must not turn notification email on or off by accident.
    if (section !== 'books' || body.smtpEnabledSubmitted !== undefined) {
      smtp.enabled = body.smtpEnabled !== undefined
    }
    input.smtp = smtp
  }

  if (section === 'books' || body.booksEmailSubmitted !== undefined) {
    input.booksEmail = {
      enabled: body.booksEmailEnabled !== undefined,
      ...(section === 'books' ? { auto: body.booksEmailAuto !== undefined } : {}),
      ...(body.booksEmailFolder !== undefined ? { folder: body.booksEmailFolder } : {}),
    }
  }

  if (section === 'tasks') {
    if (body.syncIntervalMinutes !== undefined) input.syncIntervalMinutes = body.syncIntervalMinutes
    if (body.maxAttempts !== undefined) input.maxAttempts = body.maxAttempts
  }

  if (section === 'backup' || (section === 'tasks' && body.backupIntervalDays !== undefined)) {
    input.backup = {}
    if (body.backupIntervalDays !== undefined) input.backup.intervalDays = body.backupIntervalDays
    if (body.backupKeep !== undefined) input.backup.keep = body.backupKeep
  }

  if (section === 'cache' || (section === 'tasks' && body.cacheMaxMb !== undefined)) {
    input.cache = {}
    if (body.cacheMaxMb !== undefined) input.cache.maxMb = body.cacheMaxMb
    if (body.cacheMaxAgeDays !== undefined) input.cache.maxAgeDays = body.cacheMaxAgeDays
  }

  return input
}

export function permissionsFromBody(body) {
  const values = body.permission === undefined ? [] : [].concat(body.permission)
  return values.reduce((mask, value) => mask | Number(value), 0)
}

/** One line describing a service's configuration, never its credentials. */
export function serviceLine(summary) {
  if (!summary) return 'not configured'
  if (!summary.enabled) return 'disabled'
  if (!summary.configured) return 'enabled, but no URL or API key saved'
  return `enabled · root folder ${summary.rootFolder || 'not set'} · profile ${summary.qualityProfileName || 'default'}`
}

