import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'

import { MediaStatus, MediaType, Role } from './constants.js'
import * as store from './db.js'
import { HttpError } from './http.js'
import { sendMail } from './mail.js'
import { downloadShelfarrBookFile, findReadarrBook, findShelfarrBook, serviceSummary } from './services.js'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

// Formats Kindle's Send to Kindle service accepts. EPUB is preferred when
// Shelfarr holds more than one file for the same book.
const KINDLE_FORMATS = ['epub', 'pdf', 'docx', 'doc', 'txt', 'rtf', 'html', 'htm']
const MIME_TYPES = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  rtf: 'application/rtf',
  html: 'text/html',
  htm: 'text/html',
}

/** The sends that are waiting to finish in this process, keyed by book and email. */
const inFlight = new Set()

export function bookEmailEnabled() {
  return store.getSetting('books.email.enabled') === 'true'
}

/** Sending needs Shelfarr for the ebook file. */
export function shelfarrSendingReady() {
  const shelfarr = serviceSummary('shelfarr')
  return shelfarr.enabled && shelfarr.configured
}

/** Sending can also read the ebook file Readarr holds. */
export function readarrSendingReady() {
  const readarr = serviceSummary('readarr')
  return readarr.enabled && readarr.configured
}

/** True when there is any connected app that can supply an ebook file. */
export function sendingReady() {
  return shelfarrSendingReady() || readarrSendingReady()
}

/** True when a book page or card should show the Send to Kindle button. */
export function kindleButtonReady() {
  return bookEmailEnabled() && sendingReady()
}

// A send that was still pending when the process stopped can never finish.
// Mark it failed so the user can retry it from Send history.
store.failPendingKindleSends()

// ---------------------------------------------------------------------------
// Kindle email addresses
// ---------------------------------------------------------------------------

export function normalizeKindleEmail(value) {
  const email = String(value ?? '')
    .trim()
    .toLowerCase()
  return EMAIL_PATTERN.test(email) ? email : ''
}

function normalizeRecipient(entry) {
  if (!entry || typeof entry !== 'object') return null
  const email = String(entry.email ?? '')
    .trim()
    .toLowerCase()
  if (!EMAIL_PATTERN.test(email)) return null
  return {
    email,
    label: String(entry.label ?? '')
      .trim()
      .slice(0, 60),
    isDefault: entry.isDefault === true || entry.is_default === true,
  }
}

/** Exactly one address is the default when the list is not empty. */
function withSingleDefault(list) {
  const clean = list.map(normalizeRecipient).filter(Boolean)
  let seen = false
  const result = clean.map((recipient) => {
    if (recipient.isDefault && !seen) {
      seen = true
      return recipient
    }
    return { ...recipient, isDefault: false }
  })
  if (result.length > 0 && !result.some((recipient) => recipient.isDefault)) {
    result[0] = { ...result[0], isDefault: true }
  }
  return result
}

function storedRecipients() {
  try {
    const parsed = JSON.parse(String(store.getSetting('books.email.recipients') ?? '[]'))
    return Array.isArray(parsed) ? withSingleDefault(parsed) : []
  } catch {
    return []
  }
}

/** The one Kindle email saved on an account, or ''. */
export function userKindleEmail(user) {
  return normalizeKindleEmail(user?.kindleEmail)
}

/** Saves or clears the one Kindle address an account owns. */
export function setAccountKindleEmail(user, email, actor = user) {
  const raw = String(email ?? '').trim()
  const clean = normalizeKindleEmail(raw)
  if (raw && !clean) throw new HttpError(400, 'Enter a valid email address')

  store.updateUserKindleEmail(user.id, clean)
  store.recordAudit(
    actor?.id ?? null,
    clean ? 'kindle.account_email' : 'kindle.account_email_cleared',
    clean || `user ${user.id}`
  )
  console.log(`[discovarr] account Kindle email ${clean ? `saved for ${user.username}` : `cleared for ${user.username}`}`)
  return clean
}

function accountRecipients() {
  return store
    .listUsers()
    .map((account) => ({
      email: normalizeKindleEmail(account.kindleEmail),
      label: account.username,
      account: account.username,
      userId: account.id,
    }))
    .filter((entry) => entry.email)
}

