// End-to-end check of the headless content engine (src/headless/): spawns
// the built engine, plays the server's part of the protocol and runs every
// op, including writes that must merge with a colleague's edit made at the
// same moment. Build first, then run from anywhere:
//   npm --prefix web run build && node web/scripts/check-headless.mjs
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as Y from 'yjs'
import JSZip from 'jszip'
import { initSync, Model } from '@ironcalc/wasm-xlsx'
import { getSchema } from '@tiptap/core'
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap'
import { formatExtensions } from '../src/apps/doc-format.js'
import { writeChart, chartsIn } from '../src/apps/sheet-charts.js'

initSync({ module: readFileSync(new URL('../node_modules/@ironcalc/wasm-xlsx/wasm_bg.wasm', import.meta.url)) })

const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'))
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

// --- the engine, and the server's side of the protocol ---------------------------

const t0 = performance.now()
const engine = spawn(process.execPath, [fileURLToPath(new URL('../dist-headless/engine.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'inherit'] })
const waiting = new Map()
const calls = []
const stored = new Map() // what the "store" call kept, by address
const linked = {} // the server's answers about other spreadsheets
const unaddressed = [] // answers to lines that were not requests
createInterface({ input: engine.stdout }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.call) {
    calls.push(msg.call)
    let reply = null
    if (msg.call === 'blob' && msg.args.src === '/api/blobs/pic1') reply = { data: PNG, mime: 'image/png', w: 1, h: 1 }
    if (msg.call.startsWith('link')) reply = linked[msg.call]?.(msg.args) ?? null
    if (msg.call === 'store') {
      const url = '/api/blobs/stored' + (stored.size + 1)
      stored.set(url, msg.args)
      reply = { url }
    }
    engine.stdin.write(JSON.stringify({ id: msg.id, reply }) + '\n')
    return
  }
  if (msg.id === null) return unaddressed.push(msg)
  waiting.get(msg.id)(msg)
  waiting.delete(msg.id)
})

let seq = 0
const timings = {}
let cold = null
function request(op, args) {
  const id = ++seq
  const start = performance.now()
  return new Promise((resolve) => {
    waiting.set(id, (msg) => {
      const ms = performance.now() - start
      cold ??= performance.now() - t0
      ;(timings[op] ||= []).push(ms)
      resolve(msg)
    })
    engine.stdin.write(JSON.stringify({ id, op, args }) + '\n')
  })
}
async function ok(op, args) {
  const r = await request(op, args)
  if (r.error) throw new Error(`${op}: ${r.error}`)
  return r.ok
}
async function fails(op, args, pattern) {
  const r = await request(op, args)
  assert.ok(r.error, `${op} should fail`)
  assert.match(r.error, pattern)
}

// A document's state as the server keeps it: a base and the log after it.
const empty = () => ({ base: '', updates: [] })
const plus = (state, ...updates) => ({ base: state.base, updates: [...state.updates, ...updates.filter(Boolean)] })
function ydocOf(state) {
  const d = new Y.Doc()
  if (state.base) Y.applyUpdate(d, unb64(state.base))
  for (const u of state.updates) Y.applyUpdate(d, unb64(u))
  return d
}
// edit makes a change as a browser would and returns its update.
function edit(state, fn) {
  const d = ydocOf(state)
  const made = []
  d.on('update', (u) => made.push(u))
  fn(d)
  d.destroy()
  return b64(Y.mergeUpdates(made))
}

// --- text documents ------------------------------------------------------------------

const rss = () => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(engine.pid)]).toString().trim()) / 1024
let doc = empty()
const blankDoc = await ok('doc.read', { state: doc })
assert.deepEqual([blankDoc.html, blankDoc.text, blankDoc.words], ['', '', 0])
const started = rss()
let w = await ok('doc.write', {
  state: doc, mode: 'replace',
  html: '<h1>Plan</h1><p>First we buy apples.</p><p style="text-align: center">Centred line</p><ul><li><p>one</p></li><li><p>two</p></li></ul>',
})
doc = plus(doc, w.update)
let r = await ok('doc.read', { state: doc })
assert.match(r.html, /<h1>Plan<\/h1>/)
assert.match(r.html, /<p style="text-align: center;?">Centred line<\/p>/)
assert.equal(r.text, 'Plan\nFirst we buy apples.\nCentred line\none\ntwo')
assert.equal(w.text, r.text)

