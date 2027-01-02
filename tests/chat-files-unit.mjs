// Unit checks for messages that carry files (partsOf and contentOf in
// web/src/lib/chat-rel.js, the labels in chat-view.js). Needs no browser:
//
//   node --test tests/chat-files-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import * as rel from '../web/src/lib/chat-rel.js'
import * as view from '../web/src/lib/chat-view.js'

const pic = (name, n, extra) => ({ kind: 'image', name, url: 'mxc://s/' + n, type: 'image/png', size: 10 + n, w: 640, h: 480, ...extra })
const doc = (name, n) => ({ kind: 'file', name, url: 'mxc://s/' + n, type: 'application/pdf', size: 10 + n })
const event = (content, id = '$m', ts = 1) => ({ event_id: id, sender: '@ben', origin_server_ts: ts, type: 'm.room.message', content })
const read = (content) => JSON.parse(JSON.stringify(rel.toEvent(event(JSON.parse(JSON.stringify(content))))))

test('one picture is an ordinary picture message, with the text as its caption', () => {
  const c = rel.contentOf('Look at this', [pic('a.png', 1)])
  assert.deepEqual(c, { msgtype: 'm.image', body: 'Look at this', filename: 'a.png', url: 'mxc://s/1', info: { mimetype: 'image/png', size: 11, w: 640, h: 480 } })
  const e = read(c)
  assert.deepEqual([e.kind, e.body, e.files], ['files', 'Look at this', [pic('a.png', 1)]])
  // Without text it is what was always sent: the name as the body.
  const bare = rel.contentOf('', [pic('a.png', 1)])
  assert.equal(bare.body, 'a.png')
  assert.equal(read(bare).body, '')
})

test('several files and a text are one event, in order', () => {
  const files = [pic('a.png', 1), pic('b.png', 2), doc('plan.pdf', 3)]
  const c = rel.contentOf('Before and after', files)
  assert.equal(c.msgtype, 'dm.filament.gallery')
  assert.equal(c.body, 'Before and after')
  assert.deepEqual(c.itemtypes.map((i) => [i.itemtype, i.body, i.url]), [['m.image', 'a.png', 'mxc://s/1'], ['m.image', 'b.png', 'mxc://s/2'], ['m.file', 'plan.pdf', 'mxc://s/3']])
  const e = read(c)
  assert.deepEqual([e.kind, e.body, e.files], ['files', 'Before and after', files])
  // Under the name it will have once it is in the standard, too.
  assert.equal(read({ ...c, msgtype: 'm.gallery' }).files.length, 3)
})

test('several files without text name themselves to an app that cannot show them', () => {
  const c = rel.contentOf('', [pic('a.png', 1), pic('b.png', 2)])
  assert.equal(c.body, 'a.png, b.png')
  assert.equal(read(c).body, '')
})

test('messages from before, and from other apps, are still read', () => {
  const old = read({ msgtype: 'm.image', body: 'old.png', url: 'mxc://s/9', info: { mimetype: 'image/png', size: 5, w: 10, h: 20 } })
  assert.deepEqual([old.kind, old.body, old.files[0].name, old.files[0].w], ['files', '', 'old.png', 10])
  assert.equal(read({ msgtype: 'm.video', body: 'clip.mp4', url: 'mxc://s/8' }).files[0].kind, 'file')
  assert.equal(read({ msgtype: 'm.text', body: 'hello' }).kind, 'text')
  // A gallery with nothing usable in it is its text; rubbish does not throw.
  assert.equal(read({ msgtype: 'm.gallery', body: 'hm', itemtypes: [null, { itemtype: 'm.text', body: 'x' }, { itemtype: 'm.image' }] }).kind, 'text')
  assert.equal(rel.toEvent(event({ msgtype: 'm.gallery', itemtypes: 'no' })), null)
})

test('editing the text keeps the files, and the text can be taken away', () => {
  const files = [pic('a.png', 1), pic('b.png', 2)]
  for (const list of [files, files.slice(0, 1)]) {
    for (const body of ['Fixed', '']) {
      const next = rel.contentOf(body, list)
      const ed = rel.toEvent(event({ ...next, body: '* ' + next.body, 'm.new_content': next, 'm.relates_to': { rel_type: 'm.replace', event_id: '$m' } }, '$e', 2))
      assert.deepEqual([ed.kind, ed.body], ['edit', body])
      const room = rel.absorb({ id: '!r', timeline: [] }, [rel.toEvent(event(rel.contentOf('Typo', list))), ed])
      assert.equal(rel.editOf(room, room.timeline[0]).body, body)
      assert.equal(room.timeline[0].files.length, list.length)
    }
  }
})

test('Up edits the text of a message with files, not one that has none', () => {
  const tl = [
    { id: '$1', sender: '@ben', kind: 'files', body: 'Look', files: [pic('a.png', 1)] },
    { id: '$2', sender: '@ben', kind: 'files', body: '', files: [pic('a.png', 1)] },
  ]
  assert.equal(rel.lastMine(tl, '@ben').id, '$1')
})

test('a message with files is summed up in a line', () => {
  const line = (body, files) => view.lineOf({ kind: 'files', body, files })
  assert.equal(line('', [pic('a.png', 1)]), 'Photo')
  assert.equal(line('', [pic('a.png', 1), pic('b.png', 2)]), '2 photos')
  assert.equal(line('', [doc('plan.pdf', 1)]), 'plan.pdf')
  assert.equal(line('', [pic('a.png', 1), doc('plan.pdf', 2)]), '2 files')
  assert.equal(line('Look', [pic('a.png', 1)]), 'Look')
  assert.equal(view.lineOf({ kind: 'text', body: 'hi' }), 'hi')
})

test('a paste with pictures gives files; a paste of cells or formatted text stays text', () => {
  const paste = (data, files) => ({ types: [...Object.keys(data), ...(files.length ? ['Files'] : [])], files, getData: (t) => data[t] || '' })
  const f = { name: 'image.png' }
  assert.deepEqual(view.pastedFiles(paste({}, [f])), [f]) // a screenshot
  assert.deepEqual(view.pastedFiles(paste({ 'text/html': '<img src="x">' }, [f])), [f]) // a picture copied from a page
  assert.deepEqual(view.pastedFiles(paste({ 'text/plain': 'a.png' }, [f])), [f]) // a file copied in a file manager
  assert.deepEqual(view.pastedFiles(paste({ 'text/plain': '1\t2', 'text/html': '<table>' }, [f])), []) // cells, with their picture
  assert.deepEqual(view.pastedFiles(paste({ 'text/plain': 'hi' }, [])), [])
})

test('only pictures the server has are fetched ahead, not those of an unsent message', () => {
  const pic = (url) => ({ kind: 'image', name: 'a.png', url })
  const timeline = [
    { kind: 'text', body: 'hello' },
    { kind: 'files', files: [pic('mxc://x/1'), { kind: 'file', name: 'a.pdf', url: 'mxc://x/2' }, pic('mxc://x/3')] },
    { kind: 'files', failed: true, files: [pic(undefined)] },
  ]
  assert.deepEqual(view.picturesIn(timeline), ['mxc://x/1', 'mxc://x/3'])
})
