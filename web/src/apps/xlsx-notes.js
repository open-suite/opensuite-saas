// Notes and page settings in Excel files. The engine writes neither, so a
// download gets each sheet's notes (sheet-meta.js) as a comments part and the
// drawing Excel shows them in, and its page settings as the elements it
// keeps them in; an upload reads both back. Used by sheet-xlsx.js.
import { colName } from './sheet-data.js'
import { parseRange } from './sheet-charts.js'
import { addMeta } from './sheet-meta.js'
import { HEAD, NS_MAIN, xml, unxml, insertBefore, addRel, addTypes, attr, child, all, relTargets } from './xlsx-parts.js'

const CT_COMMENTS = 'application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml'
const CT_VML = 'application/vnd.openxmlformats-officedocument.vmlDrawing'

// --- notes -------------------------------------------------------------------

function commentsXml(notes) {
  const authors = [...new Set(notes.map((n) => n.author || ''))]
  return `${HEAD}<comments xmlns="${NS_MAIN}"><authors>${authors.map((a) => `<author>${xml(a)}</author>`).join('')}</authors><commentList>` +
    notes.map((n) => `<comment ref="${colName(n.ref.c1)}${n.ref.r1}" authorId="${authors.indexOf(n.author || '')}"><text><r><t xml:space="preserve">${xml(n.text)}</t></r></text></comment>`).join('') +
    '</commentList></comments>'
}

// The box Excel shows each note in: beside its cell, hidden until pointed at.
function vmlXml(notes) {
  return '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
    '<o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout>' +
    '<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>' +
    notes.map((n, i) => {
      const lines = n.text.split('\n').reduce((sum, l) => sum + Math.ceil((l.length + 1) / 26), 0)
      const row = n.ref.r1 - 1
      const col = n.ref.c1 - 1
      return `<v:shape id="_x0000_s${1025 + i}" type="#_x0000_t202" style="position:absolute;visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"></div></v:textbox>` +
        `<x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:Anchor>${col + 1}, 15, ${Math.max(0, row - 1)}, 10, ${col + 3}, 15, ${Math.max(0, row - 1) + Math.max(4, lines + 1)}, 4</x:Anchor><x:AutoFill>False</x:AutoFill><x:Row>${row}</x:Row><x:Column>${col}</x:Column></x:ClientData></v:shape>`
    }).join('') + '</xml>'
}

