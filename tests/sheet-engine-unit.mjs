// What the spreadsheet engine must do as Excel does: the fixes in
// web/engine/ironcalc-*.patch, checked on the built package the app ships.
//
//   node --test tests/sheet-engine-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { xlsx, rel, wasm } from './xlsx-fixture.mjs'
import { initSync, Model } from '../web/node_modules/@ironcalc/wasm-xlsx/wasm.js'
import { importXlsx } from '../web/src/apps/sheet-xlsx.js'

initSync({ module: wasm })

const book = () => new Model('Workbook', 'en', 'UTC', 'en')
const open = async (parts) => Model.fromBytes((await importXlsx(await xlsx(parts), 'Workbook', 'UTC')).bytes, 'en')
const shown = (m, r, c) => m.getFormattedCellValue(0, r, c)
const area = (row, column) => ({ sheet: 0, row, column, width: 1, height: 1 })

test('every minute of the day shows as itself', () => {
  const m = book()
  m.pauseEvaluation()
  for (let n = 0; n < 1440; n++) m.setUserInput(0, n + 1, 1, String(n / 1440))
  m.updateRangeStyle({ sheet: 0, row: 1, column: 1, width: 1, height: 1440 }, 'num_fmt', 'h:mm')
  m.resumeEvaluation()
  for (let n = 0; n < 1440; n++) assert.equal(shown(m, n + 1, 1), `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`)
})

test('typed times and dates are numbers', () => {
  const m = book()
  const cases = [['11:54', '11:54'], ['3:30 PM', '3:30 PM'], ['30:15', '30:15'], ['15-Jan-26', '15-Jan-26'], ['2026-01-15 11:54', '2026-01-15 11:54']]
  cases.forEach(([typed, text], i) => {
    m.setUserInput(0, i + 1, 1, typed)
    assert.equal(shown(m, i + 1, 1), text)
    assert.equal(m.getCellType(0, i + 1, 1), 1, `${typed} is a number`)
  })
  for (const typed of ['11:75', 'note: 5', '1:2:3:4']) {
    m.setUserInput(0, 9, 1, typed)
    assert.notEqual(m.getCellType(0, 9, 1), 1, `${typed} is text`)
  }
})

test('a date typed in a day-first cell is read day first', () => {
  const m = book()
  m.updateRangeStyle(area(1, 1), 'num_fmt', 'dd/mm/yyyy')
  m.setUserInput(0, 1, 1, '15/1/2026')
  m.setUserInput(0, 2, 1, '=MONTH(A1)*100+DAY(A1)')
  assert.equal(shown(m, 1, 1), '15/01/2026')
  assert.equal(shown(m, 2, 1), '115')
})

test('sums that cancel are 0, not a rounding remainder', () => {
  const m = book()
  ;['0.3', '0.1', '0.2', '=A1-A2-A3'].forEach((v, i) => m.setUserInput(0, i + 1, 1, v))
  m.updateRangeStyle(area(4, 1), 'num_fmt', '#,##0.00')
  assert.equal(shown(m, 4, 1), '0.00')
})

test('dates with a locale prefix show', async () => {
  const formats = ['[$-409]d/mmm/yy;@', '[$-409]d\\-mmm\\-yy;@', '[$-F800]dddd, mmmm dd, yyyy']
  const m = await open({ formats, sheets: [{ name: 'A', rows: `<row r="1">${formats.map((_, i) => `<c r="${'ABC'[i]}1" s="${i + 1}"><v>46037</v></c>`).join('')}</row>` }] })
  assert.deepEqual([1, 2, 3].map((c) => shown(m, 1, c)), ['15/Jan/26', '15-Jan-26', 'Thursday, January 15, 2026'])
})

test('a blank cell with a type is blank', async () => {
  const m = await open({ sheets: [{ name: 'A', rows: '<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="n"></c><c r="C1" t="n"/><c r="D1"><f>COUNTA(A1:C1)</f></c></row>' }] })
  assert.equal(shown(m, 1, 2), '')
  assert.equal(shown(m, 1, 3), '')
  assert.equal(shown(m, 1, 4), '1')
})

test('formulas saved without their results are worked out', async () => {
  const m = await open({ sheets: [{ name: 'A', rows: '<row r="1"><c r="A1"><v>20</v></c><c r="B1"><f>A1*2</f><v></v></c><c r="C1"><f>B1+2</f></c></row>' }] })
  assert.equal(shown(m, 1, 2), '40')
  assert.equal(shown(m, 1, 3), '42')
})

test('a note never stops a file from opening', async () => {
  const comments = (text) => `<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Ada</author></authors><commentList><comment ref="A1" authorId="0"><text>${text}</text></comment></commentList></comments>`
  for (const [target, path, xml] of [
    ['/xl/comments/comment1.xml', 'xl/comments/comment1.xml', comments('<t>Hello</t>')],
    ['../comments1.xml', 'xl/comments1.xml', comments('<r><t></t></r>')],
    ['../comments1.xml', 'xl/other.xml', comments('<t>Lost</t>')],
  ]) {
    const m = await open({ sheets: [{ name: 'A', rows: '<row r="1"><c r="A1"><v>7</v></c></row>', rels: rel('rId1', 'comments', target) }], parts: { [path]: xml } })
    assert.equal(shown(m, 1, 1), '7')
  }
})
