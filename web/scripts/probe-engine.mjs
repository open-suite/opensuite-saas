// Probe of the spreadsheet engine's behaviour, kept as an executable record of
// the assumptions sheet.jsx relies on. Run: node scripts/probe-engine.mjs
import { readFileSync } from 'node:fs'
import { initSync, Model } from '@ironcalc/wasm-xlsx'

initSync({ module: readFileSync(new URL('../node_modules/@ironcalc/wasm-xlsx/wasm_bg.wasm', import.meta.url)) })

const a = new Model('Sheet', 'en', 'UTC', 'en')
const b = Model.fromBytes(a.toBytes(), 'en')
console.log('empty queue bytes:', a.flushSendQueue().length)

a.setUserInput(0, 1, 1, '21')
a.setUserInput(0, 1, 2, '=A1*2')
console.log('B1 =', a.getFormattedCellValue(0, 1, 2), '| content:', a.getCellContent(0, 1, 2))
const diff = a.flushSendQueue()
console.log('diff bytes:', diff.length, '| queue after flush:', a.flushSendQueue().length)

b.applyExternalDiffs(diff)
console.log('replica B1 =', b.getFormattedCellValue(0, 1, 2), '| replica queue after external:', b.flushSendQueue().length, '| replica canUndo:', b.canUndo())

console.log('col width:', a.getColumnWidth(0, 1), 'row height:', a.getRowHeight(0, 1))
a.setSelectedCell(1, 1)
console.log('queue after selection:', a.flushSendQueue().length)
console.log('view:', JSON.stringify(a.getSelectedView()))
a.updateRangeStyle({ sheet: 0, row: 1, column: 1, width: 1, height: 1 }, 'font.b', 'true')
a.updateRangeStyle({ sheet: 0, row: 1, column: 1, width: 1, height: 1 }, 'fill.color', '#ffcc00')
a.updateRangeStyle({ sheet: 0, row: 1, column: 1, width: 1, height: 1 }, 'num_fmt', '0.00')
const st = a.getCellStyle(0, 1, 1)
console.log('style:', JSON.stringify(st))
console.log('fill resolved:', a.resolveColor(st.style.fill.color), '| font colour resolved:', a.resolveColor(st.style.font.color))
console.log('formatted A1:', a.getFormattedCellValue(0, 1, 1))
a.setSelectedRange(1, 1, 1, 2)
const clip = a.copyToClipboard()
console.log('clipboard csv:', JSON.stringify(clip.csv), '| range:', JSON.stringify(clip.range), '| data type:', clip.data?.constructor?.name)
a.setSelectedCell(3, 1)
a.pasteFromClipboard(0, clip.range, clip.data, false)
console.log('A3/B3 after paste:', a.getFormattedCellValue(0, 3, 1), a.getFormattedCellValue(0, 3, 2), a.getCellContent(0, 3, 2))
a.setSelectedCell(5, 1) // pasteCsvText requires the selected cell to be inside the area
a.pasteCsvText({ sheet: 0, row: 5, column: 1, width: 1, height: 1 }, 'x\ty\n1\t2')
console.log('csv paste A5,B6:', a.getFormattedCellValue(0, 5, 1), a.getFormattedCellValue(0, 6, 2))
console.log('sheets:', JSON.stringify(a.getWorksheetsProperties()))
console.log('rows with data in col A:', Array.from(a.getRowsWithData(0, 1)), '| cols with data in row 1:', Array.from(a.getColumnsWithData(0, 1)))
a.insertRows(0, 1, 1)
console.log('after insert row: B2 content', a.getCellContent(0, 2, 2), '| merged:', JSON.stringify(a.getMergedCells(0)))
console.log('undo ok:', a.canUndo(), '| frozen rows:', a.getFrozenRowsCount(0), '| grid lines:', a.getShowGridLines(0))
const x = a.toXlsx()
const c = Model.fromXlsx(x, 'Book', 'en', 'UTC', 'en')
console.log('xlsx bytes:', x.length, '| round trip B2:', c.getFormattedCellValue(0, 2, 2), '| bytes:', a.toBytes().length)
console.log('type of A2:', a.getCellType(0, 2, 1), '| error cell:', (a.setUserInput(0, 9, 1, '=1/0'), a.getFormattedCellValue(0, 9, 1)))

