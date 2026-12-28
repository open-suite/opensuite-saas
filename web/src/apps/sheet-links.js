// Cells that read from another spreadsheet, typed as ='[Rates]Jan'!C9.
//
// The engine knows one workbook. So each sheet that is read from has a
// hidden sheet here, _link_xxxxxxxx, holding the last values of just the
// cells the formulas use, at the same addresses, and the formula reads that:
// =_link_xxxxxxxx!C9. An item in the hidden settings sheet (sheet-meta.js,
// kind "link") says which spreadsheet and sheet it stands for. Formulas are
// translated where people meet them: shown (shownFormula), typed
// (typedFormula) and in Excel files (xlsx-links.js).
//
// The values are brought by the server, which checks who may read what
// (server/links.go) and runs refreshLinks here. Nobody else writes them, but
// anyone who may edit the spreadsheet can: they are as trustworthy as any
// other cell in it. Shared with the headless engine.
import { newId } from '../lib/util.js'
import { addSheet, colName, extent } from './sheet-data.js'
import { addMeta, readMeta, updateMeta, removeMeta } from './sheet-meta.js'

const KEY = '_link_[a-z0-9]{8}'
const USE = new RegExp(`'?(${KEY})'?!`, 'g')
const AREA = new RegExp(`(${KEY})'?!(?:\\$?([A-Z]{1,3})\\$?(\\d+)(?::\\$?([A-Z]{1,3})\\$?(\\d+))?|\\$?([A-Z]{1,3}):\\$?([A-Z]{1,3})|\\$?(\\d+):\\$?(\\d+))`, 'g')
const MAX_CELLS = 100000 // read from one sheet of another spreadsheet
export const LOADING = 'Loading…'

const MAXR = 1048576
const MAXC = 16384
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
const colIndex = (name) => [...name].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0)
const sheetNamed = (m, name) => m.getWorksheetsProperties().findIndex((sh) => sh.name === name)

export const isLinked = (formula) => typeof formula === 'string' && formula.startsWith('=') && formula.includes('_link_')

// A spreadsheet's name as it can stand in brackets, without the ending a
// file of it would have.
const sameName = (a, b) => nameKey(a) === nameKey(b)
export const linkTitle = (title) => (title || 'Untitled').replace(/\.(xlsx|xlsm|xls|ods)$/i, '').replace(/\[/g, '(').replace(/\]/g, ')')

// nameKey is what two names of one spreadsheet have in common: files are
// named "Staff-rates.xlsx" and what is made from them "Staff rates". The
// server compares the same way (linkName in server/links.go).
export const nameKey = (title) => linkTitle(title).replace(/[-_\s]+/g, ' ').trim().toLowerCase()

// linksOf lists the links; cache and rev are readMeta's.
export const linksOf = (m, cache, rev) => readMeta(m, 'link', cache, rev)

const reference = (l) => `'[${l.title.replace(/'/g, "''")}]${l.tab.replace(/'/g, "''")}'!`

// shownFormula is a formula as people read and type it.
export function shownFormula(text, links) {
  if (!isLinked(text)) return text
  return text.replace(USE, (all, key) => {
    const l = links.find((x) => x.key === key)
    return l ? reference(l) : all
  })
}

// References to other spreadsheets in a typed formula, texts in it skipped.
const TYPED = /"(?:[^"]|"")*"|'\[((?:[^\]']|'')+)\]((?:[^']|'')+)'!|\[([^\][]+)\]([\p{L}\p{N}_.]+)!/gu

export const namesOther = (text) => typeof text === 'string' && text.startsWith('=') && [...text.matchAll(TYPED)].some((x) => x[0][0] !== '"')

// typedNames lists the spreadsheets a typed formula reads.
export const typedNames = (text) => [...new Set([...text.matchAll(TYPED)].filter((x) => x[0][0] !== '"').map((x) => (x[1] ?? x[3]).replace(/''/g, "'")))]

