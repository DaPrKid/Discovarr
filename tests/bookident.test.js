import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isbn13From, parseBookIdentifier } from '../src/bookident.js'

test('ISBN-13 is found with or without separators and labels', () => {
  assert.deepEqual(parseBookIdentifier('978-0-441-17271-9'), { kind: 'isbn13', value: '9780441172719' })
  assert.deepEqual(parseBookIdentifier('ISBN 978 0 441 17271 9'), { kind: 'isbn13', value: '9780441172719' })
  assert.deepEqual(parseBookIdentifier('isbn13: 9780441172719'), { kind: 'isbn13', value: '9780441172719' })
})

test('ISBN-10 is found with a numeric or X check digit', () => {
  assert.deepEqual(parseBookIdentifier('0-441-17271-7'), { kind: 'isbn10', value: '0441172717' })
  assert.deepEqual(parseBookIdentifier('080442957X'), { kind: 'isbn10', value: '080442957X' })
  assert.deepEqual(parseBookIdentifier('isbn: 0-8044-2957-x'), { kind: 'isbn10', value: '080442957X' })
})

test('ASIN is found with a letter and a digit, bare or labelled', () => {
  assert.deepEqual(parseBookIdentifier('B003JTHWKU'), { kind: 'asin', value: 'B003JTHWKU' })
  assert.deepEqual(parseBookIdentifier('ASIN: b003jthwku'), { kind: 'asin', value: 'B003JTHWKU' })
  assert.deepEqual(parseBookIdentifier('asin#B0F1234567'), { kind: 'asin', value: 'B0F1234567' })
})

test('words and numbers with a broken checksum are not identifiers', () => {
  assert.equal(parseBookIdentifier('Dune'), null)
  assert.equal(parseBookIdentifier('ABCDEFGHIJ'), null)
  assert.equal(parseBookIdentifier('1234567890'), null)
  assert.equal(parseBookIdentifier('9780441172718'), null)
  assert.equal(parseBookIdentifier('0441172718'), null)
  assert.equal(parseBookIdentifier(''), null)
})

test('ISBN-10 converts to the ISBN-13 used by Google and Apple', () => {
  assert.equal(isbn13From('0-441-17271-7'), '9780441172719')
  assert.equal(isbn13From('9780441172719'), '9780441172719')
  assert.equal(isbn13From('0441172718'), null)
})
