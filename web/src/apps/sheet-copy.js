// Copying a whole sheet, within a workbook or into another: cells with their
// formulas, links and formatting, sizes, merged and frozen cells, and what is
// kept in the hidden sheets for it (filters, rules, notes, pictures, page
// settings, charts). Shared with the server's headless engine.
import { addSheet, sheetNameProblem, colName } from './sheet-data.js'
import { chartsIn, writeChart, parseRange } from './sheet-charts.js'
import { addMeta, readMeta, MAXR } from './sheet-meta.js'
import { bringLinks, isLinked } from './sheet-links.js'

const MAX_CELLS = 400000

const visibleNames = (m) => m.getWorksheetsProperties().filter((sh) => sh.state === 'visible').map((sh) => sh.name)

// freeSheetName is name, or name with the first number no sheet has yet.
export function freeSheetName(m, name) {
  const all = m.getWorksheetsProperties().length
  const base = name.replace(/ \(\d+\)$/, '')
  let out = name
  for (let n = 2; sheetNameProblem(m, all, out); n++) out = `${base.slice(0, 31 - ` (${n})`.length)} (${n})`
  return out
}

// used is the last row and column holding anything, formatting included.
function used(m, s) {
  const rows = new Set()
  for (let c = 1; c <= 60; c++) for (const r of m.getRowsWithData(s, c)) rows.add(r)
  let last = 0
  let cols = 0
  for (const r of rows) {
    last = Math.max(last, r)
    for (const c of m.getColumnsWithData(s, r)) cols = Math.max(cols, c)
  }
  return { rows: last, cols }
}

const COLUMN_STYLE = [
  ['font.b', (s) => s.font.b], ['font.i', (s) => s.font.i], ['font.size', (s) => s.font.sz], ['font.color', (s) => s.font.color],
  ['fill.color', (s) => s.fill?.color], ['num_fmt', (s) => s.num_fmt],
  ['alignment.horizontal', (s) => s.alignment?.horizontal], ['alignment.vertical', (s) => s.alignment?.vertical], ['alignment.wrap_text', (s) => s.alignment?.wrap_text],
]

// Formatting given to whole columns is not on any cell; it is read off the
// last row, and only what differs from a new sheet's is set.
function copyColumnStyles(from, at, m, to, cols) {
  const plain = m.getCellStyle(to, MAXR, 1).style
  for (let c = 1; c <= cols; c++) {
    const style = from.getCellStyle(at, MAXR, c).style
    for (const [path, read] of COLUMN_STYLE) {
      const v = read(style)
      if (typeof v !== 'object' && v != null && v !== read(plain)) m.updateRangeStyle({ sheet: to, row: 1, column: c, width: 1, height: MAXR }, path, String(v))
    }
  }
}

// Neighbours of one size are set together.
function copySizes(n, read, set) {
  for (let i = 1; i <= n;) {
    const v = read(i)
    let j = i
    while (j < n && read(j + 1) === v) j++
    set(i, j, v)
    i = j + 1
  }
}

// copyCells fills the new sheet `to` of workbook `m` with sheet `at` of
// another workbook, and returns the formulas in it.
function copyCells(from, at, m, to) {
  const size = used(from, at)
  if (size.rows * size.cols > MAX_CELLS) throw new Error('That sheet is too large to copy')
  const cols = Math.max(size.cols, 52)
  const { name, color } = m.getWorksheetsProperties()[to]
  copyColumnStyles(from, at, m, to, cols)
  // Names the formulas use come along when they are of this sheet and the
  // other workbook has none so called.
  const taken = new Set(m.getDefinedNameList().map((d) => d.name.toLowerCase()))
  for (const d of from.getDefinedNameList()) {
    if (/^_xlnm\./i.test(d.name) || taken.has(d.name.toLowerCase())) continue
    const ref = parseRange(from, d.formula.replace(/^=/, ''), -1)
    if (ref?.sheet !== at) continue
    try {
      m.newDefinedName(d.name, null, `'${name.replace(/'/g, "''")}'!$${colName(ref.c1)}$${ref.r1}:$${colName(ref.c2)}$${ref.r2}`)
    } catch {}
  }
  const formulas = []
  if (size.rows) {
    const open = from.getSelectedView().sheet
    from.setSelectedSheet(at)
    from.setSelectedCell(1, 1)
    from.setSelectedRange(1, 1, size.rows, size.cols)
    const clip = from.copyToClipboard()
    from.setSelectedSheet(open)
    for (const row of clip.data.values()) for (const cell of row.values()) if (cell.text?.startsWith('=')) formulas.push(cell.text)
    bringLinks(from, m, formulas.filter(isLinked))
    m.setSelectedSheet(to)
    m.setSelectedCell(1, 1)
    m.pasteFromClipboard(to, clip.range, clip.data, false)
  }
  copySizes(cols, (c) => from.getColumnWidth(at, c), (a, b, w) => w !== m.getColumnWidth(to, a) && m.setColumnsWidth(to, a, b, w))
  copySizes(size.rows, (r) => from.getRowHeight(at, r), (a, b, h) => m.setRowsHeight(to, a, b, h))
  const there = new Set(m.getMergedCells(to).map((g) => `${g.row},${g.column}`))
  for (const g of from.getMergedCells(at)) if (!there.has(`${g.row},${g.column}`)) m.mergeCells({ sheet: to, row: g.row, column: g.column, width: g.width, height: g.height })
  if (from.getFrozenRowsCount(at)) m.setFrozenRowsCount(to, from.getFrozenRowsCount(at))
  if (from.getFrozenColumnsCount(at)) m.setFrozenColumnsCount(to, from.getFrozenColumnsCount(at))
  if (!from.getShowGridLines(at)) m.setShowGridLines(to, false)
  const src = from.getWorksheetsProperties()[at]
  if (src.color && src.color !== color) m.setSheetColor(to, src.color)
  return formulas
}