const ada = { id: 'u-ada', name: 'Ada' }
const grace = { id: 'u-grace', name: 'Grace' }
const c = await ok('doc.comment', { state: doc, quote: 'apples', text: 'Which kind?', author: ada })
assert.equal(c.thread.quote, 'apples')
assert.deepEqual(c.thread.author, ada)
doc = plus(doc, c.update)
doc = plus(doc, (await ok('doc.reply', { state: doc, thread: c.thread.id, text: 'Green ones.', author: grace })).update)
doc = plus(doc, (await ok('doc.resolve', { state: doc, thread: c.thread.id, resolved: true, author: grace })).update)
let threads = (await ok('doc.comments', { state: doc })).threads
assert.equal(threads.length, 1)
assert.equal(threads[0].quote, 'apples')
assert.equal(threads[0].replies[0].text, 'Green ones.')
assert.deepEqual(threads[0].resolved && { id: threads[0].resolved.id, name: threads[0].resolved.name }, grace)
r = await ok('doc.read', { state: doc })
assert.doesNotMatch(r.html, /data-c=|class="cmt"/) // the reading form has no comment markup
await fails('doc.comment', { state: doc, quote: 'bananas', text: 'x', author: ada }, /does not contain/)
await fails('doc.reply', { state: doc, thread: 'nope', text: 'x', author: ada }, /No comment thread/)

// Writing back what was read changes nothing.
assert.equal((await ok('doc.write', { state: doc, mode: 'replace', html: r.html })).update, '')

// An edit inside the commented paragraph keeps the comment on its words.
const version1 = doc
w = await ok('doc.write', { state: doc, mode: 'replace', html: r.html.replace('First we buy apples.', 'First we buy ripe apples.') })
doc = plus(doc, w.update)
threads = (await ok('doc.comments', { state: doc })).threads
assert.equal(threads[0].quote, 'apples')

// Two edits made from the same state, one through the engine (the heading)
// and one in a browser (typing in the centred line), both survive in either
// order.
const browser = edit(doc, (d) => d.getXmlFragment('default').get(2).get(0).insert(0, 'Typed '))
const api = (await ok('doc.write', { state: doc, mode: 'replace', html: (await ok('doc.read', { state: doc })).html.replace('Plan', 'Plan v2') })).update
const one = (await ok('doc.read', { state: plus(doc, browser, api) })).text
const two = (await ok('doc.read', { state: plus(doc, api, browser) })).text
assert.equal(one, two)
assert.match(one, /^Plan v2\n/)
assert.match(one, /\nTyped Centred line\n/)
doc = plus(doc, browser, api)

doc = plus(doc, (await ok('doc.write', { state: doc, mode: 'append', html: '<p>The end.</p>' })).update)
doc = plus(doc, (await ok('doc.write', { state: doc, mode: 'prepend', html: '<p>Draft</p>' })).update)
r = await ok('doc.read', { state: doc })
assert.match(r.text, /^Draft\nPlan v2\n[^]*\nThe end\.$/)
assert.equal((await ok('doc.write', { state: doc, mode: 'append', html: '' })).update, '')

// Restoring a version is an edit back to its text.
const restored = await ok('doc.restore', { state: doc, version: version1, author: ada })
assert.equal(restored.text, (await ok('doc.read', { state: version1 })).text)
doc = plus(doc, restored.update)
assert.equal((await ok('doc.read', { state: doc })).text, restored.text)
assert.equal((await ok('doc.comments', { state: doc })).threads[0].quote, 'apples')

// Suggestions read as accepted, and survive a write that leaves them be.
const schema = getSchema(formatExtensions(null))
const sug = { id: 's1', by: 'u-grace', name: 'Grace', at: 1 }
const suggested = edit(empty(), (d) => prosemirrorJSONToYXmlFragment(schema, {
  type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Keep this ' }, { type: 'text', text: 'old', marks: [{ type: 'del', attrs: sug }] }, { type: 'text', text: 'new', marks: [{ type: 'ins', attrs: sug }] }, { type: 'text', text: ' word.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Second.' }] },
  ],
}, d.getXmlFragment('default')))
const sdoc = plus(empty(), suggested)
r = await ok('doc.read', { state: sdoc })
assert.equal(r.html, '<p>Keep this new word.</p><p>Second.</p>')
assert.equal(r.text, 'Keep this oldnew word.\nSecond.') // the search text has every word
w = await ok('doc.write', { state: sdoc, mode: 'replace', html: '<p>Keep this new word.</p><p>Second, changed.</p>' })
assert.match((await ok('doc.read', { state: plus(sdoc, w.update) })).text, /^Keep this oldnew word\.\nSecond, changed\.$/)