// --- what the sync in sheet-core.js relies on ---------------------------------

const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i])
const start = new Model('Sheet', 'en', 'UTC', 'en')
start.setUserInput(0, 1, 1, 'head')
const base = start.toBytes()
const from = () => Model.fromBytes(base, 'en')

// 1. A run of diffs replayed with evaluation paused, then evaluated once,
// gives the workbook that evaluating after every diff gives (replay in
// sheet-data.js).
{
  const author = from()
  const run = []
  for (let r = 2; r < 40; r++) {
    author.setUserInput(0, r, 1, String(r))
    author.setUserInput(0, r, 2, `=SUM(A$2:A${r})`)
    if (r % 7 === 0) author.insertRows(0, 3, 1)
    run.push(author.flushSendQueue())
  }
  const each = from()
  for (const d of run) each.applyExternalDiffs(d)
  const once = from()
  once.pauseEvaluation()
  for (const d of run) once.applyExternalDiffs(d)
  once.resumeEvaluation()
  once.evaluate()
  console.log('paused replay = replay evaluating each diff:', same(once.toBytes(), each.toBytes()), '| = the author:', same(once.toBytes(), author.toBytes()))
}

// 2. The undo history outlives a colleague's diffs applied to the same
// workbook object, so Undo is kept whenever the workbook is not rebuilt.
{
  const me = from(), them = from()
  me.setUserInput(0, 3, 1, 'mine')
  me.flushSendQueue()
  them.setUserInput(0, 4, 1, 'theirs')
  me.pauseEvaluation()
  me.applyExternalDiffs(them.flushSendQueue())
  me.resumeEvaluation()
  me.evaluate()
  const could = me.canUndo()
  me.undo()
  console.log('undo after a colleague\'s diff:', could, '| A3 after undo:', JSON.stringify(me.getCellContent(0, 3, 1)), '| A4:', me.getCellContent(0, 4, 1), '| undo queues bytes:', me.flushSendQueue().length)
}

// 3. Why a collision is still a rebuild, and Undo is lost with it. Rolling
// our edit back with the engine's undo, applying the colleague's and redoing
// ours keeps the history and reads the same as base + theirs + ours, but the
// workbook's internal tables (styles, shared text) are in another order.
// Diffs name entries in those tables, so a later Undo of a deletion reaches
// a colleague's workbook with the wrong style or text.
{
  const me = from(), them = from()
  const cell = (row) => ({ sheet: 0, row, column: 1, width: 1, height: 1 })
  me.setUserInput(0, 3, 1, 'my text')
  me.updateRangeStyle(cell(3), 'font.b', 'true')
  const mine = me.flushSendQueue()
  them.setUserInput(0, 4, 1, 'their text')
  them.updateRangeStyle(cell(4), 'font.i', 'true')
  them.updateRangeStyle(cell(4), 'fill.color', '#ff0000')
  const theirs = them.flushSendQueue()
  const peer = from() // what everyone else has, and what a rebuild gives
  peer.applyExternalDiffs(theirs)
  peer.applyExternalDiffs(mine)
  me.undo()
  me.undo()
  me.applyExternalDiffs(theirs)
  me.redo()
  me.redo()
  me.flushSendQueue()
  const look = (m) => [3, 4].map((r) => m.getCellContent(0, r, 1) + JSON.stringify(m.getCellStyle(0, r, 1))).join()
  console.log('undo, theirs, redo: reads as a rebuild:', look(me) === look(peer), '| same bytes:', same(me.toBytes(), peer.toBytes()))
  me.deleteRows(0, 3, 2)
  peer.applyExternalDiffs(me.flushSendQueue())
  me.undo()
  peer.applyExternalDiffs(me.flushSendQueue())
  console.log('then delete rows 3-4 and undo it: the colleague reads the same:', look(me) === look(peer))
}
