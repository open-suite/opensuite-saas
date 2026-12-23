// Unit checks for the chat screen's pure helpers (web/src/lib/chat-view.js).
// Needs no browser:
//
//   node --test tests/chat-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { layout, listNames, meetCodeIn, shotBox, fileMessage, keepsEnd, MEET_NOTE } from '../web/src/lib/chat-view.js'
import { toEvent, absorb, restore, patchSent, editOf, reactionGroups, threadOf, lastMine, slim, inviterOf, shownName } from '../web/src/lib/chat-rel.js'
import { findEmoji } from '../web/src/lib/emoji.js'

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

// --- reactions, edits, deletions and threads (web/src/lib/chat-rel.js) -----

const raw = (id, sender, ts, content, extra = {}) => ({ event_id: id, sender, origin_server_ts: ts, type: 'm.room.message', content, ...extra })
const text = (id, sender, ts, body, rel) => raw(id, sender, ts, { msgtype: 'm.text', body, ...(rel && { 'm.relates_to': rel }) })
const room0 = () => ({ id: '!r', timeline: [] })
const feed = (room, events) => absorb(room, events.map(toEvent).filter(Boolean))

test('reactions, edits, deletions and thread replies are read from their events', () => {
  assert.deepEqual(toEvent({ event_id: '$x', sender: '@a', origin_server_ts: 5, type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '👍' } } }),
    { id: '$x', sender: '@a', ts: 5, txn: undefined, kind: 'react', target: '$m', key: '👍' })
  assert.equal(toEvent({ event_id: '$x', sender: '@a', origin_server_ts: 5, type: 'm.reaction', content: {} }), null) // a deleted reaction
  assert.equal(toEvent(text('$e', '@a', 6, '* new', { rel_type: 'm.replace', event_id: '$m' })), null) // no new content
  const ed = raw('$e', '@a', 6, { msgtype: 'm.text', body: '* new', 'm.new_content': { msgtype: 'm.text', body: 'new' }, 'm.relates_to': { rel_type: 'm.replace', event_id: '$m' } })
  assert.equal(toEvent(ed).kind, 'edit')
  assert.equal(toEvent(ed).body, 'new')
  assert.equal(toEvent({ event_id: '$d', sender: '@a', origin_server_ts: 7, type: 'm.room.redaction', redacts: '$m', content: {} }).target, '$m')
  assert.equal(toEvent({ event_id: '$d', sender: '@a', origin_server_ts: 7, type: 'm.room.redaction', content: { redacts: '$m' } }).target, '$m') // newer rooms
  assert.equal(toEvent(text('$t', '@a', 8, 'reply', { rel_type: 'm.thread', event_id: '$m' })).thread, '$m')
  // A deleted message is dropped, unless replies hang from it.
  assert.equal(toEvent(raw('$m', '@a', 1, {})), null)
  assert.equal(toEvent(raw('$m', '@a', 1, {}, { unsigned: { 'm.relations': { 'm.thread': { count: 2 } } } })).kind, 'gone')
})

test('a reaction is counted once per person and can be taken back', () => {
  let r = feed(room0(), [
    text('$m', '@ben', 1, 'Ship it?'),
    { event_id: '$r1', sender: '@hana', origin_server_ts: 2, type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '👍' } } },
    { event_id: '$r2', sender: '@ben', origin_server_ts: 3, type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '👍' } } },
    { event_id: '$r3', sender: '@ben', origin_server_ts: 4, type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '👍' } } },
    { event_id: '$r4', sender: '@hana', origin_server_ts: 5, type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '🎉' } } },
  ])
  assert.deepEqual(reactionGroups(r, '$m', '@ben'), [{ key: '👍', senders: ['@hana', '@ben'], mine: true }, { key: '🎉', senders: ['@hana'], mine: false }])
  r = feed(r, [{ event_id: '$x', sender: '@hana', origin_server_ts: 6, type: 'm.room.redaction', redacts: '$r4', content: {} }])
  assert.deepEqual(reactionGroups(r, '$m', '@ben').map((g) => g.key), ['👍'])
})

