// Spreadsheets, through the same engine and helpers as the spreadsheet
// screen (apps/sheet-data.js, apps/sheet-meta.js, apps/sheet-xlsx.js). A
// write is one engine diff, made on the workbook as the server's log has it,
// exactly like an edit in the browser; the server orders it with everyone
// else's. Hidden sheets (where charts, filters and the like are kept) are
// never shown or written as cells.
import { Model } from '@ironcalc/wasm-xlsx'
import { loadModel, addSheet, sheetTextNow, colName, extent, timezone } from '../apps/sheet-data.js'
import { exportXlsx, importXlsx } from '../apps/sheet-xlsx.js'
import { copySheet } from '../apps/sheet-copy.js'
import { refreshPivots, readMeta } from '../apps/sheet-meta.js'
import {
  linksOf, linkFor, shownFormula, namesOther, typedNames, typedFormula, areasOf, usedAreas, usedLinks, addedAreas, firstValues, refreshLinks, linkedSpreadsheets,
} from '../apps/sheet-links.js'
import { applyOp, setupOf, visible, pick, area } from './sheet-ops.js'
import { parseCsv, toCsv, csvSnapshot } from '../lib/csv.js'
import { arg, frames, fromB64, toB64 } from './wire.js'

const MAX_CELLS = 200000

function open(args, fn) {
  const m = loadModel(frames(args))
  let out
  try {
    out = fn(m)
  } catch (e) {
    m.free()
    throw e
  }
  if (out && typeof out.then === 'function') return out.finally(() => m.free())
  m.free()
  return out
}

const rangeText = (r) => `${colName(r.c1)}${r.r1}:${colName(r.c2)}${r.r2}`

// cellInput turns a value into what typing it in the cell would be.
function cellInput(v, r, c) {
  if (typeof v === 'string') return v
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  if (Number.isFinite(v)) return String(v)
  throw new Error(`The value for ${colName(c)}${r} must be a string, number, boolean or null`)
}

// written ends a write: the diff it made and the new search text. Pivot
// tables are brought up to date first, as the spreadsheet screen does.
function written(m) {
  if (readMeta(m, 'pivot').length) refreshPivots(m)
  const diff = m.flushSendQueue()
  return { update: diff.length > 1 ? toB64(diff) : '', text: sheetTextNow(m) }
}

// find asks the server for a spreadsheet by its name or id: { doc, title }
// of the one that the caller can open.
async function find(name, call) {
  const got = await call('linkFind', { name })
  if (got?.problem === 'many') throw new Error(`More than one spreadsheet is called ${JSON.stringify(name)}; put the id of the one you mean in the brackets instead`)
  if (got?.problem === 'self') throw new Error(`${JSON.stringify(name)} is this spreadsheet itself; leave its name out`)
  if (!got?.doc) throw new Error(`There is no spreadsheet called ${JSON.stringify(name)} that you can open`)
  return got
}

// reads names what a write made the workbook read from other spreadsheets,
// for the server to allow and fetch.
const reads = (added) => (Object.keys(added).length ? { reads: added } : {})

function merge(all, more) {
  for (const [key, areas] of Object.entries(more)) all[key] = [...new Set([...(all[key] || []), ...areas])]
  return all
}

// snapshotted describes a workbook made from a file.
function snapshotted(bytes, skipped = []) {
  const m = Model.fromBytes(bytes, 'en')
  try {
    return { snapshot: toB64(bytes), text: sheetTextNow(m), skipped }
  } finally {
    m.free()
  }
}