// typedFormula turns a typed formula into the engine's, making the links it
// needs. `found` maps each of typedNames to { doc, title }; one that is
// linked already needs none.
export function typedFormula(m, text, found) {
  return text.replace(TYPED, (all, a, b, c, d) => {
    if (all[0] === '"') return all
    const name = (a ?? c).replace(/''/g, "'")
    const tab = (b ?? d).replace(/''/g, "'")
    const known = linkFor(m, name)
    const to = found.get(name) || known
    if (!to) throw new Error(`There is no spreadsheet called “${name}” that you can open.`)
    return `${ensureLink(m, { doc: to.doc, file: to.file || '', title: to.title, tab })}!`
  })
}

// linkFor is a link here to the spreadsheet of that name (or id), if any.
export const linkFor = (m, name) => linksOf(m).find((l) => (l.doc && l.doc === name) || sameName(l.title, name))

// ensureLink finds or makes the link to one sheet of one spreadsheet and
// returns its key.
export function ensureLink(m, { doc = '', file = '', title, tab, key = '_link_' + newId(8) }) {
  const links = linksOf(m)
  const mates = links.filter((l) => (doc ? l.doc === doc : !l.doc && sameName(l.file || l.title, file || title)))
  const known = mates.find((l) => same(l.tab, tab))
  if (known) return known.key
  addSheet(m, key)
  m.hideSheet(m.getWorksheetsProperties().length - 1)
  addMeta(m, { kind: 'link', key, doc, file, title: mates[0]?.title || freeTitle(links, linkTitle(title || file)), tab, tabId: 0, problem: doc ? '' : 'unconnected' })
  return key
}

// Two spreadsheets may have one name; here each needs its own.
function freeTitle(links, title) {
  let out = title
  for (let n = 2; links.some((l) => same(l.title, out)); n++) out = `${title} (${n})`
  return out
}

// areasIn adds the areas a formula reads through links: key -> Map(text -> area).
function areasIn(text, out) {
  for (const x of text.matchAll(AREA)) {
    let r
    if (x[2]) r = { r1: +x[3], c1: colIndex(x[2]), r2: +(x[5] || x[3]), c2: colIndex(x[4] || x[2]) }
    else if (x[6]) r = { r1: 1, c1: colIndex(x[6]), r2: MAXR, c2: colIndex(x[7]) }
    else r = { r1: +x[8], c1: 1, r2: +x[9], c2: MAXC }
    r = { r1: Math.min(r.r1, r.r2), c1: Math.min(r.c1, r.c2), r2: Math.max(r.r1, r.r2), c2: Math.max(r.c1, r.c2) }
    if (!out.has(x[1])) out.set(x[1], new Map())
    out.get(x[1]).set(`${colName(r.c1)}${r.r1}:${colName(r.c2)}${r.r2}`, r)
  }
  return out
}

const listed = (areas) => Object.fromEntries([...areas].map(([key, a]) => [key, [...a.keys()]]))

// areasOf is what one formula reads through links: { key: ["A1:A1", ...] }.
export const areasOf = (formula) => listed(areasIn(formula, new Map()))

// addedAreas is what `after` (usedAreas) reads that `before` did not. The
// server lets a spreadsheet read just what a person added to it.
export function addedAreas(before, after) {
  const out = {}
  for (const [key, areas] of after) {
    const more = [...areas.keys()].filter((text) => !before.get(key)?.has(text))
    if (more.length) out[key] = more
  }
  return out
}

// eachLinked calls fn(sheet, row, column, formula) for every cell that reads
// from another spreadsheet.
function eachLinked(m, fn) {
  m.getWorksheetsProperties().forEach((sh, s) => {
    if (sh.state !== 'visible') return
    const rows = new Set()
    for (let c = 1; c <= 60; c++) for (const r of m.getRowsWithData(s, c)) rows.add(r)
    for (const r of rows) {
      for (const c of m.getColumnsWithData(s, r)) {
        const text = m.getCellContent(s, r, c)
        if (isLinked(text)) fn(s, r, c, text)
      }
    }
  })
}

// usedAreas is what the workbook's formulas and names read through links.
export function usedAreas(m) {
  const out = new Map()
  eachLinked(m, (s, r, c, text) => areasIn(text, out))
  for (const d of m.getDefinedNameList()) areasIn(d.formula, out)
  return out
}

