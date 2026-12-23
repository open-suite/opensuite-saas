// What a workbook is apart from the screen: building one, replaying its log,
// naming its columns and reading it as text. The spreadsheet controller
// (sheet-core.js) and the server's headless engine (src/headless/) share it.
// The calculation engine must already be loaded; each caller loads it its
// own way.
import { Model } from '@ironcalc/wasm-xlsx'

const tz = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
})()

export function blank(name) {
  try {
    return new Model(name || 'Workbook', 'en', tz, 'en')
  } catch {
    return new Model(name || 'Workbook', 'en', 'UTC', 'en')
  }
}

// applyDiff plays one change from the log. A diff the engine refuses is
// skipped, as every participant skips it, so all still agree.
export function applyDiff(m, diff) {
  try {
    m.applyExternalDiffs(diff)
  } catch (e) {
    console.warn('sheet: diff rejected', e)
  }
}

// replay plays a run of diffs and recalculates once at the end. The engine
// otherwise recalculates the whole workbook after every diff, which was
// four fifths of the time a replay took (0.44 ms a diff against 0.08, on a
// 400-row sheet with totals); the workbook comes out byte for byte the same
// (web/scripts/probe-engine.mjs).
export function replay(m, diffs) {
  if (!diffs.length) return
  m.pauseEvaluation()
  try {
    for (const d of diffs) applyDiff(m, d)
  } finally {
    m.resumeEvaluation()
    m.evaluate()
  }
}

// loadModel builds a workbook from { base, updates }: a snapshot and the
// diffs after it, in server order.
export function loadModel(state, name) {
  const m = state.base.length ? Model.fromBytes(state.base, 'en') : blank(name)
  replay(m, state.updates)
  return m
}

export const timezone = tz

export function colName(c) {
  let s = ''
  while (c > 0) {
    c--
    s = String.fromCharCode(65 + (c % 26)) + s
    c = Math.floor(c / 26)
  }
  return s
}

// addSheet appends a sheet. The engine numbers a new sheet by counting every
// sheet, hidden ones included; people count the tabs they can see.
export function addSheet(m, name) {
  m.newSheet()
  const all = m.getWorksheetsProperties()
  name ||= 'Sheet' + all.filter((sh) => sh.state === 'visible').length
  if (!all.some((sh) => sh.name === name)) m.renameSheet(all.length - 1, name)
}

// sheetNameProblem says in plain words why sheet i cannot be called name, or
// returns null. The rules are Excel's, so a downloaded workbook opens there:
// the engine refuses the characters, the length and a name in use (in any
// case), and Excel also an apostrophe at either end.
export function sheetNameProblem(m, i, name) {
  if (/[:\\/?*[\]]/.test(name)) return "A sheet name can't contain : \\ / ? * [ or ]."
  if (name.length > 31) return 'A sheet name can be at most 31 characters long.'
  if (name.startsWith("'") || name.endsWith("'")) return "A sheet name can't start or end with an apostrophe."
  const lower = name.toLowerCase()
  if (m.getWorksheetsProperties().some((sh, j) => j !== i && sh.name.toLowerCase() === lower)) return `There's already a sheet called "${name}".`
  return null
}

// extent is where a sheet's data ends. The engine lists rows one column at a
// time, so rows are found in the columns the search text reads (sheetText),
// and each is then followed to its last cell. Cleared cells stay listed as
// rows with data, so a row counts only if it has a cell that is not empty.
export function extent(m, s) {
  const rows = new Set()
  for (let c = 1; c <= 60; c++) for (const r of m.getRowsWithData(s, c)) rows.add(r)
  let last = 0
  let cols = 0
  for (const r of rows) {
    const c = m.getLastNonEmptyInRowBeforeColumn(s, r, 16385) ?? 0
    if (!c) continue
    last = Math.max(last, r)
    cols = Math.max(cols, c)
  }
  return { rows: last, cols }
}

// values is a block of cells as shown, row by row.
export function values(m, s, r1, c1, r2, c2) {
  const out = []
  for (let r = r1; r <= r2; r++) {
    const row = []
    for (let c = c1; c <= c2; c++) row.push(m.getFormattedCellValue(s, r, c))
    out.push(row)
  }
  return out
}

// sheetText reads the workbook as plain text, for the search index. Hidden
// sheets (where charts are stored) are left out. It is a generator: each step
// lists one long column's rows or reads a hundred rows (a millisecond or so)
// and the last returns the text, so a large workbook can be read in the gaps
// between someone's key
// presses (lib/sync.js) instead of holding the page for the 50 ms that
// 400,000 characters take. A workbook edited between two steps reads as part
// before and part after; one replaced or freed makes the next step throw.
export function* sheetText(m) {
  const lines = []
  let size = 0
  const sheets = m.getWorksheetsProperties()
  for (let s = 0; s < sheets.length; s++) {
    if (sheets[s].state && sheets[s].state !== 'visible') continue
    lines.push(sheets[s].name)
    if (size > 400000) continue
    const rows = new Set()
    for (let c = 1; c <= 60; c++) {
      const filled = m.getRowsWithData(s, c)
      for (const r of filled) rows.add(r)
      if (filled.length > 1000) yield
    }
    yield
    let read = 0
    for (const r of [...rows].sort((a, b) => a - b)) {
      if (size > 400000) break
      const line = [...m.getColumnsWithData(s, r)].sort((a, b) => a - b).map((c) => m.getFormattedCellValue(s, r, c)).filter(Boolean).join(' ')
      size += line.length
      if (line) lines.push(line)
      if (++read % 100 === 0) yield
    }
  }
  return lines.join('\n')
}

// sheetTextNow is that text read in one go, where nobody is waiting on the
// thread (the server's headless engine).
export function sheetTextNow(m) {
  const steps = sheetText(m)
  let step
  do step = steps.next()
  while (!step.done)
  return step.value
}
