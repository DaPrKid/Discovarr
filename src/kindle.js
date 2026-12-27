import { extname } from 'node:path'

import { MediaStatus, MediaType } from './constants.js'
import * as store from './db.js'
import { HttpError } from './http.js'
import { sendMail } from './mail.js'
import { downloadShelfarrBookFile, findShelfarrBook, serviceSummary } from './services.js'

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

/** True when a book page or card should show the Send to Kindle button. */
export function kindleButtonReady() {
  return bookEmailEnabled() && shelfarrSendingReady()
}

// ---------------------------------------------------------------------------
// Kindle email addresses
// ---------------------------------------------------------------------------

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

export function listBookRecipients() {
  return storedRecipients()
}

export function defaultBookRecipient() {
  const list = storedRecipients()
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
function chooseEbookFile(book) {
  const files = Array.isArray(book?.files)
    ? book.files
    : book?.file
      ? [book.file]
      : []
  if (files.length === 0) {
    throw new Error('Shelfarr has no ebook file for this book')
  }

  const candidates = files.map((file) => ({ file, format: fileFormat(file) }))
  const supported = candidates
    .filter((candidate) => KINDLE_FORMATS.includes(candidate.format))
    .sort((left, right) => KINDLE_FORMATS.indexOf(left.format) - KINDLE_FORMATS.indexOf(right.format))

  if (supported.length === 0) {
    const held = [...new Set(candidates.map((candidate) => String(candidate.format || 'unknown').toUpperCase()))]
    throw new Error(`Kindle accepts EPUB and PDF files; Shelfarr holds ${held.join(', ')}`)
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

async function deliverBook({ media, user, recipient }) {
  try {
    if (!shelfarrSendingReady()) {
      throw new Error('Connect Shelfarr in Settings → Integrations so Discovarr can fetch the ebook file')
    }

    const book = await findShelfarrBook(media)
    if (!book) throw new Error(`Shelfarr does not have an available file for “${media.title}”`)

    const { file, format } = chooseEbookFile(book)
    const bookId = Number(book.id) || Number(media.externalId)
    const download = await downloadShelfarrBookFile(bookId, file?.id ?? file?.file_id ?? null)
    if (download.buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new Error('The ebook file is larger than 50 MB, which is Kindle’s mail limit')
    }

    const filename = attachmentFilename(media.title, format)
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
            content: download.buffer,
            contentType: MIME_TYPES[format] ?? download.contentType,
          },
        ],
      },
      {
        timeoutMs: 30_000,
        tlsOptions: { rejectUnauthorized: store.getSetting('smtp.verifyTls') !== 'false' },
      }
    )

    const size = sizeLabel(download.buffer.length)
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

/**
 * Starts one Send to Kindle send. The pending state is written straight away
 * and the SMTP transfer runs in the background, then logs and notifies either
 * the sent or the failed result.
 */
export function queueBookEmail(mediaId, user) {
  if (!bookEmailEnabled()) {
    throw new HttpError(400, 'Turn on book emails in Settings → Books first')
  }

  const recipient = defaultBookRecipient()
  if (!recipient) {
    throw new HttpError(400, 'Add a Kindle email address in Settings → Books first')
  }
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
    .then(() => deliverBook({ media, user, recipient }))
    .catch((error) => {
      // deliverBook handles its own failures; this only catches a surprise so
      // the background promise can never crash the process.
      console.warn(`[discovarr] book email task error: ${error?.message || error}`)
    })
    .finally(() => inFlight.delete(key))

  return { ok: true, pending: true, title: media.title, recipient: recipient.email }
}

/** Sends a small test message with the saved mail settings, for Settings → Books. */
export async function sendTestBookEmail(email, actor) {
  if (smtpMissing()) {
    throw new Error('Save a mail server host and sender address first')
  }

  const target = String(email ?? '').trim().toLowerCase() || defaultBookRecipient()?.email || ''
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
