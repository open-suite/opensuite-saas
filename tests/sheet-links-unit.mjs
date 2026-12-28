// Cells that read from another spreadsheet: typing them, bringing their
// values, and Excel files that hold them.
//
//   node --test tests/sheet-links-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { wasm } from './xlsx-fixture.mjs'
import { initSync, Model } from '../web/node_modules/@ironcalc/wasm-xlsx/wasm.js'
import JSZip from '../web/node_modules/jszip/dist/jszip.min.js'
import { exportXlsx, importXlsx } from '../web/src/apps/sheet-xlsx.js'
import { copySheet } from '../web/src/apps/sheet-copy.js'
import { findAll, replaceAll } from '../web/src/apps/sheet-meta.js'
import {
  linksOf, shownFormula, namesOther, typedNames, typedFormula, areasOf, usedAreas, addedAreas, firstValues, refreshLinks, connectLinks, breakLinks, nameKey, LOADING,
} from '../web/src/apps/sheet-links.js'

initSync({ module: wasm })

const RATES = 'ratesratesrate'

function rates() {
  const m = new Model('Rates', 'en', 'UTC', 'en')
  m.renameSheet(0, 'Jan 26')
  const rows = [['Name', 'Rate', 'From'], ['Ada', '=1/3', '2026-03-02'], ['Bo', '12.5', '2026-03-03'], ["'007", 'TRUE', '=NA()'], ['', '1,234.50', '12%']]
  rows.forEach((r, i) => r.forEach((v, j) => v && m.setUserInput(0, i + 1, j + 1, v)))
  m.setUserInput(0, 9, 9, 'private')
  return m
}

const type = (m, r, c, text) => {
  const f = typedFormula(m, text, new Map(typedNames(text).map((n) => [n, { doc: RATES, title: 'Rates' }])))
  firstValues(m, areasOf(f))
  m.setUserInput(0, r, c, f)
}

const from = (src, extra = {}) => async (link) => ({ doc: link.doc || RATES, title: 'Rates', model: src, ...extra })
const all = async () => []
const shown = (m, r, c) => m.getFormattedCellValue(0, r, c)
const typed = (m, r, c) => shownFormula(m.getCellContent(0, r, c), linksOf(m))

test('names in formulas', () => {
  assert.ok(namesOther("='[Rates]Jan 26'!A1"))
  assert.ok(namesOther('=SUM([Rates]Jan!A1:A9)'))
  assert.ok(!namesOther('="[Rates]Jan!A1"'))
  assert.ok(!namesOther("'[Rates]Jan'!A1"))
  assert.deepEqual(typedNames("='[Bo''s rates]Jan'!A1+[Rates]Feb!B2+[Rates]Mar!B2"), ["Bo's rates", 'Rates'])
  assert.equal(nameKey('Staff-rates_2026.xlsx'), nameKey('Staff rates 2026'))
})

test('typed, brought, changed and undone', async () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  type(m, 1, 1, "='[Rates]Jan 26'!B2*3")
  type(m, 2, 1, "='[rates]jan 26'!$A$2")
  type(m, 3, 1, "=SUM('[Rates]Jan 26'!B2:B3)")
  assert.equal(shown(m, 2, 1), LOADING)
  assert.equal(shown(m, 3, 1), '#N/A')
  assert.equal(linksOf(m).length, 1)
  assert.equal(typed(m, 1, 1), "='[Rates]Jan 26'!B2*3")
  assert.equal(m.getWorksheetsProperties().filter((s) => s.state === 'visible').length, 1)

  const [l] = await refreshLinks(m, from(rates()), all)
  assert.deepEqual([l.problem, l.tab, l.areas.length], ['', 'Jan 26', 3])
  assert.equal(shown(m, 1, 1), '1')
  assert.equal(shown(m, 2, 1), 'Ada')
  assert.ok(Math.abs(Number(shown(m, 3, 1)) - 12.8333333) < 1e-6)
  assert.ok(!JSON.stringify(m.getWorksheetsProperties().map((_, s) => m.getCellContent(s, 9, 9))).includes('private'))

  // Nothing new there: nothing is written here.
  m.flushSendQueue()
  await refreshLinks(m, from(rates()), all)
  assert.ok(m.flushSendQueue().length <= 1)

  const src = rates()
  src.setUserInput(0, 2, 2, '2')
  src.renameSheet(0, 'January')
  await refreshLinks(m, from(src, { title: 'Pay rates.xlsx' }), all)
  assert.equal(shown(m, 1, 1), '6')
  assert.equal(typed(m, 1, 1), "='[Pay rates]January'!B2*3")

  // The change travels as one diff.
  const there = new Model('Hours', 'en', 'UTC', 'en')
  const again = new Model('Hours', 'en', 'UTC', 'en')
  type(again, 1, 1, "='[Rates]Jan 26'!B2")
  await refreshLinks(again, from(rates()), all)
  there.applyExternalDiffs(again.flushSendQueue())
  assert.equal(there.getFormattedCellValue(0, 1, 1), again.getFormattedCellValue(0, 1, 1))
})