// --- spreadsheets ----------------------------------------------------------------------

let sheet = empty()
let s = await ok('sheet.write', { state: sheet, start: 'A1', values: [['Item', 'Qty'], ['Apples', 3], ['Pears', 4], ['Total', '=SUM(B2:B3)']] })
sheet = plus(sheet, s.update)
let sr = await ok('sheet.read', { state: sheet })
assert.equal(sr.range, 'A1:B4')
assert.deepEqual(sr.values, [['Item', 'Qty'], ['Apples', '3'], ['Pears', '4'], ['Total', '7']])
assert.equal(sr.formulas[3][1], '=SUM(B2:B3)')
assert.equal(sr.csv, 'Item,Qty\r\nApples,3\r\nPears,4\r\nTotal,7')
assert.deepEqual(sr.sheets, [{ name: 'Sheet1', index: 0, rows: 4, cols: 2 }])
assert.match(s.text, /Apples 3/)

// Another person's diff lands first; the engine's, made without it, still
// applies after it.
const theirs = new Model('Workbook', 'en', 'UTC', 'en')
for (const u of sheet.updates) theirs.applyExternalDiffs(unb64(u))
theirs.setUserInput(0, 2, 2, '10')
theirs.newSheet()
theirs.renameSheet(1, '_charts_x1')
theirs.hideSheet(1)
const other = b64(theirs.flushSendQueue())
theirs.free()
s = await ok('sheet.write', { state: sheet, start: 'D1', values: [['Note'], [null], ['=B4*2']] })
sheet = plus(sheet, other, s.update)
sr = await ok('sheet.read', { state: sheet, range: 'A1:D4' })
assert.deepEqual(sr.values.map((row) => row[1]), ['Qty', '10', '4', '14'])
assert.deepEqual(sr.values.map((row) => row[3]), ['Note', '', '28', ''])
assert.deepEqual(sr.sheets.map((x) => x.name), ['Sheet1']) // the hidden chart sheet stays hidden
await fails('sheet.read', { state: sheet, range: "'_charts_x1'!A1" }, /No sheet/)
await fails('sheet.read', { state: sheet, sheet: 'Nope' }, /No sheet "Nope"/)
await fails('sheet.write', { state: sheet, start: 'nowhere', values: [['x']] }, /start must be a cell/)

s = await ok('sheet.addSheet', { state: sheet, name: 'Budget' })
sheet = plus(sheet, s.update)
await fails('sheet.addSheet', { state: sheet, name: 'budget' }, /already a sheet/)
sheet = plus(sheet, (await ok('sheet.write', { state: sheet, sheet: 'Budget', start: 'B2', csv: 'Rent,1200\n"Food, drink",300' })).update)
sr = await ok('sheet.read', { state: sheet, sheet: 1 })
assert.equal(sr.sheet, 'Budget')
assert.equal(sr.range, 'A1:C3')
assert.deepEqual(sr.values[2], ['', 'Food, drink', '300'])
sheet = plus(sheet, (await ok('sheet.write', { state: sheet, sheet: 'Budget', clear: 'B2:C2' })).update)
assert.deepEqual((await ok('sheet.read', { state: sheet, sheet: 'Budget', range: 'B2:C3' })).values, [['', ''], ['Food, drink', '300']])
assert.equal((await ok('sheet.write', { state: sheet, start: 'A1', values: [[null]] })).update, '')

// Notes, pictures and page settings, each made and taken away.
{
  const pic = { op: 'addPicture', range: 'B2', url: '/api/blobs/' + 'a'.repeat(20), alt: 'Plan' }
  const e1 = await ok('sheet.ops', { state: sheet, ops: [{ op: 'note', range: 'A1', text: 'Check', author: 'Ada' }, pic, { op: 'pageSetup', orientation: 'landscape', fitToWidth: 1, fitToHeight: 0 }] })
  const with3 = plus(sheet, e1.update)
  const [one] = (await ok('sheet.setup', { state: with3 })).sheets
  assert.deepEqual(one.notes, [{ cell: 'A1', text: 'Check', author: 'Ada' }])
  assert.equal(one.pictures[0].alt, 'Plan')
  assert.equal(one.page.orientation, 'landscape')
  const e2 = await ok('sheet.ops', { state: with3, ops: [{ op: 'note', range: 'A1', text: '' }, { op: 'removePicture', id: one.pictures[0].id }] })
  const [none] = (await ok('sheet.setup', { state: plus(with3, e2.update) })).sheets
  assert.ok(!none.notes?.length && !none.pictures?.length)
  await fails('sheet.ops', { state: sheet, ops: [{ ...pic, url: 'https://example.com/a.png' }] }, /uploaded picture/)
}

