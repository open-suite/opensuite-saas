// Unit checks for the chat screen's pure helpers (web/src/lib/chat-view.js).
// Needs no browser:
//
//   node --test tests/chat-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { layout, listNames, meetCodeIn, shotBox, fileMessage, keepsEnd, MEET_NOTE } from '../web/src/lib/chat-view.js'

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

test("a picture's echo has its final size from its first frame, and sends it", () => {
  const file = { name: 'special.png', type: 'image/png', size: 4876 }
  const { echo, content } = fileMessage(file, 'blob:x', { w: 640, h: 480 })
  assert.deepEqual(echo, { kind: 'image', body: 'special.png', size: 4876, local: 'blob:x', w: 640, h: 480 })
  assert.deepEqual(shotBox(echo.w, echo.h), { width: 420, aspectRatio: '640 / 480' })
  assert.deepEqual(content('mxc://s/1'), { msgtype: 'm.image', body: 'special.png', url: 'mxc://s/1', info: { mimetype: 'image/png', size: 4876, w: 640, h: 480 } })
})

test('a file the browser cannot show as a picture is sent as a file', () => {
  const { echo, content } = fileMessage({ name: 'scan.heic', type: 'image/heic', size: 9 }, 'blob:y', null)
  assert.equal(echo.kind, 'file')
  assert.equal(echo.w, undefined)
  assert.deepEqual(content('mxc://s/2'), { msgtype: 'm.file', body: 'scan.heic', url: 'mxc://s/2', info: { mimetype: 'image/heic', size: 9 } })
})

test('the timeline keeps its end when the reader is there, and always after they send', () => {
  const mine = { sender: '@ben', pending: true }
  assert.equal(keepsEnd(false, mine, '@ben'), true)
  assert.equal(keepsEnd(false, { sender: '@ben', pending: false }, '@ben'), false) // confirmed, or loaded from history
  assert.equal(keepsEnd(false, { sender: '@hana' }, '@ben'), false) // someone else wrote while the reader is up the page
  assert.equal(keepsEnd(true, { sender: '@hana' }, '@ben'), true)
  assert.equal(keepsEnd(false, undefined, '@ben'), false)
})