// usedLinks lists the links something still reads.
export function usedLinks(m) {
  const used = usedAreas(m)
  return linksOf(m).filter((l) => used.has(l.key))
}

// inputsOf reads cells as what to type to get the same values elsewhere:
// numbers whole, whatever their format shows, and texts as texts. It writes
// on `m`, so m is a workbook nobody keeps.
function inputsOf(m, sheet, cells) {
  const out = new Map()
  const numbers = []
  for (const [r, c] of cells) {
    const content = m.getCellContent(sheet, r, c)
    if (content === '') continue
    const type = m.getCellType(sheet, r, c)
    const text = m.getFormattedCellValue(sheet, r, c)
    if (type === 1) {
      if (Number.isFinite(Number(content))) out.set(`${r},${c}`, content)
      else numbers.push([r, c])
    } else if (type === 2) text && out.set(`${r},${c}`, "'" + text)
    else if (text) out.set(`${r},${c}`, text)
  }
  if (numbers.length) {
    const name = m.getWorksheetsProperties()[sheet].name.replace(/'/g, "''")
    m.pauseEvaluation()
    m.newSheet()
    const at = m.getWorksheetsProperties().length - 1
    numbers.forEach(([r, c], i) => m.setUserInput(at, i + 1, 1, `='${name}'!${colName(c)}${r}&""`))
    m.resumeEvaluation()
    m.evaluate()
    numbers.forEach(([r, c], i) => out.set(`${r},${c}`, m.getFormattedCellValue(at, i + 1, 1)))
  }
  return out
}

// cellsOf lists the cells of some areas that a sheet has anything in.
function cellsOf(m, sheet, areas) {
  const e = extent(m, sheet)
  const out = new Map()
  for (const a of areas) {
    for (let r = a.r1; r <= Math.min(a.r2, e.rows); r++) {
      for (let c = a.c1; c <= Math.min(a.c2, e.cols); c++) {
        out.set(`${r},${c}`, [r, c])
        if (out.size > MAX_CELLS) throw new Error(`A formula reads more than ${MAX_CELLS} cells of another spreadsheet`)
      }
    }
  }
  return [...out.values()]
}

const holds = (areas, r, c) => areas.some((a) => r >= a.r1 && r <= a.r2 && c >= a.c1 && c <= a.c2)

// The engine tells 15 digits of a number it holds.
const digits = (v) => (v.trim() === '' ? NaN : Number(Number(v).toPrecision(15)))
const alike = (now, want) => now === want || "'" + now === want || digits(now) === digits(want)

// setValues makes a link's hidden sheet hold `want` (inputsOf) and nothing
// else, except in the areas `kept`, which stay as they are.
function setValues(m, key, want, kept = []) {
  const sheet = sheetNamed(m, key)
  if (sheet < 0) return
  const e = extent(m, sheet)
  for (let r = 1; r <= e.rows; r++) {
    for (const c of m.getColumnsWithData(sheet, r)) {
      if (!want.has(`${r},${c}`) && !holds(kept, r, c) && m.getCellContent(sheet, r, c) !== '') m.setUserInput(sheet, r, c, '')
    }
  }
  for (const [at, v] of want) {
    const [r, c] = at.split(',').map(Number)
    if (!alike(m.getCellContent(sheet, r, c), v)) m.setUserInput(sheet, r, c, v)
  }
}

// together makes a run of changes and calculates once, at the end.
export function together(m, fn) {
  m.pauseEvaluation()
  try {
    return fn()
  } finally {
    m.resumeEvaluation()
    m.evaluate()
  }
}

// firstValues fills cells that formulas have just begun to read ({ key:
// [area] }): from src(doc), a copy of the other workbook this device holds
// (it is written on and freed), or saying they are on their way. A range on
// its way has an error in it, so that no total is shown without it.
export function firstValues(m, added, src) {
  const links = linksOf(m)
  for (const [key, texts] of Object.entries(added)) {
    const areas = areasIn(texts.map((t) => `${key}!${t}`).join(' '), new Map()).get(key)
    const sheet = sheetNamed(m, key)
    const link = links.find((l) => l.key === key)
    if (sheet < 0 || !link) continue
    const from = link.doc ? src?.(link.doc) : null
    const tab = from ? from.getWorksheetsProperties().findIndex((sh) => sh.state === 'visible' && same(sh.name, link.tab)) : -1
    const want = tab >= 0 ? inputsOf(from, tab, cellsOf(from, tab, areas.values())) : new Map()
    const open = (r, c) => ['', LOADING].includes(m.getCellContent(sheet, r, c))
    if (tab < 0) {
      for (const a of areas.values()) {
        if (a.r1 === a.r2 && a.c1 === a.c2) want.set(`${a.r1},${a.c1}`, want.get(`${a.r1},${a.c1}`) || LOADING)
        else {
          const at = firstOpen(a, open)
          if (at) want.set(at, '#N/A')
        }
      }
    }
    together(m, () => {
      for (const [at, v] of want) {
        const [r, c] = at.split(',').map(Number)
        if (open(r, c)) m.setUserInput(sheet, r, c, v)
      }
    })
    from?.free()
  }
}

// firstOpen is the first cell of an area that has no value yet, "row,column".
function firstOpen(a, open) {
  for (let r = a.r1, n = 0; r <= a.r2; r++) for (let c = a.c1; c <= a.c2 && n < 5000; c++, n++) if (open(r, c)) return `${r},${c}`
  return null
}

// refreshLinks brings every link's values up to date. source(link, areas)
// resolves { doc, title, model } of the spreadsheet a link stands for (the
// caller frees the models), or { problem }; allow(link, doc, tabId, areas)
// resolves the areas that may not be read. Returns the links in use:
// [{ key, doc, file, title, tab, tabId, problem, areas }].
export async function refreshLinks(m, source, allow) {
  const used = usedAreas(m)
  const out = []
  for (const link of linksOf(m)) {
    const areas = used.get(link.key)
    if (!areas) continue // its formulas are gone; Undo may bring them back
    const patch = { problem: '' }
    const src = await source(link, [...areas.keys()])
    if (src.doc) {
      Object.assign(patch, { doc: src.doc })
      const others = linksOf(m).filter((l) => l.doc !== src.doc && l.key !== link.key && !(link.file && l.file === link.file))
      patch.title = freeTitle(others, linkTitle(src.title))
    }
    if (src.problem) patch.problem = src.problem
    else {
      const tabs = src.model.getWorksheetsProperties()
      let tab = link.tabId ? tabs.findIndex((sh) => sh.state === 'visible' && sh.sheet_id === link.tabId) : -1
      if (tab < 0) tab = tabs.findIndex((sh) => sh.state === 'visible' && same(sh.name, link.tab))
      if (tab < 0) patch.problem = 'sheet'
      else {
        patch.tab = tabs[tab].name
        patch.tabId = tabs[tab].sheet_id
        const refused = new Set(await allow(link, src.doc, patch.tabId, [...areas.keys()]))
        const may = [...areas].filter(([text]) => !refused.has(text)).map(([, a]) => a)
        const not = [...areas].filter(([text]) => refused.has(text)).map(([, a]) => a)
        if (not.length) patch.problem = 'access'
        const want = inputsOf(src.model, tab, cellsOf(src.model, tab, may))
        together(m, () => setValues(m, link.key, want, not))
      }
    }
    if (patch.problem) settleLoading(m, link.key)
    updateMeta(m, link, patch)
    const { key, doc, file, title, tab, tabId, problem } = { ...link, ...patch }
    out.push({ key, doc, file, title, tab, tabId, problem, areas: [...areas.keys()] })
  }
  return out
}

// What was on its way and will not come shows as not available.
function settleLoading(m, key) {
  const sheet = sheetNamed(m, key)
  const e = extent(m, sheet)
  for (let r = 1; r <= e.rows; r++) for (const c of m.getColumnsWithData(sheet, r)) if (m.getCellContent(sheet, r, c) === LOADING) m.setUserInput(sheet, r, c, '#N/A')
}

// The links to one spreadsheet, as people think of them: one entry each.
export function linkedSpreadsheets(links) {
  const out = new Map()
  for (const l of links) {
    const e = out.get(l.title) || { title: l.title, doc: l.doc, file: l.file, tabs: [], problem: '' }
    if (!e.tabs.includes(l.tab)) e.tabs.push(l.tab)
    e.problem ||= l.problem
    out.set(l.title, e)
  }
  return [...out.values()]
}

// Why a link's values are not up to date, for people.
export const linkProblems = {
  unconnected: 'Not connected. It shows the last values it had.',
  many: 'More than one spreadsheet has this name. Choose which one.',
  gone: 'That spreadsheet was deleted. The last values are kept.',
  sheet: 'That spreadsheet has no sheet of this name.',
  access: 'Whoever linked it can no longer open it, or its link was changed. The last values are kept.',
}

// connectLinks makes the links called `title` read from another spreadsheet.
export function connectLinks(m, title, to) {
  const links = linksOf(m)
  const mine = links.filter((l) => same(l.title, title))
  if (!mine.length) throw new Error(`No linked spreadsheet is called ${JSON.stringify(title)}`)
  const name = freeTitle(links.filter((l) => !mine.includes(l) && l.doc !== to.doc), linkTitle(to.title))
  for (const l of mine) updateMeta(m, l, { doc: to.doc, title: name, tabId: 0, problem: '' })
}

// breakLinks turns every formula that reads the spreadsheet called `title`
// into the value it shows now, and forgets the spreadsheet. `copy` is the
// same workbook again, which is written on. Returns how many cells changed.
export function breakLinks(m, title, copy) {
  const mine = linksOf(m).filter((l) => same(l.title, title))
  if (!mine.length) throw new Error(`No linked spreadsheet is called ${JSON.stringify(title)}`)
  const keys = mine.map((l) => l.key)
  const bySheet = new Map()
  eachLinked(m, (s, r, c, text) => {
    if (keys.some((k) => text.includes(k))) bySheet.set(s, [...(bySheet.get(s) || []), [r, c]])
  })
  let n = 0
  for (const [s, cells] of bySheet) {
    const values = inputsOf(copy, s, cells)
    for (const [r, c] of cells) {
      const { num_fmt: format } = m.getCellStyle(s, r, c).style
      m.setUserInput(s, r, c, values.get(`${r},${c}`) ?? '')
      if (m.getCellStyle(s, r, c).style.num_fmt !== format) m.updateRangeStyle({ sheet: s, row: r, column: c, width: 1, height: 1 }, 'num_fmt', format)
      n++
    }
  }
  const named = usedAreas(m)
  for (const key of keys) {
    if (named.has(key)) continue // a name still reads it
    removeMeta(m, linksOf(m).find((l) => l.key === key))
    m.deleteSheet(sheetNamed(m, key))
  }
  return n
}

// bringLinks gives workbook `m` the links that formulas copied from another
// workbook use, with the values they have there.
export function bringLinks(from, m, formulas) {
  const areas = new Map()
  for (const f of formulas) if (isLinked(f)) areasIn(f, areas)
  for (const link of linksOf(from)) {
    if (!areas.has(link.key) || sheetNamed(m, link.key) >= 0) continue
    const { key, doc, file, title, tab } = link
    // Its own key, so the formulas need no change.
    addSheet(m, key)
    m.hideSheet(m.getWorksheetsProperties().length - 1)
    const links = linksOf(m)
    const mate = links.find((l) => (doc ? l.doc === doc : !l.doc && sameName(l.file || l.title, file || title)))
    addMeta(m, { kind: 'link', key, doc, file, title: mate?.title || freeTitle(links, title), tab, tabId: 0, problem: link.problem })
    const at = sheetNamed(from, key)
    const to = sheetNamed(m, key)
    const e = extent(from, at)
    for (let r = 1; r <= e.rows; r++) for (const c of from.getColumnsWithData(at, r)) m.setUserInput(to, r, c, from.getCellContent(at, r, c))
  }
}