const AFTER_LEGACY = /<(legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b|<\/worksheet>/

// addNotes writes the notes of sheets into the zip of an Excel file: `notes`
// is a list of [the sheet's part, its notes].
export async function addNotes(zip, notes) {
  const types = []
  let n = 0
  for (const [path, list] of notes) {
    n++
    zip.file(`xl/comments${n}.xml`, commentsXml(list))
    zip.file(`xl/drawings/vmlDrawing${n}.vml`, vmlXml(list))
    types.push(`<Default Extension="vml" ContentType="${CT_VML}"/>`, `<Override PartName="/xl/comments${n}.xml" ContentType="${CT_COMMENTS}"/>`)
    await addRel(zip, path, 'comments', `../comments${n}.xml`)
    const id = await addRel(zip, path, 'vmlDrawing', `../drawings/vmlDrawing${n}.vml`)
    zip.file(path, insertBefore(await zip.file(path).async('string'), AFTER_LEGACY, `<legacyDrawing r:id="${id}"/>`))
  }
  if (types.length) await addTypes(zip, types)
}

// A comment thread is kept twice in a file: as itself, and as a note for
// programs that do not know threads, which opens with an explanation.
const threaded = (text) => (/^\[Threaded comment\]/.test(text) ? text.replace(/^[\s\S]*?\nComment:\s*/, '').replace(/\n\s*Reply:\s*/g, '\n\n') : text)

export async function readNotes(m, zip, sheet, path) {
  for (const target of (await relTargets(zip, path)).values()) {
    if (!/(^|\/)comments[^/]*\.xml$/i.test(target)) continue
    const text = await zip.file(target)?.async('string')
    const authors = all(child(text, 'authors')?.[1], 'author').map((x) => unxml(x[1]))
    for (const [tag, body] of all(text, 'comment')) {
      const ref = parseRange(m, attr(tag, 'ref'), sheet)
      // Phonetic guides (rPh) repeat the text beside it.
      const said = all(body.replace(/<((?:[\w.-]+:)?)rPh\b[\s\S]*?<\/\1rPh>/g, ''), 't').map((x) => unxml(x[1])).join('')
      const note = threaded(said.replace(/\r\n?/g, '\n')).trim()
      if (ref && note) addMeta(m, { kind: 'note', text: note, author: authors[Number(attr(tag, 'authorId') || 0)] || '' }, ref)
    }
  }
}

// --- page settings --------------------------------------------------------------

const num = (v) => (v == null || !isFinite(Number(v)) ? undefined : Number(v))
const SIDES = ['left', 'right', 'top', 'bottom', 'header', 'footer']
const OPTIONS = ['horizontalCentered', 'verticalCentered', 'headings', 'gridLines']

export function readPage(m, sheet, text) {
  const setup = child(text, 'pageSetup')?.[0]
  const margins = child(text, 'pageMargins')?.[0]
  const options = child(text, 'printOptions')?.[0]
  const hf = child(text, 'headerFooter')
  const fit = /^(1|true)$/.test(attr(child(text, 'pageSetUpPr')?.[0], 'fitToPage') || '')
  if (!setup && !options && !hf?.[1] && !fit) return
  const page = {
    orientation: attr(setup, 'orientation') === 'landscape' ? 'landscape' : 'portrait',
    // Fitted to pages: how many each way, 0 for as many as it takes.
    fitToWidth: fit ? num(attr(setup, 'fitToWidth')) ?? 1 : undefined,
    fitToHeight: fit ? num(attr(setup, 'fitToHeight')) ?? 1 : undefined,
    scale: fit ? undefined : num(attr(setup, 'scale')),
    paperSize: num(attr(setup, 'paperSize')),
    margins: margins ? Object.fromEntries(SIDES.map((k) => [k, num(attr(margins, k))])) : undefined,
    options: options ? OPTIONS.filter((k) => /^(1|true)$/.test(attr(options, k) || '')) : undefined,
    headerFooter: hf?.[1] ? { header: unxml(child(hf[1], 'oddHeader')?.[1] || ''), footer: unxml(child(hf[1], 'oddFooter')?.[1] || '') } : undefined,
  }
  addMeta(m, { kind: 'page', sheet: m.getWorksheetsProperties()[sheet].sheet_id, ...page })
}

const AFTER_PAGE = /<(rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b|<\/worksheet>/

// withPage puts a sheet's page settings into its XML.
export function withPage(text, p) {
  const fit = p.fitToWidth != null || p.fitToHeight != null
  const { margins: mg, options: opt, headerFooter: hf } = p
  const side = { left: 0.7, right: 0.7, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3, ...Object.fromEntries(Object.entries(mg || {}).filter(([, v]) => v != null)) }
  const add = (opt?.length ? `<printOptions${opt.map((k) => ` ${k}="1"`).join('')}/>` : '') +
    `<pageMargins${SIDES.map((k) => ` ${k}="${side[k]}"`).join('')}/>` +
    `<pageSetup${p.paperSize ? ` paperSize="${p.paperSize}"` : ''}${p.scale ? ` scale="${p.scale}"` : ''}${fit ? ` fitToWidth="${p.fitToWidth ?? 1}" fitToHeight="${p.fitToHeight ?? 1}"` : ''} orientation="${p.orientation || 'portrait'}"/>` +
    (hf ? `<headerFooter>${hf.header ? `<oddHeader>${xml(hf.header)}</oddHeader>` : ''}${hf.footer ? `<oddFooter>${xml(hf.footer)}</oddFooter>` : ''}</headerFooter>` : '')
  const out = insertBefore(text, AFTER_PAGE, add)
  return fit ? out.replace(/(<worksheet\b[^>]*>)/, '$1<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>') : out
}
