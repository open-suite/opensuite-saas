// A sheet copied within a workbook or into another arrives whole.
//
//   node --test tests/sheet-copy-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { wasm } from './xlsx-fixture.mjs'
import { initSync, Model } from '../web/node_modules/@ironcalc/wasm-xlsx/wasm.js'
import { copySheet } from '../web/src/apps/sheet-copy.js'
import { writeChart } from '../web/src/apps/sheet-charts.js'
import { setup, setNote, setValidation, setFilter, setPage, addCf, addMeta, addPivot } from '../web/src/apps/sheet-meta.js'
import { chartsIn } from '../web/src/apps/sheet-charts.js'

initSync({ module: wasm })

const area = (r1, c1, r2, c2) => ({ sheet: 0, r1, c1, r2, c2 })
const block = (row, column, height, width) => ({ sheet: 0, row, column, height, width })

function source() {
  const m = new Model('From', 'en', 'UTC', 'en')
  m.renameSheet(0, "Week's hours")
  const rows = [['Name', 'Day', 'Hours', 'Pay'], ['Ada', '2026-03-02', '7.5', '=C2*Rates!A1'], ['Bo', '2026-03-03', '8', "=C3*Rates!A1"], ['Total', '', '=SUM(C2:C3)', "=SUM('Week''s hours'!D2:D3)"]]
  rows.forEach((r, i) => r.forEach((v, j) => v && m.setUserInput(0, i + 1, j + 1, v)))
  m.setUserInput(0, 6, 1, "'007")
  m.newSheet()
  m.renameSheet(1, 'Rates')
  m.setUserInput(1, 1, 1, '50')
  m.updateRangeStyle(block(1, 1, 1, 4), 'font.b', 'true')
  m.updateRangeStyle(block(1, 1, 1, 4), 'fill.color', '#FFEE99')
  m.updateRangeStyle(block(2, 4, 3, 1), 'num_fmt', '"R" #,##0.00')
  m.updateRangeStyle({ sheet: 0, row: 1, column: 7, height: 1048576, width: 1 }, 'num_fmt', '0.00%')
  m.setColumnsWidth(0, 2, 3, 140)
  m.setRowsHeight(0, 1, 1, 44)
  m.mergeCells(block(8, 1, 1, 3))
  m.setFrozenRowsCount(0, 1)
  setNote(m, area(2, 3, 2, 3), 'Late start', 'Ada')
  setValidation(m, area(2, 1, 3, 1), { type: 'list', values: ['Ada', 'Bo'] }, true, 'Pick one')
  setValidation(m, area(2, 6, 3, 6), { type: 'range', source: 'Rates!A1:A3' }, true, '')
  setFilter(m, 0, area(1, 1, 3, 4), {})
  setPage(m, 0, { orientation: 'landscape' })
  addCf(m, area(2, 3, 3, 3), { cond: 'GreaterThan', a: '7.8', style: { fill: '#FFCCCC' } })
  addMeta(m, { kind: 'picture', sheet: m.getWorksheetsProperties()[0].sheet_id, x: 10, y: 20, w: 30, h: 40, src: '/api/blobs/' + 'a'.repeat(20) })
  writeChart(m, { type: 'column', sheet: m.getWorksheetsProperties()[0].sheet_id, x: 1, y: 2, w: 300, h: 200, headers: true }, area(1, 3, 3, 4))
  return m
}

const cells = (m, s) => Array.from({ length: 9 }, (_, r) => Array.from({ length: 7 }, (_, c) => [m.getCellContent(s, r + 1, c + 1), m.getFormattedCellValue(s, r + 1, c + 1), JSON.stringify(m.getCellStyle(s, r + 1, c + 1).style)]))
const shape = (m, s) => {
  const { name, ...rest } = setup(m).find((x) => x.name === m.getWorksheetsProperties()[s].name)
  // Rules sit on rows picked at random, so their order says nothing.
  const tidy = JSON.stringify(rest, (k, v) => (k === 'id' ? undefined : typeof v === 'string' ? v.replaceAll(name.replaceAll("'", "''"), '*').replaceAll(name, '*') : Array.isArray(v) ? v.map((x) => (x?.id ? { ...x, id: undefined } : x)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) : v))
  return { setup: tidy, widths: [1, 2, 3, 4].map((c) => m.getColumnWidth(s, c)), heights: [1, 2].map((r) => m.getRowHeight(s, r)), merged: m.getMergedCells(s).map((g) => [g.row, g.column, g.width, g.height]) }
}

test('into another workbook, before and after the sheet its formulas read', () => {
  const from = source()
  const to = new Model('To', 'en', 'UTC', 'en')
  to.setUserInput(0, 1, 1, 'mine')
  const made = copySheet(from, 0, to)
  assert.equal(made.name, "Week's hours")
  assert.equal(made.skipped.length, 2)
  assert.match(made.skipped[0], /choices of 1 dropdown/)
  assert.match(made.skipped[1], /^2 formulas read the sheet “Rates”/)
  assert.deepEqual(copySheet(from, 1, to), { sheet: to.getWorksheetsProperties().length - 1, name: 'Rates', skipped: [] })
  assert.deepEqual(cells(to, made.sheet), cells(from, 0))
  assert.deepEqual(shape(to, made.sheet), shape(from, 0))
  assert.equal(to.getFormattedCellValue(made.sheet, 4, 4), 'R 775.00')
  assert.equal(to.getCellStyle(made.sheet, 500, 7).style.num_fmt, '0.00%')
  assert.deepEqual(chartsIn(to).map((c) => [c.type, c.ref.sheet, c.ref.r2, c.ref.c1]), [['column', made.sheet, 3, 3]])
  assert.equal(to.getCellContent(0, 1, 1), 'mine')
  // The change travels as one diff, as everything the server writes does.
  const there = new Model('To', 'en', 'UTC', 'en')
  there.applyExternalDiffs(to.flushSendQueue())
  assert.deepEqual(cells(there, made.sheet), cells(from, 0))
})

test('within its own workbook', () => {
  const m = source()
  const made = copySheet(m, 0, m)
  assert.equal(made.name, "Week's hours (2)")
  assert.deepEqual(made.skipped, [])
  assert.deepEqual(shape(m, made.sheet), shape(m, 0))
  m.setUserInput(made.sheet, 2, 3, '1')
  assert.equal(m.getFormattedCellValue(made.sheet, 2, 4), 'R 50.00')
  assert.equal(m.getFormattedCellValue(0, 2, 4), 'R 375.00')
  assert.equal(copySheet(m, made.sheet, m).name, "Week's hours (3)")
})

test('an empty sheet, a taken name, and a pivot table', () => {
  const from = source()
  const to = new Model('To', 'en', 'UTC', 'en')
  from.newSheet()
  const empty = from.getWorksheetsProperties().length - 1
  assert.equal(copySheet(from, empty, to, 'Sheet1').name, 'Sheet1 (2)')
  addPivot(from, area(1, 1, 3, 4), { rows: [1], values: [{ col: 3, fn: 'SUM' }] })
  const at = from.getWorksheetsProperties().findLastIndex((sh) => sh.state === 'visible')
  const made = copySheet(from, at, to)
  assert.ok(made.skipped.some((x) => /pivot table/.test(x)))
  assert.equal(setup(to).find((x) => x.name === made.name).pivotTable, null)
  assert.equal(to.getFormattedCellValue(made.sheet, 2, 1), from.getFormattedCellValue(at, 2, 1))
})