test('every kind of value arrives as itself', async () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  type(m, 1, 1, "='[Rates]Jan 26'!A4")
  type(m, 1, 2, "='[Rates]Jan 26'!B4")
  type(m, 1, 3, "='[Rates]Jan 26'!C4")
  type(m, 1, 4, "='[Rates]Jan 26'!C2")
  type(m, 1, 5, "='[Rates]Jan 26'!B5*2")
  type(m, 1, 6, "='[Rates]Jan 26'!C5")
  await refreshLinks(m, from(rates()), all)
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((c) => shown(m, 1, c)), ['007', 'TRUE', '#N/A', '46083', '2469', '0.12'])
  assert.equal(m.getCellType(0, 1, 1), 2)
})

test('what may not be read, and what is not there', async () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  type(m, 1, 1, "='[Rates]Jan 26'!A2")
  type(m, 2, 1, "='[Rates]Jan 26'!I9")
  let [l] = await refreshLinks(m, from(rates()), async (link, doc, tab, areas) => areas.filter((a) => a === 'I9:I9'))
  assert.equal(l.problem, 'access')
  assert.deepEqual([shown(m, 1, 1), shown(m, 2, 1)], ['Ada', '#N/A'])
  // A source that has gone leaves the last values.
  ;[l] = await refreshLinks(m, async () => ({ problem: 'gone' }), all)
  assert.deepEqual([l.problem, shown(m, 1, 1)], ['gone', 'Ada'])
  const other = rates()
  other.newSheet()
  other.deleteSheet(0)
  ;[l] = await refreshLinks(m, from(other), all)
  assert.equal(l.problem, 'sheet')
})

test('what a change adds to what is read', () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  type(m, 1, 1, "='[Rates]Jan 26'!A2")
  const before = usedAreas(m)
  const [{ key }] = linksOf(m)
  m.autoFillRows({ sheet: 0, row: 1, column: 1, width: 1, height: 1 }, 3)
  assert.deepEqual(addedAreas(before, usedAreas(m)), { [key]: ['A3:A3', 'A4:A4'] })
  assert.deepEqual(areasOf(`=SUM(${key}!B:B)+${key}!C3:A1`), { [key]: ['B1:B1048576', 'A1:C3'] })
})

test('unlinked to plain values, whole and formatted', async () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  type(m, 1, 1, "='[Rates]Jan 26'!B2")
  type(m, 2, 1, "='[Rates]Jan 26'!A4")
  m.updateRangeStyle({ sheet: 0, row: 1, column: 1, width: 1, height: 1 }, 'num_fmt', '0.00')
  await refreshLinks(m, from(rates()), all)
  assert.equal(breakLinks(m, 'Rates', Model.fromBytes(m.toBytes(), 'en')), 2)
  assert.deepEqual([shown(m, 1, 1), m.getCellContent(0, 1, 1), shown(m, 2, 1)], ['0.33', '0.333333333333333', '007'])
  assert.equal(linksOf(m).length, 0)
  assert.ok(!m.getWorksheetsProperties().some((s) => s.name.startsWith('_link_')))
})