/**
 * The Kindle addresses one account can send to. An ordinary account has its
 * own one address. The administrator sees every account's address and the
 * shared list from Settings → Books, so the admin picker can switch between
 * them.
 */
export function listBookRecipients(user = null) {
  const own = userKindleEmail(user)
  if (user && user.role !== Role.ADMIN) {
    return own
      ? [
          {
            email: own,
            label: user.username,
            account: user.username,
            userId: user.id,
            isDefault: true,
            source: 'account',
          },
        ]
      : []
  }

  const legacy = storedRecipients().map((recipient) => ({ ...recipient, source: 'shared' }))
  if (!user) return legacy

  const map = new Map()
  for (const recipient of legacy) map.set(recipient.email, recipient)
  for (const account of accountRecipients()) {
    const prior = map.get(account.email)
    map.set(account.email, {
      ...account,
      isDefault: prior?.isDefault ?? false,
      source: 'account',
    })
  }

  const list = [...map.values()]
  if (!list.length) return []
  const preferred = own || legacy.find((recipient) => recipient.isDefault)?.email || ''
  const chosen = preferred && list.some((recipient) => recipient.email === preferred) ? preferred : list[0].email
  return list.map((recipient) => ({ ...recipient, isDefault: recipient.email === chosen }))
}

export function defaultBookRecipient(user = null) {
  const list = listBookRecipients(user)
  return list.find((recipient) => recipient.isDefault) ?? list[0] ?? null
}

function saveRecipients(list) {
  const clean = withSingleDefault(list)
  store.saveSettings({ 'books.email.recipients': JSON.stringify(clean) })
  return clean
}

export function addBookRecipient({ email, label = '', makeDefault = false }, actor) {
  const clean = normalizeRecipient({ email, label, isDefault: makeDefault })
  if (!clean) throw new HttpError(400, 'Enter a valid email address')

  const list = storedRecipients()
  if (list.some((recipient) => recipient.email === clean.email)) {
    throw new HttpError(400, 'That email address is already in the list')
  }
  if (accountRecipients().some((recipient) => recipient.email === clean.email)) {
    throw new HttpError(400, 'That email address is already saved on an account')
  }

  if (makeDefault || list.length === 0) {
    for (const recipient of list) recipient.isDefault = false
    clean.isDefault = true
  }
  list.push(clean)
  const saved = saveRecipients(list)
  const added = saved.find((recipient) => recipient.email === clean.email) ?? null
  store.recordAudit(actor?.id ?? null, 'kindle.recipient_added', `${clean.email}${added?.isDefault ? ' (default)' : ''}`)
  console.log(`[discovarr] book email recipient added: ${clean.email}${added?.isDefault ? ' (default)' : ''}`)
  return added
}

export function removeBookRecipient(email, actor) {
  const wanted = String(email ?? '')
    .trim()
    .toLowerCase()
  const list = storedRecipients()
  const index = list.findIndex((recipient) => recipient.email === wanted)
  if (index < 0) throw new HttpError(404, 'That email address is not in the list')

  const [removed] = list.splice(index, 1)
  const saved = saveRecipients(list)
  const next = saved.find((recipient) => recipient.isDefault)?.email ?? ''
  store.recordAudit(
    actor?.id ?? null,
    'kindle.recipient_removed',
    `${removed.email}${removed.isDefault && next ? ` (default moved to ${next})` : ''}`
  )
  console.log(`[discovarr] book email recipient removed: ${removed.email}`)
  return saved
}