const many = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`

// copySheet copies sheet `at` of workbook `from` to the end of workbook `m`
// or, when that is the same workbook, to just after the original. Returns
// { sheet, name, skipped: what could not come along or will not work there,
// in words }.
export function copySheet(from, at, m, name) {
  const src = from.getWorksheetsProperties()[at]
  // Read first: adding a sheet moves the ones after it.
  const items = readMeta(from).filter((x) => (x.ref ? x.ref.sheet === at : x.sheet === src.sheet_id))
  const pivots = readMeta(from, 'pivot').filter((x) => x.target === src.sheet_id)
  const charts = chartsIn(from).filter((c) => c.sheet === src.sheet_id)
  const title = freeSheetName(m, name || src.name)

  let to = at + 1
  let formulas = []
  if (from === m) {
    m.duplicateSheet(at)
    if (m.getWorksheetsProperties()[to].name !== title) m.renameSheet(to, title)
  } else {
    addSheet(m, title)
    to = m.getWorksheetsProperties().length - 1
    formulas = copyCells(from, at, m, to)
  }
  const id = m.getWorksheetsProperties()[to].sheet_id

  const skipped = []
  const names = new Set(visibleNames(m).map((n) => n.toLowerCase()))
  let rules = 0
  for (const { id: _, at: __, ref, ...cfg } of items) {
    if (cfg.kind === 'pivot') continue
    if (cfg.kind === 'validation' && cfg.rule?.type === 'range') {
      const on = /^(?:'((?:[^']|'')+)'|([^'!]+))!/.exec(cfg.rule.source || '')
      const sheet = on && (on[1]?.replace(/''/g, "'") ?? on[2]).toLowerCase()
      if (sheet && sheet === src.name.toLowerCase()) cfg.rule = { ...cfg.rule, source: `'${title.replace(/'/g, "''")}'!${cfg.rule.source.slice(on[0].length)}` }
      else if (sheet && !names.has(sheet)) rules++
    }
    if (cfg.sheet !== undefined) cfg.sheet = id
    addMeta(m, cfg, ref && { ...ref, sheet: to })
  }
  let elsewhere = 0
  for (const { id: _, at: __, ref, ...cfg } of charts) {
    if (ref?.sheet === at) writeChart(m, { ...cfg, sheet: id }, { ...ref, sheet: to })
    else elsewhere++
  }
  if (elsewhere) skipped.push(`${many(elsewhere, 'chart')} of cells on another sheet`)
  if (pivots.length) skipped.push('the pivot table (its figures are here as plain cells)')
  if (rules) skipped.push(`the choices of ${many(rules, 'dropdown')}, which are on a sheet that is not in this spreadsheet`)

  // Formulas that read other sheets work once those are here too.
  const missing = new Map()
  for (const text of formulas) {
    const said = new Set()
    for (const x of text.replace(/"(?:[^"]|"")*"/g, '').matchAll(/(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!/gu)) {
      const sheet = x[1]?.replace(/''/g, "'") ?? x[2]
      if (!names.has(sheet.toLowerCase()) && !sheet.startsWith('_link_')) said.add(sheet)
    }
    for (const sheet of said) missing.set(sheet, (missing.get(sheet) || 0) + 1)
  }
  for (const [sheet, n] of missing) skipped.push(`${many(n, 'formula')} read${n === 1 ? 's' : ''} the sheet “${sheet}”, which is not in this spreadsheet; copy it too and they work`)
  return { sheet: to, name: title, skipped }
}
