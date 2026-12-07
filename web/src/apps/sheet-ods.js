// Reading an OpenDocument spreadsheet (.ods) into the engine's own format.
// The engine reads only Excel files, so the cells are read from the file's
// content.xml and typed in: values, text, and formulas the engine can read
// (OpenFormula references like [.A1:.B2] and [Sheet2.C3] are rewritten).
// Formatting is not carried over. Loaded only when such a file is imported.
import JSZip from 'jszip'
import { Model } from '@ironcalc/wasm-xlsx'

const T = 'urn:oasis:names:tc:opendocument:xmlns:table:1.0'
const O = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0'
const X = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0'
const MAX_ROWS = 100000
const MAX_COLS = 1000

const repeat = (el, what) => Math.max(1, parseInt(el.getAttributeNS(T, what) || '1', 10) || 1)

// formula turns "of:=SUM([.A1:.A3])" into "=SUM(A1:A3)", or null when it
// is in a form this cannot rewrite.
export function formula(f) {
  if (!f) return null
  let s = f.replace(/^[a-z]+:/i, '')
  if (!s.startsWith('=')) return null
  const ref = (sheet, cell) => (sheet ? `'${sheet.replace(/^\$/, '').replace(/^'|'$/g, '').replace(/'/g, "''")}'!` : '') + cell
  s = s.replace(/\[(\$?'?[^\].]*'?)\.(\$?[A-Z]+\$?\d+)(?::(\$?'?[^\].]*'?)\.(\$?[A-Z]+\$?\d+))?\]/g, (_, s1, c1, s2, c2) => ref(s1, c1) + (c2 ? ':' + (s2 && s2 !== s1 ? ref(s2, c2) : c2) : ''))
  if (s.includes('[')) return null
  // Arguments are separated by ";" outside quoted text.
  let out = ''
  let quoted = false
  for (const c of s) {
    if (c === '"') quoted = !quoted
    out += !quoted && c === ';' ? ',' : c
  }
  return out
}

function cellInput(cell) {
  const f = formula(cell.getAttributeNS(T, 'formula'))
  if (f) return f
  const type = cell.getAttributeNS(O, 'value-type')
  if (type === 'float' || type === 'percentage' || type === 'currency') return cell.getAttributeNS(O, 'value')
  if (type === 'boolean') return cell.getAttributeNS(O, 'boolean-value') === 'true' ? 'TRUE' : 'FALSE'
  if (type === 'date') return (cell.getAttributeNS(O, 'date-value') || '').slice(0, 10)
  return [...cell.getElementsByTagNameNS(X, 'p')].map((p) => p.textContent).join('\n')
}

export async function importOds(bytes, name, tz) {
  let dom
  try {
    const zip = await JSZip.loadAsync(bytes)
    const xml = await zip.file('content.xml').async('string')
    dom = new DOMParser().parseFromString(xml, 'application/xml')
    if (dom.querySelector('parsererror')) throw new Error('bad xml')
  } catch (e) {
    console.warn('ods import:', e)
    throw new Error("This spreadsheet couldn't be opened. It may be damaged or not an OpenDocument file.")
  }
  let m
  try {
    m = new Model(name || 'Workbook', 'en', tz || 'UTC', 'en')
  } catch {
    m = new Model(name || 'Workbook', 'en', 'UTC', 'en')
  }
  try {
    const tables = [...dom.getElementsByTagNameNS(T, 'table')]
    tables.forEach((table, i) => {
      if (i > 0) m.newSheet()
      try {
        m.renameSheet(i, table.getAttributeNS(T, 'name') || 'Sheet' + (i + 1))
      } catch {}
      let r = 1
      for (const row of table.getElementsByTagNameNS(T, 'table-row')) {
        if (r > MAX_ROWS) break
        const rows = repeat(row, 'number-rows-repeated')
        let c = 1
        const values = []
        for (const cell of row.children) {
          if (cell.namespaceURI !== T || (cell.localName !== 'table-cell' && cell.localName !== 'covered-table-cell')) continue
          const n = repeat(cell, 'number-columns-repeated')
          const v = cell.localName === 'table-cell' ? cellInput(cell) : ''
          if (v) for (let k = 0; k < n && c + k <= MAX_COLS; k++) values.push([c + k, v])
          c += n
        }
        // Long runs of empty rows (to the end of the sheet) only move on.
        for (let k = 0; k < (values.length ? rows : 0) && r + k <= MAX_ROWS; k++) {
          for (const [col, v] of values) m.setUserInput(i, r + k, col, v)
        }
        r += rows
      }
    })
    return m.toBytes()
  } finally {
    m.free()
  }
}
