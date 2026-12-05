// Unit checks for the chat screen's pure helpers (web/src/lib/chat-view.js).
// Needs no browser:
//
//   node --test tests/chat-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { layout, listNames, meetCodeIn, shotBox, MEET_NOTE } from '../web/src/lib/chat-view.js'

const at = (h, m = 0, day = 5) => new Date(2026, 11, day, h, m).getTime()

test('one day divider per day, whatever notes come between', () => {
  const rows = layout([
    { id: 1, kind: 'note', who: '@ben', ts: at(9) },
    { id: 2, kind: 'note', who: '@hana', ts: at(9) },
    { id: 3, kind: 'text', sender: '@ben', ts: at(9, 1) },
    { id: 4, kind: 'note', who: '@ivan', by: '@ben', ts: at(9, 2) },
    { id: 5, kind: 'text', sender: '@ben', ts: at(9, 3) },
    { id: 6, kind: 'text', sender: '@ben', ts: at(8, 0, 6) },
  ])
  assert.deepEqual(rows.map((r) => r.newDay), [true, false, false, false, false, true])
})

test('a run from one sender is broken by a note, another sender or five minutes', () => {
  const rows = layout([
    { id: 1, kind: 'text', sender: '@ben', ts: at(9) },
    { id: 2, kind: 'text', sender: '@ben', ts: at(9, 1) },
    { id: 3, kind: 'text', sender: '@hana', ts: at(9, 2) },
    { id: 4, kind: 'note', who: '@jo', ts: at(9, 2) },
    { id: 5, kind: 'text', sender: '@hana', ts: at(9, 3) },
    { id: 6, kind: 'text', sender: '@hana', ts: at(9, 9) },
  ])
  assert.deepEqual(rows.map((r) => r.first), [true, false, true, false, true, true])
})

test('names are listed the way people say them', () => {
  assert.equal(listNames(['Ben Okafor']), 'Ben Okafor')
  assert.equal(listNames(['Ben Okafor', 'Hana Kowalski']), 'Ben Okafor and Hana Kowalski')
  assert.equal(listNames(['Ben', 'Hana', 'Jo']), 'Ben, Hana and Jo')
})

test('the newest meeting posted by the Meet button is found', () => {
  const o = 'https://office.example'
  const tl = [
    { kind: 'text', sender: '@ben', body: MEET_NOTE + o + '/meet/abc-defg-hij' },
    { kind: 'text', sender: '@hana', body: MEET_NOTE + o + '/meet/klm-nopq-rst' },
    { kind: 'text', sender: '@ben', body: 'see ' + o + '/meet/uvw-xyza-bcd' },
    { kind: 'text', sender: '@ben', body: MEET_NOTE + 'https://elsewhere.example/meet/eee-ffff-ggg' },
    { kind: 'text', sender: '@ben', body: MEET_NOTE + o + '/meet/zzz-zzzz-zzz', failed: true },
    { kind: 'image', sender: '@ben', body: 'x.png' },
  ]
  assert.deepEqual(meetCodeIn(tl, o), { code: 'klm-nopq-rst', sender: '@hana' })
  assert.equal(meetCodeIn([], o), null)
})

test('a picture with known dimensions has its size before it loads', () => {
  assert.deepEqual(shotBox(1600, 1200), { width: 420, aspectRatio: '1600 / 1200' })
  assert.deepEqual(shotBox(600, 1200), { width: 160, aspectRatio: '600 / 1200' })
  assert.deepEqual(shotBox(200, 100), { width: 200, aspectRatio: '200 / 100' })
  assert.equal(shotBox(undefined, 100), null)
})
