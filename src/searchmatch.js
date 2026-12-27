/**
 * Search matching shared by the browser and the JSON API. A word in the
 * search box matches when it is part of a word in the text, or when it is a
 * close spelling of one. That lets "lemon snacket" find Lemony Snicket.
 */

const FILLER = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
])

/** The meaningful words a search asks for, ignoring filler words. */
export function searchTerms(query) {
  const words = String(query ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  const needed = words.filter((word) => word.length > 1 && !FILLER.has(word))
  return needed.length ? needed : words.filter((word) => word.length > 1)
}

/** Smallest number of single-letter changes between two words. */
export function editDistance(left, right, limit = 2) {
  const a = String(left ?? '')
  const b = String(right ?? '')
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > limit) return limit + 1

  const previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  const current = new Array(b.length + 1).fill(0)

  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i
    let rowMin = current[0]
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
      if (current[j] < rowMin) rowMin = current[j]
    }
    if (rowMin > limit) return limit + 1
    for (let j = 0; j <= b.length; j += 1) previous[j] = current[j]
  }

  return previous[b.length]
}

function termMatchesWord(term, word) {
  if (word.includes(term)) return true
  if (term.length < 3 || word.length < 3) return false
  const limit = term.length >= 3 ? 1 : 0
  return editDistance(term, word, limit) <= limit
}

/** True when one word from the search matches somewhere in the text. */
export function termMatchesText(term, text) {
  const wanted = String(term ?? '').toLowerCase()
  const haystack = String(text ?? '').toLowerCase()
  if (!wanted) return true
  if (haystack.includes(wanted)) return true
  const words = haystack.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return words.some((word) => termMatchesWord(wanted, word))
}

/** True when every meaningful word from the search matches the text. */
export function textMatchesQuery(text, query) {
  const terms = searchTerms(query)
  if (!terms.length) return true
  return terms.every((term) => termMatchesText(term, text))
}
