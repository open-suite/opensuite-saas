// Unit checks for web/src/lib/update.js. Needs no browser:
//
//   node --test tests/update-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { verdict } from '../web/src/lib/update.js'

test('a different build on the newest worker is an update', () => {
  assert.equal(verdict('aaa', 'bbb', true), 'newer')
})

test('after a rollback the newest worker has the page\'s own build again: nothing to offer', () => {
  assert.equal(verdict('aaa', 'aaa', true), 'current')
})

test('an older worker still in charge does not speak for the device', () => {
  assert.equal(verdict('bbb', 'aaa', false), 'ignore')
  assert.equal(verdict('bbb', 'bbb', false), 'ignore')
})

test('the development server has no version, and never offers one', () => {
  assert.equal(verdict(undefined, 'bbb', true), 'ignore')
  assert.equal(verdict('aaa', undefined, true), 'ignore')
})