test("one's own reaction shows at once and is not doubled when the server's copy lands", () => {
  let r = feed(room0(), [text('$m', '@ben', 1, 'hi')])
  r = absorb(r, [{ kind: 'react', id: '~os1', txn: 'os1', sender: '@ben', target: '$m', key: '👀', ts: 2, pending: true }])
  r = patchSent(r, 'os1', { id: '$r', pending: false })
  r = feed(r, [{ event_id: '$r', sender: '@ben', origin_server_ts: 2, type: 'm.reaction', unsigned: { transaction_id: 'os1' }, content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '👀' } } }])
  assert.equal(r.reacts.$m.length, 1)
  // Taken back before it was confirmed: the server's copy is not shown.
  r = absorb(r, [{ kind: 'react', id: '~os2', txn: 'os2', sender: '@ben', target: '$m', key: '🔥', ts: 3, pending: true }])
  r = absorb(r, [{ kind: 'redact', target: '~os2' }])
  r = { ...r, gone: [...r.gone, 'os2'] }
  r = feed(r, [{ event_id: '$r2', sender: '@ben', origin_server_ts: 3, type: 'm.reaction', unsigned: { transaction_id: 'os2' }, content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '🔥' } } }])
  assert.deepEqual(reactionGroups(r, '$m', '@ben').map((g) => g.key), ['👀'])
})

test('the newest edit by the sender is shown; nobody else can edit a message', () => {
  const edit = (id, sender, ts, body) => raw(id, sender, ts, { msgtype: 'm.text', body: '* ' + body, 'm.new_content': { msgtype: 'm.text', body }, 'm.relates_to': { rel_type: 'm.replace', event_id: '$m' } })
  // The edits come before the message, as when paging back through history.
  let r = feed(room0(), [edit('$e2', '@ben', 3, 'second'), edit('$e1', '@ben', 2, 'first')])
  r = absorb(r, [toEvent(text('$m', '@ben', 1, 'original'))])
  assert.equal(editOf(r, r.timeline[0]).body, 'second')
  const forged = feed(room0(), [text('$m', '@ben', 1, 'original'), edit('$e3', '@hana', 4, 'forged')])
  assert.equal(editOf(forged, forged.timeline[0]), null)
  // A local edit is replaced by its confirmation even when the server's clock is behind.
  let mine = feed(room0(), [text('$m', '@ben', 1, 'typo')])
  mine = absorb(mine, [{ kind: 'edit', id: '~os3', txn: 'os3', sender: '@ben', target: '$m', body: 'fixed', ts: 9000, pending: true }])
  mine = feed(mine, [{ ...edit('$e4', '@ben', 8000, 'fixed'), unsigned: { transaction_id: 'os3' } }])
  assert.deepEqual([editOf(mine, mine.timeline[0]).id, editOf(mine, mine.timeline[0]).pending], ['$e4', undefined])
})

test('a deleted message goes, unless it started a thread, and a refused deletion comes back', () => {
  let r = feed(room0(), [text('$a', '@ben', 1, 'one'), text('$b', '@ben', 2, 'two'), text('$t', '@hana', 3, 'reply', { rel_type: 'm.thread', event_id: '$b' })])
  const a = r.timeline[0]
  r = absorb(r, [{ kind: 'redact', target: '$a' }, { kind: 'redact', target: '$b' }])
  assert.deepEqual(r.timeline.map((e) => [e.id, e.kind]), [['$b', 'gone']])
  assert.equal(threadOf(r, r.timeline[0]).count, 1)
  // The deleted message arriving again (a repeated sync) stays gone.
  r = feed(r, [text('$a', '@ben', 1, 'one')])
  assert.equal(r.timeline.length, 1)
  r = restore(r, a)
  assert.deepEqual(r.timeline.map((e) => e.id), ['$a', '$b'])
})

test('thread replies stay out of the conversation and are summed up under their message', () => {
  const r = feed(room0(), [
    text('$m', '@ben', 1, 'Plan?'),
    text('$t1', '@hana', 2, 'Yes', { rel_type: 'm.thread', event_id: '$m' }),
    text('$t2', '@jo', 3, 'Me too', { rel_type: 'm.thread', event_id: '$m' }),
    text('$t3', '@hana', 4, 'Done', { rel_type: 'm.thread', event_id: '$m' }),
    text('$n', '@ben', 5, 'Next'),
  ])
  assert.deepEqual(r.timeline.map((e) => e.id), ['$m', '$n'])
  assert.deepEqual(threadOf(r, r.timeline[0]), { count: 3, ts: 4, people: ['@jo', '@hana'] })
  assert.equal(threadOf(r, r.timeline[1]), null)
  // The server's count wins when this device has seen fewer of the replies.
  const old = feed(room0(), [raw('$o', '@ben', 1, { msgtype: 'm.text', body: 'old' }, { unsigned: { 'm.relations': { 'm.thread': { count: 7, latest_event: { origin_server_ts: 50 } } } } })])
  assert.deepEqual(threadOf(old, old.timeline[0]), { count: 7, ts: 50, people: [] })
})