export const sheetOps = {
  'sheet.read': (args) => open(args, (m) => {
    const sh = pick(m, args.sheet)
    const sheets = visible(m).map((s) => ({ name: s.name, index: s.index, ...extent(m, s.at) }))
    let ref
    if (args.range != null) ref = area(m, arg(args, 'range', 'string'), sh, 'range')
    else {
      const e = extent(m, sh.at)
      if (!e.rows) return { sheets, sheet: sh.name, range: '', values: [], formulas: [], csv: '' }
      ref = { sh, r1: 1, c1: 1, r2: e.rows, c2: e.cols }
    }
    const cells = (ref.r2 - ref.r1 + 1) * (ref.c2 - ref.c1 + 1)
    if (cells > MAX_CELLS) throw new Error(`${rangeText(ref)} has ${cells} cells; read at most ${MAX_CELLS} at a time`)
    const values = []
    const formulas = []
    const links = linksOf(m)
    for (let r = ref.r1; r <= ref.r2; r++) {
      const v = []
      const f = []
      for (let c = ref.c1; c <= ref.c2; c++) {
        v.push(m.getFormattedCellValue(ref.sh.at, r, c))
        f.push(shownFormula(m.getCellContent(ref.sh.at, r, c), links))
      }
      values.push(v)
      formulas.push(f)
    }
    return { sheets, sheet: ref.sh.name, range: rangeText(ref), values, formulas, csv: toCsv(values) }
  }),

  // Values are typed into cells as a person would type them: "=SUM(A1:A3)"
  // is a formula, "12" a number. null leaves a cell as it is, "" empties it.
  // "='[Rates]Jan'!A1" reads another spreadsheet; see sheet-links.js.
  'sheet.write': (args, call) => open(args, async (m) => {
    const sh = pick(m, args.sheet)
    if (args.clear != null) {
      const ref = area(m, arg(args, 'clear', 'string'), sh, 'clear')
      m.rangeClearContents(ref.sh.at, ref.r1, ref.c1, ref.r2, ref.c2)
      return written(m)
    }
    const at = area(m, arg(args, 'start', 'string'), sh, 'start')
    const rows = args.csv != null ? parseCsv(arg(args, 'csv', 'string')) : arg(args, 'values', 'array')
    if (rows.some((row) => !Array.isArray(row))) throw new Error('values must be an array of rows, each an array')
    if (at.r1 + rows.length - 1 > 1048576 || at.c1 + Math.max(0, ...rows.map((row) => row.length)) - 1 > 16384) throw new Error('Those values run past the edge of the sheet')
    const found = new Map()
    for (const name of new Set(rows.flat().filter(namesOther).flatMap(typedNames))) if (!linkFor(m, name)) found.set(name, await find(name, call))
    const added = {}
    rows.forEach((row, i) => row.forEach((v, j) => {
      const r = at.r1 + i
      const c = at.c1 + j
      if (v === null) return
      if (v === '') m.rangeClearContents(at.sh.at, r, c, r, c)
      else if (namesOther(v)) {
        const formula = typedFormula(m, v, found)
        merge(added, areasOf(formula))
        firstValues(m, areasOf(formula))
        m.setUserInput(at.sh.at, r, c, formula)
      } else m.setUserInput(at.sh.at, r, c, cellInput(v, r, c))
    }))
    return { ...written(m), ...reads(added) }
  }),

  'sheet.addSheet': (args) => open(args, (m) => {
    const name = arg(args, 'name', 'string').trim()
    if (!name) throw new Error('name must not be empty')
    if (m.getWorksheetsProperties().some((sh) => sh.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a sheet called ${JSON.stringify(name)}`)
    addSheet(m, name)
    return written(m)
  }),

  // Copies a sheet of the workbook in `from` into this one, or (`from` absent)
  // a sheet of this one beside itself.
  'sheet.copySheet': (args) => open(args, (m) => {
    const from = args.from ? loadModel(frames(args, 'from')) : m
    try {
      const before = usedAreas(m)
      const { name, skipped } = copySheet(from, pick(from, args.sheet).at, m, arg(args, 'name', 'string', true)?.trim())
      return { ...written(m), ...reads(addedAreas(before, usedAreas(m))), name, skipped }
    } finally {
      if (from !== m) from.free()
    }
  }),

  // The whole workbook as one snapshot, for a copy of the spreadsheet.
  'sheet.fold': (args) => open(args, (m) => ({ snapshot: toB64(m.toBytes()), linked: linksOf(m).length > 0 })),

  // Everything about the sheets beyond their cells: frozen panes, filters,
  // filter views, conditional formatting, data validation, pivot tables.
  'sheet.setup': (args) => open(args, (m) => ({ sheets: setupOf(m), linkedSpreadsheets: linkedSpreadsheets(usedLinks(m)) })),

  // A list of changes made as one edit; see sheet-ops.js for what each does.
  'sheet.ops': (args, call) => open(args, async (m) => {
    const ops = arg(args, 'ops', 'array')
    const before = usedAreas(m)
    const connected = []
    for (const op of ops) {
      if (op?.op === 'connectLink') op.found = await find(arg(op, 'to', 'string'), call)
    }
    const results = ops.map((op, i) => {
      try {
        const res = applyOp(m, op, args.sheet == null ? undefined : args.sheet)
        if (op.op === 'connectLink') connected.push(op.found.doc)
        return res
      } catch (e) {
        throw new Error(`ops[${i}] (${op?.op || 'no op'}): ${e.message}`)
      }
    })
    const after = usedAreas(m)
    const added = addedAreas(before, after)
    // Connecting is saying that all of it may be read.
    for (const l of linksOf(m)) if (connected.includes(l.doc) && after.has(l.key)) added[l.key] = [...after.get(l.key).keys()]
    return { ...written(m), ...reads(added), results }
  }),

  // Brings the values read from other spreadsheets up to date. The server
  // finds each and decides what may be read (server/links.go).
  'sheet.refreshLinks': (args, call) => open(args, async (m) => {
    const models = new Map()
    try {
      const links = await refreshLinks(m, async (link, areas) => {
        const { key, doc, title, file, tab } = link
        const got = await call('linkSource', { key, doc, title, file, tab, areas })
        if (!got?.state) return { problem: got?.problem || 'gone' }
        // The engine writes on it to read whole numbers, so each link has its own.
        const model = loadModel(frames(got))
        models.set(key, model)
        return { doc: got.doc, title: got.title, model }
      }, async (link, doc, tab, areas) => (await call('linkAllow', { key: link.key, title: link.title, file: link.file, doc, tab, areas }))?.refused || [])
      return { ...written(m), links }
    } finally {
      for (const model of models.values()) model.free()
    }
  }),

  // Pictures come from the server and go to it, which checks that each
  // belongs to the caller's organisation (as in slides.js).
  'sheet.xlsx': (args, call) => open(args, async (m) => ({
    xlsx: toB64(await exportXlsx(m, async (src) => {
      const got = await call('blob', { src })
      return got?.data ? { bytes: fromB64(got.data), mime: got.mime } : null
    })),
  })),

  'sheet.fromXlsx': async (args, call) => {
    const store = async (pic) => (await call('store', { name: pic.name, mime: pic.type, data: toB64(new Uint8Array(await pic.arrayBuffer())) }))?.url
    const { bytes, skipped, linked } = await importXlsx(fromB64(arg(args, 'xlsx', 'string')), arg(args, 'name', 'string', true) || 'Workbook', timezone, store)
    return { ...snapshotted(bytes, skipped), linked }
  },

  'sheet.fromCsv': (args) => snapshotted(csvSnapshot(arg(args, 'csv', 'string'), arg(args, 'name', 'string', true) || 'Workbook')),
}
