// Unit checks for web/src/lib/util.js. Needs no browser:
//
//   node --test tests/util-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { initials } from '../web/src/lib/util.js'

test('initials come from the first and last words that start with a letter or digit', () => {
  assert.equal(initials('Ivan Petrov (FOH)'), 'IP')
  assert.equal(initials('Ivan Petrov'), 'IP')
  assert.equal(initials('ada'), 'A')
  assert.equal(initials('Émile - Zola'), 'ÉZ')
  assert.equal(initials('  '), '?')
  assert.equal(initials('(-)'), '?')
})
