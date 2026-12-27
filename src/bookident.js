/**
 * Book identifiers pasted into the search box: ISBN-10, ISBN-13 and Amazon's
 * ASIN. A camel-case check digit is accepted in either case.
 */

function isbn10Check(digits) {
  if (!/^\d{9}[\dX]$/i.test(digits)) return false
  let sum = 0
  for (let index = 0; index < 10; index += 1) {
    const value = digits[index].toUpperCase() === 'X' ? 10 : Number(digits[index])
    sum += value * (10 - index)
  }
  return sum % 11 === 0
}

function isbn13Check(digits) {
  if (!/^\d{13}$/.test(digits)) return false
  let sum = 0
  for (let index = 0; index < 13; index += 1) {
    sum += Number(digits[index]) * (index % 2 === 0 ? 1 : 3)
  }
  return sum % 10 === 0
}

/** Returns { kind: 'isbn10' | 'isbn13' | 'asin', value } or null. */
export function parseBookIdentifier(raw) {
  let value = String(raw ?? '').trim()
  if (!value) return null

  // Drop a label such as "ISBN 978...", "ISBN-13: ..." or "ASIN: B0...".
  const labelled = value.replace(/^(?:isbn(?:\s*[-:]?\s*(?:10|13))?|asin)\s*[:#-]?\s*/i, '').trim()
  if (labelled) value = labelled

  const compact = value.replace(/[\s-]+/g, '').toUpperCase()
  if (isbn13Check(compact)) return { kind: 'isbn13', value: compact }
  if (isbn10Check(compact)) return { kind: 'isbn10', value: compact }
  // A Kindle ASIN is ten letters and digits, with at least one of each. A
  // word of ten letters is a title, not an ASIN.
  if (/^[A-Z0-9]{10}$/.test(compact) && /[A-Z]/.test(compact) && /\d/.test(compact)) {
    return { kind: 'asin', value: compact }
  }
  return null
}

/** ISBN-10 → ISBN-13, for catalogues that look up the 13 digit form only. */
export function isbn13From(value) {
  const compact = String(value ?? '').replace(/[\s-]+/g, '').toUpperCase()
  if (isbn13Check(compact)) return compact
  if (!isbn10Check(compact)) return null
  const body = `978${compact.slice(0, 9)}`
  let sum = 0
  for (let index = 0; index < 12; index += 1) {
    sum += Number(body[index]) * (index % 2 === 0 ? 1 : 3)
  }
  return `${body}${(10 - (sum % 10)) % 10}`
}

/** True when an identifier can be looked up by ISBN. */
export function isIsbnIdentifier(identifier) {
  return identifier?.kind === 'isbn10' || identifier?.kind === 'isbn13'
}
