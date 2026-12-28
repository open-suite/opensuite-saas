// Links to other workbooks in Excel files. A file writes them as [1]Jan!C9,
// where 1 is the first of its external links: a part that names the other
// file and keeps the last values read from it. Coming in, each becomes a
// link of ours (sheet-links.js) with those values; going out, ours become
// external links again.
import { addSheet, extent } from './sheet-data.js'
import { linksOf, ensureLink, linkTitle, usedAreas } from './sheet-links.js'
import { newId } from '../lib/util.js'
import { HEAD, NS_MAIN, NS_R, xml, unxml, attr, all, child, relId, relsPath, resolve, relTargets, addRel, addTypes } from './xlsx-parts.js'

const MAX_VALUES = 100000

// [1]Jan!, '[1]Week 1'! and '[Rates.xlsx]Week 1'! in a formula.
const REF = /"(?:[^"]|"")*"|'(?:[^'[\]]*[\\/])?\[([^\]]+)\]((?:[^']|'')+)'!|\[(\d+)\]([\p{L}\p{N}_.]+)!/gu

const fileName = (target) => {
  let t = target.split(/[\\/]/).pop()
  try {
    t = decodeURIComponent(t)
  } catch {}
  return t.replace(/[?#].*$/, '')
}

// readBooks lists the other workbooks a file links to, in its own numbering.
async function readBooks(zip) {
  const wb = await zip.file('xl/workbook.xml')?.async('string')
  const parts = await relTargets(zip, 'xl/workbook.xml')
  const out = []
  for (const [tag] of all(child(wb, 'externalReferences')?.[1], 'externalReference')) {
    const path = parts.get(relId(tag))
    const text = path && (await zip.file(path)?.async('string'))
    const [book, inner] = child(text, 'externalBook') || []
    const rels = path && (await zip.file(relsPath(path))?.async('string'))
    const target = [...(rels || '').matchAll(/<Relationship\b[^>]*>/g)].map((x) => x[0]).find((r) => attr(r, 'Id') === relId(book?.slice(0, book.indexOf('>') + 1)))
    if (!book || !target) {
      out.push(null) // a link to a program, or a damaged one; the numbers still count
      continue
    }
    const tabs = all(child(inner, 'sheetNames')?.[1], 'sheetName').map(([t]) => unxml(attr(t, 'val') ?? ''))
    const values = new Map(all(child(inner, 'sheetDataSet')?.[1], 'sheetData').map(([t, cells]) => [+attr(t.slice(0, t.indexOf('>') + 1), 'sheetId'), cells]))
    out.push({ file: fileName(unxml(attr(target, 'Target') || '')), tabs, values })
  }
  return out
}

function valueOf([tag, inner]) {
  const v = unxml(child(inner, 'v')?.[1] ?? '')
  const t = attr(tag.slice(0, tag.indexOf('>') + 1), 't') || 'n'
  if (t === 'str') return v && "'" + v
  if (t === 'b') return v === '1' ? 'TRUE' : 'FALSE'
  return v
}

// takeLinks rewrites a file's formulas, before the engine reads it, to read
// from hidden sheets that addLinks then makes. Returns what addLinks needs,
// or null when the file links to nothing.
export async function takeLinks(zip, sheetPaths) {
  const books = await readBooks(zip)
  const found = new Map() // "file\ntab" -> { key, file, tab, cells }
  let lost = 0
  const rewrite = (formula) => formula.replace(REF, (whole, a, b, c, d) => {
    if (whole[0] === '"') return whole
    const n = a ?? c
    const name = (b ?? d).replace(/''/g, "'")
    const book = /^\d+$/.test(n) ? books[+n - 1] : { file: n, tabs: [], values: new Map() }
    if (n === '0') return `'${name.replace(/'/g, "''")}'!` // this workbook itself
    if (!book) {
      lost++
      return whole
    }
    const i = book.tabs.findIndex((t) => t.toLowerCase() === name.toLowerCase())
    const tab = book.tabs[i] ?? name
    const id = `${book.file}\n${tab}`
    if (!found.has(id)) found.set(id, { key: '_link_' + newId(8), file: book.file, tab, cells: book.values.get(i) })
    return `${found.get(id).key}!`
  })
  const inTags = (text, tag) => text.replace(new RegExp(`(<${tag}(?:\\s[^>]*)?>)([^<]*\\[[^<]*)(</${tag}>)`, 'g'), (whole, open, f, close) => open + xml(rewrite(unxml(f))) + close)
  for (const [path, tag] of [...[...sheetPaths].map((p) => [p, 'f']), ['xl/workbook.xml', 'definedName']]) {
    const text = await zip.file(path)?.async('string')
    if (!text?.includes('[')) continue
    const next = inTags(text, tag)
    if (next !== text) zip.file(path, next)
  }
  return found.size || lost ? { links: [...found.values()], lost } : null
}

// addLinks makes the links takeLinks found, with the values the file kept.
export function addLinks(m, taken) {
  const open = m.getSelectedView().sheet
  m.pauseEvaluation()
  try {
    for (const { key, file, tab, cells } of taken.links) {
      ensureLink(m, { file, title: linkTitle(file), tab, key })
      const sheet = m.getWorksheetsProperties().findIndex((sh) => sh.name === key)
      let n = 0
      for (const cell of all(cells, 'cell')) {
        const at = /^([A-Z]+)(\d+)$/.exec(attr(cell[0].slice(0, cell[0].indexOf('>') + 1), 'r') || '')
        const v = at && valueOf(cell)
        if (!v || ++n > MAX_VALUES) continue
        m.setUserInput(sheet, +at[2], [...at[1]].reduce((c, ch) => c * 26 + ch.charCodeAt(0) - 64, 0), v)
      }
    }
  } finally {
    m.resumeEvaluation()
    m.evaluate()
  }
  m.setSelectedSheet(open)
}

// --- writing -----------------------------------------------------------------

// linksOut puts the hidden sheets of links last in a workbook about to be
// written (so taking them out of the file moves no other) and returns them.
// Those no formula reads are dropped.
export function linksOut(m) {
  const used = usedAreas(m)
  const out = []
  for (const l of linksOf(m)) {
    const at = m.getWorksheetsProperties().findIndex((sh) => sh.name === l.key)
    if (at < 0) continue
    if (!used.has(l.key)) {
      m.deleteSheet(at)
      continue
    }
    const cells = []
    const e = extent(m, at)
    for (let r = 1; r <= e.rows; r++) {
      const row = []
      for (const c of [...m.getColumnsWithData(at, r)].sort((a, b) => a - b)) {
        const text = m.getFormattedCellValue(at, r, c)
        if (text === '') continue
        const type = m.getCellType(at, r, c)
        row.push([c, type === 1 ? m.getCellContent(at, r, c) : text, type === 1 ? '' : type === 4 ? 'b' : type === 16 ? 'e' : 'str'])
      }
      if (row.length) cells.push([r, row])
    }
    m.moveSheet(at, m.getWorksheetsProperties().length - 1)
    out.push({ ...l, cells })
  }
  return out
}

const col = (c) => {
  let s = ''
  for (; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s
  return s
}

// writeLinks turns the hidden sheets of links in a written file into Excel's
// external links.
export async function writeLinks(zip, links, sheetFiles) {
  const books = []
  for (const l of links) {
    let b = books.find((x) => x.title === l.title)
    if (!b) books.push((b = { title: l.title, file: l.file || l.title.replace(/[\\/:*?"<>|]/g, '_') + '.xlsx', tabs: [] }))
    b.tabs.push(l)
  }
  const refs = new Map()
  books.forEach((b, i) => b.tabs.forEach((l) => refs.set(l.key, `'[${i + 1}]${l.tab.replace(/'/g, "''")}'!`)))
  const named = (text) => text.replace(/(?:'|&apos;)?(_link_[a-z0-9]{8})(?:'|&apos;)?!/g, (whole, key) => (refs.has(key) ? xml(refs.get(key)) : whole))

  for (const [name, path] of sheetFiles) {
    if (refs.has(name)) continue
    const text = await zip.file(path).async('string')
    if (text.includes('_link_')) zip.file(path, named(text))
  }
  let wb = await zip.file('xl/workbook.xml').async('string')
  let rels = await zip.file(relsPath('xl/workbook.xml')).async('string')
  let types = await zip.file('[Content_Types].xml').async('string')
  for (const key of refs.keys()) {
    const path = sheetFiles.get(key)
    const tag = all(wb, 'sheet').map(([t]) => t).find((t) => unxml(attr(t, 'name') || '') === key)
    wb = wb.replace(tag, '')
    rels = rels.replace(/<Relationship\b[^>]*\/>/g, (r) => (resolve('xl/workbook.xml', attr(r, 'Target') || '') === path ? '' : r))
    types = types.replace(/<Override\b[^>]*\/>/g, (t) => (attr(t, 'PartName') === '/' + path ? '' : t))
    zip.remove(path)
  }
  zip.file(relsPath('xl/workbook.xml'), rels)
  zip.file('[Content_Types].xml', types)
  const ids = []
  for (const [i, b] of books.entries()) {
    const path = `xl/externalLinks/externalLink${i + 1}.xml`
    const names = b.tabs.map((l) => `<sheetName val="${xml(l.tab)}"/>`).join('')
    const data = b.tabs.map((l, n) => `<sheetData sheetId="${n}">${l.cells.map(([r, row]) => `<row r="${r}">${row.map(([c, v, t]) => `<cell r="${col(c)}${r}"${t ? ` t="${t}"` : ''}><v>${xml(t === 'b' ? (v === 'TRUE' ? 1 : 0) : v)}</v></cell>`).join('')}</row>`).join('')}</sheetData>`).join('')
    zip.file(path, `${HEAD}<externalLink xmlns="${NS_MAIN}"><externalBook xmlns:r="${NS_R}" r:id="rId1"><sheetNames>${names}</sheetNames><sheetDataSet>${data}</sheetDataSet></externalBook></externalLink>`)
    zip.file(relsPath(path), `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${NS_R}/externalLinkPath" Target="${xml(encodeURI(b.file))}" TargetMode="External"/></Relationships>`)
    ids.push(await addRel(zip, 'xl/workbook.xml', 'externalLink', `externalLinks/externalLink${i + 1}.xml`))
    await addTypes(zip, [`<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml"/>`])
  }
  const list = `<externalReferences>${ids.map((id) => `<externalReference xmlns:r="${NS_R}" r:id="${id}"/>`).join('')}</externalReferences>`
  zip.file('xl/workbook.xml', named(wb).replace('</sheets>', '</sheets>' + list))
}