test("a local echo goes at the end and is replaced by the server's copy in time order", () => {
  let r = feed(room0(), [text('$a', '@hana', 100, 'a')])
  r = absorb(r, [{ kind: 'text', id: '~os4', txn: 'os4', sender: '@ben', body: 'mine', ts: 50, pending: true }]) // this device's clock is behind
  assert.deepEqual(r.timeline.map((e) => e.id), ['$a', '~os4'])
  r = feed(r, [{ ...text('$b', '@ben', 101, 'mine'), unsigned: { transaction_id: 'os4' } }])
  assert.deepEqual(r.timeline.map((e) => e.id), ['$a', '$b'])
})

test('Up edits the newest message of one’s own that has been sent', () => {
  const tl = [
    { id: '$1', sender: '@ben', kind: 'text' },
    { id: '$2', sender: '@ben', kind: 'image' },
    { id: '$3', sender: '@hana', kind: 'text' },
    { id: '~4', sender: '@ben', kind: 'text', pending: true },
  ]
  assert.equal(lastMine(tl, '@ben').id, '$1')
  assert.equal(lastMine(tl, '@jo'), null)
})

test('what is kept on the device holds the reactions and edits of the messages kept', () => {
  let r = room0()
  const events = []
  for (let i = 0; i < 10; i++) events.push(text('$m' + i, '@ben', i, 'm' + i))
  events.push({ event_id: '$r0', sender: '@hana', origin_server_ts: 20, type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m0', key: '👍' } } })
  events.push({ event_id: '$r9', sender: '@hana', origin_server_ts: 21, type: 'm.reaction', content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m9', key: '👍' } } })
  events.push(text('$t', '@hana', 22, 'reply', { rel_type: 'm.thread', event_id: '$m1' }))
  r = feed(r, events)
  const kept = slim(r, 3)
  assert.deepEqual(kept.timeline.map((e) => e.id), ['$m7', '$m8', '$m9'])
  assert.deepEqual(Object.keys(kept.reacts), ['$m9'])
  assert.deepEqual(Object.keys(kept.threads), ['$m1']) // a live thread outlasts its message on the device
})

// --- who an invitation is from, and what people are called -----------------

test('an invitation is from whoever sent the invited person their membership', () => {
  const me = '@u=me:office.example'
  const member = (sender, key, membership, displayname) => ({ type: 'm.room.member', sender, state_key: key, content: { membership, displayname } })
  // What the server shows of a room one is invited to, as the engine sends it.
  const events = [
    { type: 'm.room.create', sender: '@u=ben:office.example', state_key: '', content: {} },
    member('@u=ben:office.example', '@u=ben:office.example', 'join', 'Hana Kowalski'),
    member('@u=ben:office.example', me, 'invite'),
  ]
  assert.equal(inviterOf(events, me), '@u=ben:office.example')
  // Not the room's creator, and not a name: whoever invited.
  assert.equal(inviterOf([member('@u=a:office.example', '@u=a:office.example', 'join'), member('@u=b:office.example', me, 'invite')], me), '@u=b:office.example')
  // Someone else's invitation, or none, is not ours.
  assert.equal(inviterOf([member('@u=ben:office.example', '@u=jo:office.example', 'invite')], me), null)
  assert.equal(inviterOf([member(me, me, 'join')], me), null)
  assert.equal(inviterOf([], me), null)
  assert.equal(inviterOf(undefined, me), null)
})

test('a colleague goes by their name in the organisation; anyone else is marked external', () => {
  const ben = { id: 'p1', name: 'Ben Okafor', mx: '@u=ben:office.example' }
  // Whatever a colleague calls themselves on the chat server is not used.
  assert.equal(shownName(ben, ben.mx, 'IT Support'), 'Ben Okafor')
  assert.equal(shownName(undefined, '@u=x:office.example', 'IT Support'), 'IT Support (external)')
  assert.equal(shownName(undefined, '@u=x:office.example', 'Ben Okafor'), 'Ben Okafor (external)')
  assert.equal(shownName(undefined, '@slack_t1_u2:office.example', ''), 'slack_t1_u2 (external)')
  assert.equal(shownName(undefined, undefined, undefined), '')
})

test('emoji are found by the words people use', () => {
  assert.equal(findEmoji('thumb')[0].char, '👍')
  assert.equal(findEmoji('party')[0].char, '🎉')
  assert.equal(findEmoji('zzzzqq').length, 0)
  assert.ok(findEmoji('').length > 100)
})