// A sheet copied into another workbook and within its own, and the whole
// workbook folded into one snapshot for a copy of it.
{
  const other = plus({ base: (await ok('sheet.fromCsv', { csv: 'mine', name: 'Other' })).snapshot, updates: [] })
  const c1 = await ok('sheet.copySheet', { state: other, from: sheet, sheet: 'Budget' })
  assert.deepEqual([c1.name, c1.skipped], ['Budget', []])
  assert.deepEqual((await ok('sheet.read', { state: plus(other, c1.update), sheet: 'Budget', range: 'B3:C3' })).values, [['Food, drink', '300']])
  const c2 = await ok('sheet.copySheet', { state: sheet, sheet: 'Sheet1', name: 'Next year' })
  const two = plus(sheet, c2.update)
  assert.deepEqual((await ok('sheet.read', { state: two })).sheets.map((x) => x.name), ['Sheet1', 'Next year', 'Budget'])
  await fails('sheet.copySheet', { state: other, from: sheet, sheet: 'Nope' }, /No sheet "Nope"/)
  const folded = { base: (await ok('sheet.fold', { state: two })).snapshot, updates: [] }
  assert.deepEqual(await ok('sheet.read', { state: folded }), await ok('sheet.read', { state: two }))
}

{ // cells that read another spreadsheet
  const other = { base: (await ok('sheet.fromCsv', { csv: 'Name,Rate\nAda,50\nBo,60', name: 'Rates' })).snapshot, updates: [] }
  linked.linkFind = ({ name }) => (name === 'Rates' ? { doc: 'd1', title: 'Rates' } : { problem: name === 'Twice' ? 'many' : 'unconnected' })
  linked.linkSource = ({ doc }) => ({ doc, title: 'Rates 2026', state: other })
  linked.linkAllow = ({ areas }) => ({ refused: areas.filter((a) => a === 'B3:B3') })
  let mine = { base: (await ok('sheet.fromCsv', { csv: '2', name: 'Hours' })).snapshot, updates: [] }
  const w = await ok('sheet.write', { state: mine, start: 'B1', values: [["=A1*'[Rates]Sheet1'!B2", "='[Rates]Sheet1'!B3"]] })
  assert.deepEqual(Object.values(w.reads), [['B2:B2', 'B3:B3']])
  mine = plus(mine, w.update)
  const f = await ok('sheet.refreshLinks', { state: mine })
  assert.deepEqual(f.links.map((l) => [l.title, l.tab, l.problem]), [['Rates 2026', 'Sheet1', 'access']])
  mine = plus(mine, f.update)
  const got = await ok('sheet.read', { state: mine, range: 'B1:C1' })
  assert.deepEqual([got.values, got.formulas], [[['100', '#N/A']], [["=A1*'[Rates 2026]Sheet1'!B2", "='[Rates 2026]Sheet1'!B3"]]])
  assert.equal(got.sheets.length, 1)
  assert.equal((await ok('sheet.refreshLinks', { state: mine })).update, '')
  await fails('sheet.write', { state: mine, start: 'D1', values: [["='[Twice]Sheet1'!A1"]] }, /More than one spreadsheet/)
  await fails('sheet.write', { state: mine, start: 'D1', values: [["='[Nope]Sheet1'!A1"]] }, /no spreadsheet called/)
  assert.deepEqual((await ok('sheet.setup', { state: mine })).linkedSpreadsheets.map((l) => [l.title, l.doc, l.tabs]), [['Rates 2026', 'd1', ['Sheet1']]])
  const moved = await ok('sheet.ops', { state: mine, ops: [{ op: 'connectLink', link: 'Rates 2026', to: 'Rates' }] })
  assert.equal(Object.values(moved.reads)[0].length, 2)
  const cut = await ok('sheet.ops', { state: mine, ops: [{ op: 'breakLink', link: 'Rates 2026' }] })
  assert.deepEqual((await ok('sheet.read', { state: plus(mine, cut.update), range: 'B1' })).formulas, [['100']])
  const file = await ok('sheet.fromXlsx', { xlsx: (await ok('sheet.xlsx', { state: mine })).xlsx, name: 'Hours' })
  assert.equal(file.linked, true)
  assert.equal((await ok('sheet.read', { state: { base: file.snapshot, updates: [] }, range: 'B1' })).values[0][0], '100')
}