test('found and replaced as typed; a copied sheet keeps its links', async () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  type(m, 1, 1, "='[Rates]Jan 26'!A2")
  await refreshLinks(m, from(rates()), all)
  const links = linksOf(m)
  const opts = { find: 'jan 26', replace: 'Feb 26', formulas: true, shown: (t) => shownFormula(t, links), typed: (x, t) => typedFormula(x, t, new Map()) }
  assert.equal(findAll(m, opts, [0]).length, 1)

  const to = new Model('To', 'en', 'UTC', 'en')
  const made = copySheet(m, 0, to)
  assert.deepEqual(made.skipped, [])
  assert.equal(to.getFormattedCellValue(made.sheet, 1, 1), 'Ada')
  assert.equal(shownFormula(to.getCellContent(made.sheet, 1, 1), linksOf(to)), "='[Rates]Jan 26'!A2")

  assert.equal(replaceAll(m, opts, [0]), 1)
  assert.equal(typed(m, 1, 1), "='[Rates]Feb 26'!A2")
})

test('a file holds only the texts it shows', async () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  m.setUserInput(0, 1, 1, 'kept')
  m.setUserInput(0, 2, 1, 'typed over')
  m.setUserInput(0, 2, 1, 'new')
  m.setUserInput(0, 3, 1, 'cleared')
  m.rangeClearContents(0, 3, 1, 3, 1)
  const file = await exportXlsx(m)
  const strings = await (await JSZip.loadAsync(file)).file('xl/sharedStrings.xml').async('string')
  assert.ok(strings.includes('kept') && strings.includes('new') && !/typed over|cleared/.test(strings))
  const back = Model.fromBytes((await importXlsx(file, 'Hours', 'UTC')).bytes, 'en')
  assert.deepEqual([shown(back, 1, 1), shown(back, 2, 1), shown(back, 3, 1)], ['kept', 'new', ''])
})

test('Excel files, out and in', async () => {
  const m = new Model('Hours', 'en', 'UTC', 'en')
  type(m, 1, 1, "='[Rates]Jan 26'!B3*2")
  type(m, 2, 1, "=\"[1]\"&'[Rates]Jan 26'!A4")
  await refreshLinks(m, from(rates()), all)
  m.newDefinedName('bo', null, typedFormula(m, "='[Rates]Jan 26'!$B$3", new Map()).slice(1))
  await refreshLinks(m, from(rates()), all)
  m.newSheet()
  m.renameSheet(m.getWorksheetsProperties().length - 1, 'Last')
  const file = await exportXlsx(m)
  const zip = await JSZip.loadAsync(file)
  const names = Object.keys(zip.files)
  for (const f of names.filter((n) => /\.(xml|rels)$/.test(n))) assert.ok(!(await zip.file(f).async('string')).includes('_link_'), f)
  assert.match(await zip.file('xl/externalLinks/_rels/externalLink1.xml.rels').async('string'), /Target="Rates\.xlsx" TargetMode="External"/)
  assert.match(await zip.file('xl/worksheets/sheet1.xml').async('string'), /'?\[1\]Jan 26'?!B3\*2/)
  assert.equal(((await zip.file('xl/workbook.xml').async('string')).match(/<sheet /g) || []).length, 2)

  const { bytes, skipped, linked } = await importXlsx(file, 'Hours', 'UTC')
  assert.deepEqual([skipped, linked], [[], true])
  const back = Model.fromBytes(bytes, 'en')
  assert.deepEqual([shown(back, 1, 1), shown(back, 2, 1)], ['25', '[1]007'])
  assert.equal(typed(back, 1, 1), "='[Rates]Jan 26'!B3*2")
  assert.deepEqual(back.getWorksheetsProperties().filter((s) => s.state === 'visible').map((s) => s.name), ['Sheet1', 'Last'])
  const [l] = linksOf(back)
  assert.deepEqual([l.doc, l.file, l.problem], ['', 'Rates.xlsx', 'unconnected'])

  // It works once it is connected, and recalculates.
  connectLinks(back, 'Rates', { doc: RATES, title: 'Rates 2026' })
  const src = rates()
  src.setUserInput(0, 3, 2, '100')
  await refreshLinks(back, from(src), all)
  assert.equal(shown(back, 1, 1), '200')
})
