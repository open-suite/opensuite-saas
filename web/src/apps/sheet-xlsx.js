// Excel files in and out. The engine reads and writes cells, styles, frozen
// panes, conditional formatting and column widths itself; filters, data
// validation, notes, pictures and page settings live in our hidden sheet
// (sheet-meta.js), and charts in theirs (sheet-charts.js), so they are added
// to the file's XML on the way out and read from it on the way in
// (xlsx-charts.js, xlsx-notes.js, xlsx-links.js for cells of other
// workbooks, and here). What a file holds that has no
// place here is counted, and whoever imports it is told. Shared with the
// server's headless engine.
import JSZip from 'jszip'
import { Model } from '@ironcalc/wasm-xlsx'
import { chartSheetsOf } from './sheet-charts.js'
import { drawingParts, addDrawings, readDrawing } from './xlsx-charts.js'
import { addNotes, readNotes, readPage, withPage } from './xlsx-notes.js'
import { xml, unxml, insertBefore, relTargets } from './xlsx-parts.js'
import { takeLinks, addLinks, linksOut, writeLinks } from './xlsx-links.js'
import { Zip } from './zip-patch.js'
import { colName, extent } from './sheet-data.js'
import { metaSheets, readMeta, hiddenRows, columnValues, setFilter, addMeta, filterRange, engineCf, adoptEngineCf, MAXR } from './sheet-meta.js'
import { parseRange } from './sheet-charts.js'