const xlsx = (await ok('sheet.xlsx', { state: sheet })).xlsx
assert.equal(Buffer.from(xlsx, 'base64').subarray(0, 2).toString(), 'PK')
const fromX = await ok('sheet.fromXlsx', { xlsx, name: 'Copy' })
assert.match(fromX.text, /Apples 10/)
assert.doesNotMatch(fromX.text, /_charts_/)
assert.deepEqual((await ok('sheet.read', { state: { base: fromX.snapshot, updates: [] } })).sheets.map((x) => x.name), ['Sheet1', 'Budget'])
// The styles part is optional; a file without one still imports.
const bare = await JSZip.loadAsync(Buffer.from(xlsx, 'base64'))
bare.remove('xl/styles.xml')
const fromBare = await ok('sheet.fromXlsx', { xlsx: b64(await bare.generateAsync({ type: 'uint8array' })), name: 'Bare' })
assert.match(fromBare.text, /Apples 10/)
await fails('sheet.fromXlsx', { xlsx: b64(new Uint8Array([1, 2, 3])), name: 'Junk' }, /couldn't be opened/)

// Charts go into the Excel file as Excel's own, one of every type, each
// series pointing at its cells, and come back from it the same.
{
  const cm = new Model('Workbook', 'en', 'UTC', 'en')
  const rows = [['Month', 'Revenue', 'Costs'], ['Jan', 4200, 3100], ['Feb', 5100, 3300], ['Mar', 4800, 3900]]
  rows.forEach((r, i) => r.forEach((v, j) => cm.setUserInput(0, i + 1, j + 1, String(v))))
  cm.renameSheet(0, 'Q1 plan')
  const sid = cm.getWorksheetsProperties()[0].sheet_id
  const ref = { sheet: 0, r1: 1, c1: 1, r2: 4, c2: 3 }
  const kinds = ['column', 'bar', 'line', 'area', 'pie']
  kinds.forEach((type, i) => writeChart(cm, { type, sheet: sid, x: 300 + 10 * i, y: 40 * i, w: 480, h: 300, headers: true, labels: true, legend: i % 2 ? 'right' : 'bottom', title: `${type} & co`, xTitle: type === 'pie' ? '' : 'Month', yTitle: type === 'pie' ? '' : 'Euro', stacked: type === 'column', values: type === 'pie' }, ref))
  writeChart(cm, { type: 'line', sheet: sid, x: 20, y: 400, w: 400, h: 260, headers: true, labels: true, byRows: true, legend: 'none', title: '' }, ref)
  cm.setUserInput(0, 1, 6, 'x')
  cm.setUserInput(0, 1, 7, 'y')
  for (const [r, x, y] of [[2, 1, 2], [3, 2, 4.5], [4, 3, 9]]) { cm.setUserInput(0, r, 6, String(x)); cm.setUserInput(0, r, 7, String(y)) }
  writeChart(cm, { type: 'scatter', sheet: sid, x: 500, y: 400, w: 400, h: 260, headers: true, labels: true, legend: 'bottom', title: 'xy' }, { sheet: 0, r1: 1, c1: 6, r2: 4, c2: 7 })
  const before = chartsIn(cm)
  const charted = { base: b64(cm.toBytes()), updates: [] }
  cm.free()
  const file = await JSZip.loadAsync(Buffer.from((await ok('sheet.xlsx', { state: charted })).xlsx, 'base64'))
  const parts = Object.keys(file.files)
  assert.equal(parts.filter((p) => /^xl\/charts\/chart\d+\.xml$/.test(p)).length, 7)
  assert.ok(parts.includes('xl/drawings/drawing1.xml') && parts.includes('xl/drawings/_rels/drawing1.xml.rels') && parts.includes('xl/worksheets/_rels/sheet1.xml.rels'))
  assert.match(await file.file('xl/worksheets/sheet1.xml').async('string'), /<drawing r:id="rId\d+"\/><\/worksheet>$/)
  const types = await file.file('[Content_Types].xml').async('string')
  assert.match(types, /PartName="\/xl\/drawings\/drawing1.xml" ContentType="application\/vnd.openxmlformats-officedocument.drawing\+xml"/)
  assert.equal((types.match(/drawingml.chart\+xml/g) || []).length, 7)
  const xmls = await Promise.all(parts.filter((p) => /^xl\/charts\/chart\d+\.xml$/.test(p)).map((p) => file.file(p).async('string')))
  for (const tag of ['barDir val="col"', 'barDir val="bar"', '<c:lineChart>', '<c:areaChart>', '<c:pieChart>', '<c:scatterChart>']) assert.ok(xmls.some((x) => x.includes(tag)), tag)
  assert.ok(xmls.some((x) => x.includes("<c:f>'Q1 plan'!$B$2:$B$4</c:f>") && x.includes("<c:f>'Q1 plan'!$A$2:$A$4</c:f>") && x.includes('<a:t>column &amp; co</a:t>')))
  assert.ok(xmls.some((x) => x.includes("<c:xVal><c:numRef><c:f>'Q1 plan'!$F$2:$F$4</c:f>")))
  const back = await ok('sheet.fromXlsx', { xlsx: b64(await file.generateAsync({ type: 'uint8array' })), name: 'Charts' })
  const bm = Model.fromBytes(unb64(back.snapshot), 'en')
  const after = chartsIn(bm)
  bm.free()
  const plain = (c) => JSON.stringify({ type: c.type, x: c.x, y: c.y, w: c.w, h: c.h, ref: [c.ref.r1, c.ref.c1, c.ref.r2, c.ref.c2], headers: !!c.headers, labels: !!c.labels, byRows: !!c.byRows, title: c.title || '', xTitle: c.xTitle || '', yTitle: c.yTitle || '', legend: c.legend, stacked: !!c.stacked, values: !!c.values })
  assert.deepEqual(after.map(plain).sort(), before.map(plain).sort())
  assert.ok(after.every((c) => c.sheet === after[0].sheet))
}
const fromC = await ok('sheet.fromCsv', { csv: 'a;b\n1;2', name: 'Semi' })
assert.deepEqual((await ok('sheet.read', { state: { base: fromC.snapshot, updates: [] } })).values, [['a', 'b'], ['1', '2']])

// --- presentations ---------------------------------------------------------------------

let deck = empty()
assert.deepEqual(await ok('slides.read', { state: deck }), { theme: 'paper', empty: true, slides: [] })
let sw = await ok('slides.write', { state: deck, author: ada, ops: [{ op: 'addSlide', layout: 'titleBody', title: 'Agenda', body: 'Alpha\nBeta\n- one\n- two', notes: 'Say hello' }] })
deck = plus(deck, sw.update)
let deckJSON = await ok('slides.read', { state: deck })
assert.deepEqual(deckJSON.slides.map((x) => [x.id, x.layout]), [['first', 'title'], [sw.added[0], 'titleBody']])
const agenda = deckJSON.slides[1]
const body = agenda.elements.find((e) => e.role === 'body')
assert.equal(agenda.elements.find((e) => e.role === 'title').text, 'Agenda')
assert.equal(body.text, 'Alpha\nBeta\none\ntwo')
assert.match(body.html, /<ul><li><p>one<\/p><\/li><li><p>two<\/p><\/li><\/ul>/)
assert.equal(agenda.notes, 'Say hello')
assert.match(sw.text, /Agenda\nAlpha/)

// A colleague types in "Beta" while the engine rewrites "Alpha".
const typing = edit(deck, (d) => d.getMap('slides').get(agenda.id).get('els').get(body.id).get('text').get(1).get(0).insert(0, 'X'))
const rewrite = (await ok('slides.write', { state: deck, author: ada, ops: [{ op: 'setText', slide: agenda.id, element: body.id, text: 'Alpha changed\nBeta\n- one\n- two' }] })).update
const bodyAfter = async (state) => (await ok('slides.read', { state })).slides[1].elements.find((e) => e.id === body.id).text
assert.equal(await bodyAfter(plus(deck, typing, rewrite)), 'Alpha changed\nXBeta\none\ntwo')
assert.equal(await bodyAfter(plus(deck, rewrite, typing)), 'Alpha changed\nXBeta\none\ntwo')
deck = plus(deck, typing, rewrite)

sw = await ok('slides.write', {
  state: deck, author: ada, ops: [
    { op: 'setText', slide: 'first', element: 'first0', text: 'Welcome' },
    { op: 'setNotes', slide: 'first', notes: 'Open warmly' },
    { op: 'addSlide', layout: 'section', title: 'Part two', position: 2, id: 'part2' },
    { op: 'moveSlide', slide: agenda.id, position: 1 },
    { op: 'setLayout', slide: 'part2', layout: 'titleBody' },
    { op: 'setTheme', theme: 'midnight' },
  ],
})
deck = plus(deck, sw.update)
deckJSON = await ok('slides.read', { state: deck })
assert.equal(deckJSON.theme, 'midnight')
assert.deepEqual(deckJSON.slides.map((x) => x.id), [agenda.id, 'first', 'part2'])
assert.equal(deckJSON.slides[1].elements[0].text, 'Welcome')
assert.equal(deckJSON.slides[1].notes, 'Open warmly')
assert.deepEqual(deckJSON.slides[2].elements.map((e) => e.role), ['title', 'body'])
await fails('slides.write', { state: deck, author: ada, ops: [{ op: 'addSlide', layout: 'fancy' }] }, /ops\[0\] \(addSlide\): Unknown layout "fancy". The layouts are title/)
await fails('slides.write', { state: deck, author: ada, ops: [{ op: 'setTheme', theme: 'neon' }] }, /theme must be one of: paper, midnight/)
await fails('slides.write', { state: deck, author: ada, ops: [{ op: 'addSlide', layout: 'blank', title: 'x' }] }, /no place for a title/)
deck = plus(deck, (await ok('slides.write', { state: deck, author: ada, ops: [{ op: 'deleteSlide', slide: 'part2' }] })).update)
assert.equal((await ok('slides.read', { state: deck })).slides.length, 2)

// PowerPoint out (the picture comes from the server) and back in (the
// picture goes to the server).
deck = plus(deck, edit(deck, (d) => {
  const el = new Y.Map()
  for (const [k, v] of Object.entries({ id: 'pic', type: 'image', src: '/api/blobs/pic1', x: 100, y: 100, w: 200, h: 200, rot: 0, z: 9 })) el.set(k, v)
  d.getMap('slides').get('first').get('els').set('pic', el)
}))
const pptx = (await ok('slides.pptx', { state: deck, title: 'Deck' })).pptx
assert.ok(calls.includes('blob'))
assert.equal(Buffer.from(pptx, 'base64').subarray(0, 2).toString(), 'PK')
const imported = await ok('slides.fromPptx', { pptx })
assert.equal(stored.size, 1)
assert.equal([...stored.values()][0].mime, 'image/png')
const back = await ok('slides.read', { state: { base: imported.snapshot, updates: [] } })
assert.equal(back.slides.length, 2)
assert.ok(back.slides[1].elements.some((e) => e.type === 'image' && e.src === '/api/blobs/stored1'))
assert.match(imported.text, /Agenda[^]*Welcome/)

// --- calendar ----------------------------------------------------------------------------

const ev = {
  id: 'e1', uid: 'u1@office.test', title: 'Planning', start: '2026-11-23T09:00:00', timeZone: 'Europe/Berlin', duration: 'PT1H',
  recurrenceRule: { frequency: 'weekly', count: 3 }, organizerCalendarAddress: 'mailto:ada@office.test',
  participants: {
    a: { name: 'Ada', calendarAddress: 'mailto:ada@office.test', roles: { owner: true, attendee: true }, participationStatus: 'accepted' },
    g: { name: 'Grace', calendarAddress: 'mailto:grace@office.test', roles: { attendee: true }, participationStatus: 'needs-action' },
  },
}
const allDay = { id: 'e2', uid: 'u2', title: 'Holiday', start: '2026-11-25T00:00:00', duration: 'P1D', showWithoutTime: true }
const occ = (await ok('calendar.occurrences', { events: [ev, allDay], from: Date.parse('2026-11-23T00:00:00Z'), to: Date.parse('2026-12-31T00:00:00Z'), zone: 'Asia/Tokyo' })).occurrences
assert.deepEqual(occ.map((o) => [o.id, o.recurrenceId, new Date(o.start).toISOString()]), [
  ['e1', '2026-11-23T09:00:00', '2026-11-23T08:00:00.000Z'],
  ['e2', null, '2026-11-24T15:00:00.000Z'], // midnight in Tokyo
  ['e1', '2026-11-30T09:00:00', '2026-11-30T08:00:00.000Z'],
  ['e1', '2026-12-07T09:00:00', '2026-12-07T08:00:00.000Z'],
])
const me = { name: 'Ada', email: 'ada@office.test' }
const mails = (m) => m.mails.map((x) => ({ ...x, raw: Buffer.from(x.raw, 'base64').toString() }))
let sent = mails(await ok('calendar.mails', { kind: 'save', ev, prev: null, me, zone: 'Europe/Berlin' }))
assert.equal(sent.length, 1)
assert.deepEqual(sent[0].to, [{ name: 'Grace', email: 'grace@office.test' }])
assert.equal(sent[0].subject, 'Invitation: Planning')
assert.match(sent[0].raw, /^From: "Ada" <ada@office.test>\r\n/)
assert.match(sent[0].raw, /Content-Type: text\/calendar; charset=UTF-8; method=REQUEST/)
assert.match(Buffer.from(sent[0].raw.split('\r\n\r\n')[3].split('\r\n--')[0], 'base64').toString(), /When: Mon, 23 Nov, 09:00 – 10:00 \(Europe\/Berlin\)|When: Mon, Nov 23, 9:00\s?AM – 10:00\s?AM \(Europe\/Berlin\)/)
const moved = await ok('calendar.reanswer', { ev: { ...ev, start: '2026-11-23T10:00:00' }, prev: ev, me })
assert.equal(moved.ev.participants.g.participationStatus, 'needs-action')
assert.equal(moved.ev.participants.g.expectReply, true)
sent = mails(await ok('calendar.mails', { kind: 'save', ev: moved.ev, prev: ev, me, zone: 'Europe/Berlin' }))
assert.equal(sent[0].subject, 'Updated invitation: Planning')
sent = mails(await ok('calendar.mails', { kind: 'delete', ev, prev: null, me, zone: 'Europe/Berlin' }))
assert.equal(sent[0].subject, 'Cancelled: Planning')
const grace2 = { name: 'Grace', email: 'grace@office.test' }
sent = mails(await ok('calendar.mails', { kind: 'rsvp', ev, status: 'accepted', me: grace2, zone: 'Europe/Berlin' }))
assert.deepEqual(sent.map((x) => [x.subject, x.to[0].email]), [['Accepted: Planning', 'ada@office.test']])
assert.match(sent[0].raw, /method=REPLY/)
assert.deepEqual((await ok('calendar.mails', { kind: 'delete', ev, me: { name: 'Nobody', email: 'x@office.test' }, zone: 'UTC' })).mails, [])
await fails('calendar.mails', { kind: 'rsvp', ev, status: 'accepted', me: { name: 'X', email: 'x@office.test' }, zone: 'UTC' }, /not a guest/)
await fails('calendar.occurrences', { events: [], from: 0, to: 1, zone: 'Mars/Base' }, /Unknown time zone/)

// --- what must never bring the engine down --------------------------------------------

engine.stdin.write('this is not json\n')
await fails('no.such.op', {}, /Unknown op "no.such.op"/)
await fails('doc.write', { state: doc, mode: 'replace' }, /html must be a string/)
const garbage ={ base: b64([255, 255, 255, 255, 7, 1, 2, 3, 200, 9]), updates: [b64([1, 1, 250, 250, 250])] }
for (const op of ['doc.read', 'doc.comments', 'sheet.read', 'slides.read']) await request(op, { state: garbage }) // answered either way
await fails('sheet.read', { state: { base: b64([1, 2, 3]), updates: [] } }, /./)
await fails('slides.write', { state: deck, ops: 'nope' }, /ops must be an array/)
assert.equal((await ok('doc.read', { state: doc })).text, restored.text) // still answering
assert.deepEqual(unaddressed, [{ id: null, error: 'A request must be one line of JSON' }])

// Many requests in a row do not grow the engine without bound.
for (let i = 0; i < 50; i++) await ok('doc.write', { state: doc, mode: 'append', html: '<p>more</p>' })
const before = rss()
for (let i = 0; i < 400; i++) {
  await ok('doc.write', { state: doc, mode: 'append', html: '<p>more</p>' })
  await ok('sheet.write', { state: sheet, start: 'E1', values: [[i]] })
  await ok('slides.read', { state: deck })
}
const after = rss()
assert.ok(after - before < 120, `engine memory grew from ${before.toFixed(0)} MB to ${after.toFixed(0)} MB`)

engine.stdin.end()
const med = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
console.log(`cold start to first answer: ${cold.toFixed(0)} ms; memory at start ${started.toFixed(0)} MB, ${before.toFixed(0)} -> ${after.toFixed(0)} MB over 1200 requests`)
for (const [op, list] of Object.entries(timings)) console.log(`  ${op.padEnd(22)} median ${med(list).toFixed(1)} ms over ${list.length}`)
console.log('all good')
