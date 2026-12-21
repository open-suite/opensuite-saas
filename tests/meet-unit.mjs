// Unit checks for web/src/lib/call-grid.js. Needs no browser:
//
//   node --test tests/meet-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { columns } from '../web/src/lib/call-grid.js'

const phone = [362, 610] // an upright phone's stage
const laptop = [1400, 780]

test('two people stack on an upright phone and sit side by side on a computer', () => {
  assert.equal(columns(2, ...phone), 1)
  assert.equal(columns(2, ...laptop), 2)
  assert.equal(columns(2, 780, 300), 2) // a phone on its side
})

test('a tall stage keeps three in a column and makes a square of four', () => {
  assert.equal(columns(3, ...phone), 1)
  assert.equal(columns(4, ...phone), 2)
})

test('a wide stage makes two by two of four and three across of six', () => {
  assert.equal(columns(4, ...laptop), 2)
  assert.equal(columns(6, ...laptop), 3)
})

test('one person, or a stage not measured yet', () => {
  assert.equal(columns(1, ...phone), 1)
  assert.equal(columns(2, 0, 0), 2)
})