export function setDefaultBookRecipient(email, actor) {
  const wanted = String(email ?? '')
    .trim()
    .toLowerCase()
  const list = storedRecipients()
  if (!list.some((recipient) => recipient.email === wanted)) {
    throw new HttpError(404, 'That email address is not in the list')
  }

  for (const recipient of list) recipient.isDefault = recipient.email === wanted
  const saved = saveRecipients(list)
  store.recordAudit(actor?.id ?? null, 'kindle.recipient_default', wanted)
  console.log(`[discovarr] book email default recipient: ${wanted}`)
  return saved
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

function fileFormat(file) {
  const raw = String(file?.format ?? file?.file_format ?? file?.fileFormat ?? file?.fileType ?? '')
    .toLowerCase()
    .replace(/^\./, '')
  if (raw) return raw
  return extname(String(file?.path ?? file?.file ?? file?.filename ?? ''))
    .toLowerCase()
    .replace(/^\./, '')
}

/** The ebook file Kindle can take: EPUB first, then PDF and the other documents. */
function chooseEbookFile(book, source = 'Shelfarr') {
  const files = Array.isArray(book?.files)
    ? book.files
    : book?.file
      ? [book.file]
      : []
  if (files.length === 0) {
    throw new Error(`${source} has no ebook file for this book`)
  }

  const candidates = files.map((file) => ({ file, format: fileFormat(file) }))
  const supported = candidates
    .filter((candidate) => KINDLE_FORMATS.includes(candidate.format))
    .sort((left, right) => KINDLE_FORMATS.indexOf(left.format) - KINDLE_FORMATS.indexOf(right.format))

  if (supported.length === 0) {
    const held = [...new Set(candidates.map((candidate) => String(candidate.format || 'unknown').toUpperCase()))]
    throw new Error(`Kindle accepts EPUB and PDF files; ${source} holds ${held.join(', ')}`)
  }
  return supported[0]
}

function attachmentFilename(title, format) {
  const base =
    String(title ?? 'book')
      .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'book'
  return `${base}.${format}`
}

function sizeLabel(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

function smtpSettings() {
  const appName = store.getSetting('app.name') || 'Discovarr'
  return {
    appName,
    host: store.getSetting('smtp.host'),
    port: store.getSetting('smtp.port'),
    security: store.getSetting('smtp.security'),
    user: store.getSetting('smtp.user'),
    password: store.getSetting('smtp.password'),
    from: store.getSetting('smtp.from'),
    fromName: store.getSetting('smtp.fromName') || appName,
  }
}

function smtpMissing() {
  const mail = smtpSettings()
  return !String(mail.host ?? '').trim() || !String(mail.from ?? '').trim()
}

function insideFolder(folder, candidate) {
  const rel = relative(folder, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** The local path for a file Readarr reports, mapped through Book folder when set. */
function resolveReadarrPath(filePath, book) {
  const raw = String(filePath ?? '').trim()
  if (!raw) throw new Error('Readarr did not report a file path for this book')

  const direct = isAbsolute(raw) ? resolve(raw) : null
  const localFolder = String(store.getSetting('books.email.folder') ?? '').trim()
  const candidates = []

  if (localFolder) {
    const folder = resolve(localFolder)
    if (isAbsolute(raw)) {
      const roots = [book?.rootFolderPath, book?.author?.rootFolderPath, serviceSummary('readarr').rootFolder]
        .filter(Boolean)
        .map(String)
      for (const root of roots) {
        const rel = relative(resolve(root), resolve(raw))
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) candidates.push(join(folder, rel))
      }
      candidates.push(join(folder, basename(raw)))
    } else {
      candidates.push(join(folder, raw))
    }
  }
  if (direct) candidates.push(direct)

  const readable = [...new Set(candidates)].filter((candidate) => {
    try {
      return existsSync(candidate) && statSync(candidate).isFile()
    } catch {
      return false
    }
  })

  if (!readable.length) {
    throw new Error(
      'Discovarr cannot read the ebook file on disk. Set Book folder in Settings → Books to the folder Discovarr can read.'
    )
  }

  if (localFolder) {
    const folder = resolve(localFolder)
    const mapped = readable.find((candidate) => insideFolder(folder, resolve(candidate)))
    if (mapped) return mapped
  }
  return readable[0]
}

async function readShelfarrEbook(media) {
  const book = await findShelfarrBook(media)
  if (!book) throw new Error(`Shelfarr does not have an available file for “${media.title}”`)

  const { file, format } = chooseEbookFile(book, 'Shelfarr')
  const bookId = Number(book.id) || Number(media.externalId)
  const download = await downloadShelfarrBookFile(bookId, file?.id ?? file?.file_id ?? null)
  if (download.buffer.length > MAX_ATTACHMENT_BYTES) {
    throw new Error('The ebook file is larger than 50 MB, which is Kindle’s mail limit')
  }
  return {
    buffer: download.buffer,
    format,
    contentType: MIME_TYPES[format] ?? download.contentType,
  }
}

async function readReadarrEbook(media) {
  const found = await findReadarrBook(media)
  if (!found) throw new Error(`Readarr does not hold “${media.title}”`)
  if (!found.files.length) throw new Error(`Readarr has no ebook file for “${media.title}” yet`)

  const { file, format } = chooseEbookFile({ files: found.files }, 'Readarr')
  const filePath = resolveReadarrPath(file?.path ?? file?.file ?? file?.filename, found.book)
  const stats = statSync(filePath)
  if (stats.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('The ebook file is larger than 50 MB, which is Kindle’s mail limit')
  }
  const buffer = readFileSync(filePath)
  if (!buffer.length) throw new Error('The ebook file on disk is empty')
  return { buffer, format, contentType: MIME_TYPES[format] ?? 'application/octet-stream' }
}

async function readEbookFile(media) {
  const shelfarr = shelfarrSendingReady()
  const readarr = readarrSendingReady()
  if (!shelfarr && !readarr) {
    throw new Error('Connect Readarr or Shelfarr in Settings → Integrations so Discovarr can read the ebook file')
  }

  let firstError = null
  if (shelfarr) {
    try {
      return await readShelfarrEbook(media)
    } catch (error) {
      if (!readarr) throw error
      firstError = error
    }
  }
  if (readarr) {
    try {
      return await readReadarrEbook(media)
    } catch (error) {
      if (!firstError) throw error
      throw new Error(`${firstError.message}. ${error.message}`)
    }
  }
  throw firstError ?? new Error('No ebook source is ready')
}

async function deliverBook({ sendId, media, user, recipient }) {
  try {
    const ebook = await readEbookFile(media)
    const filename = attachmentFilename(media.title, ebook.format)
    store.updateKindleSend(sendId, {
      filename,
      size: ebook.buffer.length,
      format: ebook.format,
    })

    const mail = smtpSettings()
    const text = `Attached is “${media.title}”${media.author ? ` by ${media.author}` : ''}.\n\nSent from ${mail.appName} to ${recipient.email}.`

    await sendMail(
      {
        host: mail.host,
        port: mail.port,
        security: mail.security,
        user: mail.user,
        password: mail.password,
        from: mail.from,
        fromName: mail.fromName,
        to: recipient.email,
        subject: `${mail.appName}: ${media.title}`,
        text,
        attachments: [
          {
            filename,
            content: ebook.buffer,
            contentType: ebook.contentType,
          },
        ],
      },
      {
        timeoutMs: 30_000,
        tlsOptions: { rejectUnauthorized: store.getSetting('smtp.verifyTls') !== 'false' },
      }
    )

    const size = sizeLabel(ebook.buffer.length)
    store.updateKindleSend(sendId, {
      status: 'sent',
      filename,
      size: ebook.buffer.length,
      format: ebook.format,
      error: '',
    })
    store.recordAudit(
      user?.id ?? null,
      'kindle.sent',
      `“${media.title}” → ${recipient.email} (${filename}, ${size})`
    )
    console.log(`[discovarr] book email sent: “${media.title}” → ${recipient.email} (${filename}, ${size})`)
    store.createNotification({
      userId: user.id,
      kind: 'kindle-sent',
      title: `“${media.title}” sent to ${recipient.email}`,
      body: `${filename} was emailed as an attachment.`,
      href: `/media/${media.id}`,
    })
    return { ok: true }
  } catch (error) {
    const message = error?.message || 'Unknown error'
    store.updateKindleSend(sendId, { status: 'failed', error: message })
    store.recordAudit(user?.id ?? null, 'kindle.failed', `“${media.title}” → ${recipient.email}: ${message}`)
    console.warn(`[discovarr] book email failed: “${media.title}” → ${recipient.email}: ${message}`)
    store.createNotification({
      userId: user.id,
      kind: 'kindle-failed',
      title: `Could not send “${media.title}” to ${recipient.email}`,
      body: message,
      href: `/media/${media.id}`,
    })
    return { ok: false, error: message }
  }
}

function resolveSendRecipient(user, email, trusted = false) {
  const list = listBookRecipients(user)
  const raw = String(email ?? '').trim().toLowerCase()
  if (raw) {
    if (!EMAIL_PATTERN.test(raw)) throw new HttpError(400, 'Enter a valid email address')
    const found = list.find((recipient) => recipient.email === raw)
    if (found) return found
    if (trusted) return { email: raw, label: '', isDefault: false }
    if (user && user.role !== Role.ADMIN) {
      throw new HttpError(
        400,
        userKindleEmail(user)
          ? 'You can only send to your own Kindle email. Change it on your Account page.'
          : 'Add your Kindle email under Account first'
      )
    }
    throw new HttpError(400, 'Choose an email address from the list in Settings → Books')
  }
  const fallback = list.find((recipient) => recipient.isDefault) ?? list[0] ?? null
  if (!fallback) {
    throw new HttpError(
      400,
      user && user.role !== Role.ADMIN
        ? 'Add your Kindle email under Account first'
        : 'Add a Kindle email under Account, or an email address in Settings → Books first'
    )
  }
  return fallback
}

/**
 * Starts one Send to Kindle send. The pending state is written straight away
 * and the SMTP transfer runs in the background, then logs and notifies either
 * the sent or the failed result.
 */
export function queueBookEmail(mediaId, user, options = {}) {
  const opts = typeof options === 'string' ? { email: options } : options ?? {}
  if (!bookEmailEnabled()) {
    throw new HttpError(400, 'Turn on book emails in Settings → Books first')
  }

  const recipient = resolveSendRecipient(user, opts.email, opts.trusted === true)
  if (smtpMissing()) {
    throw new HttpError(400, 'Save a mail server host and sender address in Settings → Books first')
  }

  const media = store.getMedia(Number(mediaId))
  if (!media) throw new HttpError(404, 'Book not found')
  if (media.mediaType !== MediaType.BOOK) {
    throw new HttpError(400, 'Only ebooks can be sent to Kindle')
  }
  if (media.status !== MediaStatus.AVAILABLE) {
    throw new HttpError(400, 'This book is not available yet')
  }

  const key = `${media.id}:${recipient.email}`
  if (inFlight.has(key)) {
    throw new HttpError(409, 'This book is already being sent to that address')
  }
  inFlight.add(key)

  const send = store.createKindleSend({
    userId: user.id,
    mediaId: media.id,
    title: media.title,
    recipient: recipient.email,
  })
  store.recordAudit(user.id, 'kindle.pending', `“${media.title}” → ${recipient.email}`)
  console.log(`[discovarr] book email pending: “${media.title}” → ${recipient.email}`)
  store.createNotification({
    userId: user.id,
    kind: 'kindle-pending',
    title: `Sending “${media.title}” to ${recipient.email}`,
    body: 'The ebook is waiting to be emailed.',
    href: `/media/${media.id}`,
  })

  Promise.resolve()
    .then(() => deliverBook({ sendId: send.id, media, user, recipient }))
    .catch((error) => {
      // deliverBook handles its own failures; this only catches a surprise so
      // the background promise can never crash the process.
      store.updateKindleSend(send.id, { status: 'failed', error: error?.message || 'Unknown error' })
      console.warn(`[discovarr] book email task error: ${error?.message || error}`)
    })
    .finally(() => inFlight.delete(key))

  return { ok: true, pending: true, sendId: send.id, title: media.title, recipient: recipient.email }
}

/** Retries a failed send from Send history, keeping its book and address. */
export function retryBookEmail(sendId, actor) {
  const send = store.getKindleSend(Number(sendId))
  if (!send) throw new HttpError(404, 'Send not found')
  if (send.status !== 'failed') throw new HttpError(400, 'Only failed sends can be retried')
  if (!send.mediaId) throw new HttpError(400, 'That send has no book to retry')

  const result = queueBookEmail(send.mediaId, actor, { email: send.recipient, trusted: true })
  store.recordAudit(actor?.id ?? null, 'kindle.retry', `“${send.title}” → ${send.recipient} (send ${send.id})`)
  return result
}

/**
 * Sends a requested ebook to the default address as soon as the library sync
 * marks it available. Failures become a notification and a log line, never a
 * failed sync.
 */
export function autoSendBookToKindle(mediaId, userId) {
  if (store.getSetting('books.email.auto') !== 'true') return false
  if (!bookEmailEnabled() || !sendingReady()) return false

  const user = store.findUserById(userId)
  const media = store.getMedia(Number(mediaId))
  if (!user || !media || media.mediaType !== MediaType.BOOK) return false

  try {
    const result = queueBookEmail(media.id, user)
    store.recordAudit(userId, 'kindle.auto', `“${media.title}” → ${result.recipient}`)
    return true
  } catch (error) {
    const message = error?.message || 'Unknown error'
    store.recordAudit(userId, 'kindle.auto_failed', `“${media.title}”: ${message}`)
    console.warn(`[discovarr] automatic book email skipped: “${media.title}”: ${message}`)
    store.createNotification({
      userId,
      kind: 'kindle-failed',
      title: `Could not send “${media.title}” to Kindle automatically`,
      body: message,
      href: `/media/${media.id}`,
    })
    return false
  }
}

/** The latest send state for a book, so the button and poll can show it. */
export function kindleSendState(mediaId, user = null) {
  // A normal account sees only sends to its own address; the admin sees the
  // latest send for the book, whichever address it went to.
  const own = user && user.role !== Role.ADMIN ? userKindleEmail(user) : ''
  if (user && user.role !== Role.ADMIN && !own) {
    return {
      state: 'idle',
      label: 'Send to Kindle',
      recipient: '',
      error: '',
      filename: '',
      sendId: null,
      updatedAt: null,
    }
  }
  const send = store.latestKindleSendForMedia(Number(mediaId), own)
  if (!send) {
    return {
      state: 'idle',
      label: 'Send to Kindle',
      recipient: defaultBookRecipient(user)?.email ?? '',
      error: '',
      filename: '',
      sendId: null,
      updatedAt: null,
    }
  }
  const labels = { pending: 'Sending…', sent: 'Sent', failed: 'Failed' }
  return {
    state: send.status,
    label: labels[send.status] ?? 'Send to Kindle',
    recipient: send.recipient,
    error: send.error,
    filename: send.filename,
    sendId: send.id,
    updatedAt: send.updatedAt,
  }
}

/** Sends a small test message with the saved mail settings, for Settings → Books. */
export async function sendTestBookEmail(email, actor) {
  if (smtpMissing()) {
    throw new Error('Save a mail server host and sender address first')
  }

  const target = String(email ?? '').trim().toLowerCase() || defaultBookRecipient(actor)?.email || ''
  if (!target) throw new Error('Add a Kindle email address first')
  if (!EMAIL_PATTERN.test(target)) throw new Error('That email address is not valid')

  const mail = smtpSettings()
  const result = await sendMail(
    {
      host: mail.host,
      port: mail.port,
      security: mail.security,
      user: mail.user,
      password: mail.password,
      from: mail.from,
      fromName: mail.fromName,
      to: target,
      subject: `${mail.appName}: test message`,
      text: `This is a test message from ${mail.appName}. If you are reading it, book emails work.`,
    },
    { tlsOptions: { rejectUnauthorized: store.getSetting('smtp.verifyTls') !== 'false' } }
  )

  const how = result.security === 'ssl' ? 'implicit TLS' : result.security === 'starttls' ? 'STARTTLS' : 'plaintext'
  const crypto = result.protocol ? ` ${result.protocol}${result.cipher ? ` / ${result.cipher}` : ''}` : ''
  const auth = result.auth ? `, AUTH ${result.auth}` : ', no authentication'
  const detail = `Test message sent to ${target} via ${how}${crypto}${auth}`

  store.recordAudit(actor?.id ?? null, 'kindle.test', target)
  console.log(`[discovarr] book email test: ${detail}`)
  return { ok: true, detail }
}