const cells = (ref) => `${colName(ref.c1)}${ref.r1}:${colName(ref.c2)}${ref.r2}`
const quoted = (name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`)

// Where each sheet's XML is in the package, by sheet name.
async function sheetFiles(zip) {
  const wb = await zip.file('xl/workbook.xml')?.async('string')
  const rels = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  if (!wb || !rels) return new Map()
  const targets = new Map()
  for (const r of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(r[0])?.[1]
    const t = /\bTarget="([^"]+)"/.exec(r[0])?.[1]
    if (id && t) targets.set(id, t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, ''))
  }
  const out = new Map()
  for (const s of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = /\bname="([^"]*)"/.exec(s[0])?.[1]
    const rid = /\br:id="([^"]+)"/.exec(s[0])?.[1] || /\bid="([^"]+)"/.exec(s[0])?.[1]
    if (name != null && targets.has(rid)) out.set(unxml(name), targets.get(rid))
  }
  return out
}

const cfOps = { gt: 'greaterThan', gte: 'greaterThanOrEqual', lt: 'lessThan', lte: 'lessThanOrEqual', eq: 'equal', ne: 'notEqual' }

function autoFilterXml(m, f) {
  const cols = []
  for (const [col, c] of Object.entries(f.criteria || {})) {
    const id = +col - f.ref.c1
    if (id < 0 || +col > f.ref.c2) continue
    let inner = ''
    if (c.hidden?.length) {
      const shown = columnValues(m, f, +col).filter((v) => !c.hidden.includes(v.text))
      inner = `<filters${shown.some((v) => v.text === '') ? ' blank="1"' : ''}>${shown.filter((v) => v.text !== '').map((v) => `<filter val="${xml(v.text)}"/>`).join('')}</filters>`
    } else if (c.cond?.op) {
      const { op, a = '', b = '' } = c.cond
      const one = (o, v) => `<customFilter${o ? ` operator="${o}"` : ''} val="${xml(v)}"/>`
      if (op === 'empty') inner = '<filters blank="1"/>'
      else if (op === 'notEmpty') inner = `<customFilters>${one('notEqual', ' ')}</customFilters>`
      else if (op === 'contains') inner = `<customFilters>${one('', `*${a}*`)}</customFilters>`
      else if (op === 'notContains') inner = `<customFilters>${one('notEqual', `*${a}*`)}</customFilters>`
      else if (op === 'starts') inner = `<customFilters>${one('', `${a}*`)}</customFilters>`
      else if (op === 'ends') inner = `<customFilters>${one('', `*${a}`)}</customFilters>`
      else if (op === 'is') inner = `<customFilters>${one('', a)}</customFilters>`
      else if (op === 'between') inner = `<customFilters and="1">${one('greaterThanOrEqual', a)}${one('lessThanOrEqual', b)}</customFilters>`
      else if (cfOps[op]) inner = `<customFilters>${one(cfOps[op], a)}</customFilters>`
    }
    if (inner) cols.push(`<filterColumn colId="${id}">${inner}</filterColumn>`)
  }
  return `<autoFilter ref="${cells(filterRange(m, f))}">${cols.join('')}</autoFilter>`
}

const dvOps = { between: 'between', gt: 'greaterThan', gte: 'greaterThanOrEqual', lt: 'lessThan', lte: 'lessThanOrEqual', eq: 'equal', ne: 'notEqual' }

function validationXml(m, v) {
  const r = v.rule
  const help = v.help ? ` showInputMessage="1" prompt="${xml(v.help.slice(0, 255)).replace(/\n/g, '_x000a_')}"` : ''
  const base = `allowBlank="1" showErrorMessage="1" errorStyle="${v.strict ? 'stop' : 'warning'}"${help} sqref="${cells(v.ref)}"`
  const f = (s) => `<formula1>${xml(s)}</formula1>`
  const first = `${colName(v.ref.c1)}${v.ref.r1}`
  switch (r.type) {
    case 'any': return help && `<dataValidation allowBlank="1"${help} sqref="${cells(v.ref)}"/>`
    case 'list': return `<dataValidation type="list" ${base}>${f(`"${(r.values || []).filter(Boolean).join(',').replace(/"/g, '""')}"`)}</dataValidation>`
    case 'range': {
      const ref = parseRange(m, r.source, v.ref.sheet)
      if (!ref) return ''
      return `<dataValidation type="list" ${base}>${f(`${quoted(m.getWorksheetsProperties()[ref.sheet].name)}!$${colName(ref.c1)}$${ref.r1}:$${colName(ref.c2)}$${ref.r2}`)}</dataValidation>`
    }
    case 'checkbox': return `<dataValidation type="list" ${base}>${f('"TRUE,FALSE"')}</dataValidation>`
    case 'number': {
      const op = dvOps[r.op] || 'between'
      return `<dataValidation type="decimal" operator="${op}" ${base}>${f(r.a ?? '')}${op === 'between' ? `<formula2>${xml(r.b ?? '')}</formula2>` : ''}</dataValidation>`
    }
    case 'text': {
      const a = String(r.a ?? '').replace(/"/g, '""')
      const test = r.op === 'is' ? `EXACT(${first},"${a}")` : `${r.op === 'notContains' ? 'NOT(' : ''}ISNUMBER(SEARCH("${a}",${first}))${r.op === 'notContains' ? ')' : ''}`
      return `<dataValidation type="custom" ${base}>${f(test)}</dataValidation>`
    }
  }
  return ''
}

const AFTER_DV = /<(hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b|<\/worksheet>/
const AFTER_AF = /<(sortState|dataConsolidate|customSheetViews|mergeCells|phoneticPr|conditionalFormatting|dataValidations|hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|drawing|legacyDrawing|tableParts|extLst)\b|<\/worksheet>/

// exportXlsx is the workbook as Excel should see it: without our hidden
// sheets, with filters (rows hidden as they are here), data validation,
// notes, page settings, charts and pictures. image(src) resolves a stored
// picture's { bytes, mime }.
export async function exportXlsx(model, image) {
  const copy = Model.fromBytes(model.toBytes(), 'en')
  let bytes
  let drawings
  let links
  const extra = new Map() // sheet name -> { filter, validations, notes, page }
  try {
    drawings = drawingParts(copy)
    const props = copy.getWorksheetsProperties()
    for (const item of readMeta(copy)) {
      if (item.kind === 'page' ? item.ref : !item.ref || !['filter', 'validation', 'note'].includes(item.kind)) continue
      const sh = item.ref ? props[item.ref.sheet] : props.find((p) => p.sheet_id === item.sheet)
      if (sh?.state !== 'visible') continue
      const { name } = sh
      const e = extra.get(name) || { filter: null, validations: [], notes: [], page: null }
      if (item.kind === 'page') e.page = item
      else if (item.kind === 'note') e.notes.push(item)
      else if (item.kind === 'filter') {
        e.filter = { xml: autoFilterXml(copy, item), ref: item.ref, hidden: hiddenRows(copy, item) }
      } else e.validations.push(validationXml(copy, item))
      extra.set(name, e)
    }
    for (const e of extra.values()) {
      for (const r of e.filter?.hidden || []) copy.setRowsHidden(e.filter.ref.sheet, r, r, true)
    }
    // Our conditional formatting goes in as Excel's own rules; made here, in
    // one workbook, they keep their colours (see sheet-meta.js).
    engineCf(copy)
    links = linksOut(copy)
    const drop = [...new Set([...chartSheetsOf(copy), ...metaSheets(copy)])].sort((a, b) => b - a)
    for (const i of drop) copy.deleteSheet(i)
    bytes = copy.toXlsx()
  } finally {
    copy.free()
  }
  return addExtras(bytes, extra, drawings, image, links)
}

async function addExtras(bytes, extra, drawings, image, links) {
  const zip = new Zip(bytes)
  const files = await sheetFiles(zip)
  await addDrawings(zip, files, drawings, image)
  for (const [name, e] of extra) {
    const path = files.get(name)
    const file = path && zip.file(path)
    if (!file) continue
    let text = await file.async('string')
    if (e.filter) text = insertBefore(text, AFTER_AF, e.filter.xml)
    const dv = e.validations.filter(Boolean)
    if (dv.length) text = insertBefore(text, AFTER_DV, `<dataValidations count="${dv.length}">${dv.join('')}</dataValidations>`)
    if (e.page) text = withPage(text, e.page)
    zip.file(path, text)
  }
  await addNotes(zip, [...extra].filter(([name, e]) => e.notes.length && files.has(name)).map(([name, e]) => [files.get(name), e.notes]))
  if (links.length) await writeLinks(zip, links, files)
  await forgetStrings(zip, files.values())
  return zip.generate()
}

// The engine never forgets a text: its files keep every one ever typed in
// the workbook, and those of our hidden sheets, in the list that cells take
// theirs from. Whoever gets the file could read what was deleted before it
// was sent, so the ones no cell shows are emptied (the list is numbered).
async function forgetStrings(zip, paths) {
  const path = 'xl/sharedStrings.xml'
  const text = await zip.file(path)?.async('string')
  if (!text) return
  const used = new Set()
  for (const p of paths) {
    const cells = (await zip.file(p)?.async('string')) || ''
    for (const c of cells.matchAll(/<c\s[^>]*?\bt="s"[^>]*>\s*<v>(\d+)<\/v>/g)) used.add(+c[1])
  }
  let i = 0
  const next = text.replace(/<si>[\s\S]*?<\/si>|<si\/>/g, (si) => (used.has(i++) ? si : '<si><t></t></si>'))
  if (next !== text) zip.file(path, next)
}

// --- reading -----------------------------------------------------------------

const attr = (tag, name) => {
  const v = new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1]
  return v == null ? null : unxml(v)
}

function parseArea(m, sheet, text) {
  const ref = parseRange(m, text, sheet)
  return ref && ref.sheet === sheet ? ref : null
}

const fromCfOp = Object.fromEntries(Object.entries(cfOps).map(([k, v]) => [v, k]))

// Text rules go out as formulas (validationXml); these are those, read back.
function textRule(f) {
  const unq = (s) => s.replace(/""/g, '"')
  let x = /^EXACT\([A-Z]+\d+,"([\s\S]*)"\)$/.exec(f)
  if (x) return { type: 'text', op: 'is', a: unq(x[1]) }
  x = /^(NOT\()?ISNUMBER\(SEARCH\("((?:[^"]|"")*)",[A-Z]+\d+\)\)(\)?)$/.exec(f)
  return x && !!x[1] === !!x[3] ? { type: 'text', op: x[1] ? 'notContains' : 'contains', a: unq(x[2]) } : null
}

// readValidation reads one sheet's rules. Excel keeps those that point at
// another sheet apart, in an extension (x14) with the same meaning. Returns
// how many this app has no rule for; their help is kept.
function readValidation(m, sheet, text) {
  let left = 0
  for (const dv of text.matchAll(/<((?:x14:)?)dataValidation\b[^>]*?(?:\/>|>([\s\S]*?)<\/\1dataValidation>)/g)) {
    const tag = dv[0].slice(0, dv[0].indexOf('>') + 1)
    const body = dv[2] || ''
    const areas = attr(tag, 'sqref') || unxml(/<xm:sqref>([\s\S]*?)<\/xm:sqref>/.exec(body)?.[1] || '')
    const refs = areas.trim().split(/\s+/).map((t) => parseArea(m, sheet, t)).filter(Boolean)
    if (!refs.length) continue
    const formula = (n) => unxml((new RegExp(`<((?:x14:)?)formula${n}>([\\s\\S]*?)</\\1formula${n}>`).exec(body)?.[2] || '').replace(/<\/?xm:f>/g, ''))
    const f1 = formula(1)
    const f2 = formula(2)
    const type = attr(tag, 'type')
    const strict = (attr(tag, 'errorStyle') || 'stop') === 'stop'
    const said = (name) => (attr(tag, name) || '').replace(/_x000[aAdD]_/g, '\n').replace(/\n\n/g, '\n').trim()
    const help = [said('promptTitle'), said('prompt')].filter(Boolean).join('\n')
    let rule = null
    if (type === 'list') {
      if (/^".*"$/.test(f1)) {
        const values = f1.slice(1, -1).replace(/""/g, '"').split(',')
        rule = values.length === 2 && values.every((v) => /^(true|false)$/i.test(v)) ? { type: 'checkbox' } : { type: 'list', values }
      } else if (parseRange(m, f1, sheet)) rule = { type: 'range', source: f1.replace(/\$/g, '') }
    } else if (type === 'decimal' || type === 'whole') {
      const op = Object.entries(dvOps).find(([, v]) => v === (attr(tag, 'operator') || 'between'))?.[0]
      if (op && isFinite(Number(f1)) && isFinite(Number(f2))) rule = { type: 'number', op, a: f1, b: f2 }
    } else if (type === 'custom') rule = textRule(f1)
    if (!rule && type && type !== 'none') left++
    if (!rule && help) rule = { type: 'any' }
    if (rule) for (const ref of refs) addMeta(m, { kind: 'validation', rule, strict: rule.type === 'any' ? false : strict, help }, ref)
  }
  return left
}

const many = (n, one, more = one + 's') => (n === 1 ? (/^[aeiou]/.test(one) ? 'an ' : 'a ') + one : `${n} ${more}`)

// importExtras reads filters, data validation, notes, page settings, charts
// and pictures from an Excel file (its opened zip) into a workbook just made
// from it (Model.fromXlsx). Returns what was left out, in words.
async function importExtras(m, zip, store) {
  const rules = adoptEngineCf(m)
  const skipped = []
  const files = await sheetFiles(zip)
  const props = m.getWorksheetsProperties()
  for (const [name, path] of files) {
    const sheet = props.findIndex((p) => p.name === name)
    if (sheet < 0) continue
    const text = await zip.file(path)?.async('string')
    if (!text) continue
    const leave = (n, ...words) => n > 0 && skipped.push(`${many(n, ...words)} on “${name}”`)
    const left = await readDrawing(m, zip, sheet, path, text, store)
    leave(left.chart, 'chart')
    leave(left.picture, 'picture')
    leave(left.shape, 'shape')
    await readNotes(m, zip, sheet, path)
    readPage(m, sheet, text)
    if (props[sheet].state === 'visible') leave((text.match(/<cfRule\b/g) || []).length - (rules.get(sheet) || 0), 'conditional formatting rule')
    leave([...(await relTargets(zip, path)).values()].filter((t) => /pivotTables\//.test(t)).length, 'pivot table (its figures are here as plain cells)', 'pivot tables (their figures are here as plain cells)')
    const af = /<autoFilter\b[^>]*?(?:\/>|>([\s\S]*?)<\/autoFilter>)/.exec(text)
    if (af) {
      const ref = parseArea(m, sheet, attr(af[0], 'ref') || '')
      if (ref) {
        const criteria = {}
        for (const fc of (af[1] || '').matchAll(/<filterColumn\b[^>]*>([\s\S]*?)<\/filterColumn>/g)) {
          const col = ref.c1 + Number(attr(fc[0], 'colId') || 0)
          const body = fc[1]
          if (/<filters\b/.test(body)) {
            const keep = new Set([...body.matchAll(/<filter\b[^>]*\/?>/g)].map((x) => attr(x[0], 'val') ?? ''))
            if (/<filters\b[^>]*blank="(1|true)"/.test(body)) keep.add('')
            const all = columnValues(m, { ref }, col)
            criteria[col] = { hidden: all.map((v) => v.text).filter((t) => !keep.has(t)) }
          } else {
            const cfs = [...body.matchAll(/<customFilter\b[^>]*\/?>/g)].map((x) => ({ op: attr(x[0], 'operator') || 'equal', val: attr(x[0], 'val') ?? '' }))
            if (cfs.length === 2 && cfs[0].op === 'greaterThanOrEqual' && cfs[1].op === 'lessThanOrEqual') criteria[col] = { cond: { op: 'between', a: cfs[0].val, b: cfs[1].val } }
            else if (cfs.length) {
              const { op, val } = cfs[0]
              const star = /^\*(.*)\*$/.exec(val)
              const cond = op === 'notEqual' && val === ' ' ? { op: 'notEmpty' }
                : star ? { op: op === 'notEqual' ? 'notContains' : 'contains', a: star[1] }
                  : op === 'equal' && val.endsWith('*') ? { op: 'starts', a: val.slice(0, -1) }
                    : op === 'equal' && val.startsWith('*') ? { op: 'ends', a: val.slice(1) }
                      : fromCfOp[op] ? { op: fromCfOp[op], a: val } : null
              if (cond) criteria[col] = { cond }
            }
          }
        }
        // The engine kept the file's hidden rows; our filter decides now.
        const e = extent(m, sheet)
        if (e.rows > ref.r1) m.setRowsHidden(sheet, ref.r1 + 1, Math.min(MAXR, Math.max(ref.r2, e.rows)), false)
        setFilter(m, sheet, ref, criteria)
      }
    }
    leave(readValidation(m, sheet, text), 'data validation rule')
  }
  if (zip.file('xl/vbaProject.bin')) skipped.push('macros')
  return skipped
}

// The styles part is optional in a workbook (Excel opens files without one,
// and some exporters write them so) but the engine will not read a file
// that lacks it, so such a file is given the plain one the engine writes.
const PLAIN_STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="12"/><name val="Inter"/><family val="2"/><scheme val="minor"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf borderId="0" fillId="0" fontId="0" numFmtId="0"/></cellStyleXfs><cellXfs count="1"><xf xfId="0" borderId="0" fillId="0" fontId="0" numFmtId="0"/></cellXfs><cellStyles count="1"><cellStyle xfId="0" name="normal" builtinId="0"/></cellStyles><dxfs count="0"/></styleSheet>'

// unvalued: whether the file has formulas saved without their results, as
// programs that do not calculate write them. The engine takes the results
// from the file, so these would show as empty until the first edit.
async function unvalued(zip) {
  for (const path of (await sheetFiles(zip)).values()) {
    const text = await zip.file(path)?.async('string')
    if (text && /(?:<\/f>|<f\b[^>]*\/>)\s*(?:<v\s*\/>|<v>\s*<\/v>|<\/c>)/.test(text)) return true
  }
  return false
}

// importXlsx converts an Excel file to the engine's own format, with its
// filters, data validation, notes, page settings, charts and pictures.
// store(file) keeps a picture and resolves its address. Resolves { bytes,
// skipped: what was left out, in words, linked: whether cells read other
// workbooks }. A file it cannot read fails with a
// plain message, never the engine's own.
export async function importXlsx(bytes, name, tz, store) {
  let m
  let zip
  let taken
  try {
    zip = await JSZip.loadAsync(bytes)
    const plain = !zip.file('xl/styles.xml')
    if (plain) zip.file('xl/styles.xml', PLAIN_STYLES)
    taken = await takeLinks(zip, (await sheetFiles(zip)).values())
    if (plain || taken) bytes = await zip.generateAsync({ type: 'uint8array' })
    try {
      m = Model.fromXlsx(bytes, name, 'en', tz || 'UTC', 'en')
    } catch {
      m = Model.fromXlsx(bytes, name, 'en', 'UTC', 'en')
    }
  } catch (e) {
    console.warn('xlsx import:', e)
    throw new Error("This spreadsheet couldn't be opened. It may be damaged or not an Excel file.")
  }
  try {
    if (taken) addLinks(m, taken)
    else if (await unvalued(zip)) m.evaluate()
    // Every rule and note is an entry in a hidden sheet; calculating after
    // each took seconds in a file with a thousand rules.
    m.pauseEvaluation()
    const skipped = await importExtras(m, zip, store)
    m.resumeEvaluation()
    if (metaSheets(m).length || chartSheetsOf(m).length) m.evaluate()
    if (taken?.lost) skipped.push(many(taken.lost, 'reference to another file', 'references to other files'))
    return { bytes: m.toBytes(), skipped, linked: !!taken?.links.length }
  } finally {
    m.free()
  }
}
