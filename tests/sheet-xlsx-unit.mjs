// What an Excel file holds beyond its cells arrives, goes back out in a
// download, and is named when it has no place here.
//
//   node --test tests/sheet-xlsx-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { xlsx, rel, wasm, JSZip } from './xlsx-fixture.mjs'
import { initSync, Model } from '../web/node_modules/@ironcalc/wasm-xlsx/wasm.js'
import { importXlsx, exportXlsx } from '../web/src/apps/sheet-xlsx.js'
import { setup, valid, setNote, readMeta } from '../web/src/apps/sheet-meta.js'

initSync({ module: wasm })

const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
const ROWS = '<row r="1"><c r="A1"><v>1</v></c></row>'

// open imports a file, keeping its pictures the way the server would.
async function open(bytes) {
  const kept = new Map()
  const store = async (file) => {
    const url = '/api/blobs/' + String(kept.size + 1).padStart(20, 'p')
    kept.set(url, { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type })
    return url
  }
  const got = await importXlsx(bytes, 'Workbook', 'UTC', store)
  const m = Model.fromBytes(got.bytes, 'en')
  return { m, kept, skipped: got.skipped, sheets: setup(m) }
}
// again downloads the workbook and opens the download.
const again = async ({ m, kept }) => open(await exportXlsx(m, async (src) => kept.get(src)))

const drawing = (anchors) => `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${anchors.map((x) => `<xdr:oneCellAnchor><xdr:from><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>3</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="952500" cy="476250"/>${x}<xdr:clientData/></xdr:oneCellAnchor>`).join('')}</xdr:wsDr>`
const pic = (id) => `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Picture 1" descr="A plain square"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${id}"/></xdr:blipFill><xdr:spPr/></xdr:pic>`
const relsOf = (list) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list}</Relationships>`

test('notes', async () => {
  const comments = `<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Ada</author></authors><commentList>
    <comment ref="B2" authorId="0"><text><r><rPr><b/></rPr><t>Check </t></r><r><t xml:space="preserve">this &amp; that</t></r></text></comment>
    <comment ref="C3" authorId="0"><text><t>[Threaded comment]

Your version of Excel allows you to read this threaded comment.

Comment:
    First
Reply:
    Second</t></text></comment></commentList></comments>`
  const first = await open(await xlsx({ sheets: [{ name: 'A', rows: ROWS, rels: rel('rId1', 'comments', '../comments1.xml') }], parts: { 'xl/comments1.xml': comments } }))
  const want = [{ cell: 'B2', text: 'Check this & that', author: 'Ada' }, { cell: 'C3', text: 'First\n\nSecond', author: 'Ada' }]
  const byCell = (list) => [...list].sort((a, b) => (a.cell < b.cell ? -1 : 1))
  assert.deepEqual(byCell(first.sheets[0].notes), want)
  assert.deepEqual(byCell((await again(first)).sheets[0].notes), want)
  // Other programs name the part otherwise.
  const other = await open(await xlsx({ sheets: [{ name: 'A', rows: ROWS, rels: rel('rId1', 'comments', '/xl/comments/comment1.xml') }], parts: { 'xl/comments/comment1.xml': comments } }))
  assert.deepEqual(byCell(other.sheets[0].notes), want)
  assert.deepEqual(first.skipped, [])
})

test('pictures, and what cannot be shown', async () => {
  const bytes = await xlsx({
    sheets: [{ name: 'Plan', rows: ROWS, after: '<drawing r:id="rId1"/>', rels: rel('rId1', 'drawing', '../drawings/drawing1.xml') }],
    parts: {
      'xl/drawings/drawing1.xml': drawing([pic('rId1'), pic('rId2'), '<xdr:sp><xdr:nvSpPr/></xdr:sp>', '<xdr:sp><xdr:nvSpPr/></xdr:sp>']),
      'xl/drawings/_rels/drawing1.xml.rels': relsOf(rel('rId1', 'image', '../media/image1.png') + rel('rId2', 'image', '../media/image2.emf')),
      'xl/media/image1.png': PNG,
      'xl/media/image2.emf': PNG,
    },
  })
  const first = await open(bytes)
  assert.deepEqual(first.skipped, ['a picture on “Plan”', '2 shapes on “Plan”'])
  const second = await again(first)
  for (const { sheets, kept } of [first, second]) {
    const [p] = sheets[0].pictures
    assert.equal(sheets[0].pictures.length, 1)
    assert.deepEqual([p.width, p.height, p.alt], [100, 50, 'A plain square'])
    assert.deepEqual([...kept.values()], [{ bytes: PNG, mime: 'image/png' }])
  }
  assert.deepEqual([second.sheets[0].pictures[0].x, second.sheets[0].pictures[0].y], [first.sheets[0].pictures[0].x, first.sheets[0].pictures[0].y])
})

test('validation: every area, help on its own, lists on another sheet, and rules there is no match for', async () => {
  const after = `<dataValidations count="4">
    <dataValidation type="list" allowBlank="1" sqref="B2:B4 D2:D4 F2"><formula1>"Yes,No"</formula1></dataValidation>
    <dataValidation allowBlank="1" showInputMessage="1" promptTitle="Hours" prompt="Whole hours_x000a_only" sqref="C2"/>
    <dataValidation type="date" operator="greaterThan" showInputMessage="1" prompt="A date this year" sqref="G2"><formula1>46000</formula1></dataValidation>
    <dataValidation type="custom" sqref="H2"><formula1>NOT(ISNUMBER(SEARCH("x",H2)))</formula1></dataValidation></dataValidations>
    <extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:dataValidations xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main" count="1">
    <x14:dataValidation type="list" allowBlank="1"><x14:formula1><xm:f>Names!$A$1:$A$2</xm:f></x14:formula1><xm:sqref>E2:E9</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst>`
  const first = await open(await xlsx({ sheets: [{ name: 'A', rows: ROWS, after }, { name: 'Names', rows: ROWS }] }))
  assert.deepEqual(first.skipped, ['a data validation rule on “A”'])
  const list = { type: 'list', values: ['Yes', 'No'] }
  const want = {
    'B2:B4': [list, ''], 'D2:D4': [list, ''], 'F2:F2': [list, ''],
    'C2:C2': [{ type: 'any' }, 'Hours\nWhole hours\nonly'], 'G2:G2': [{ type: 'any' }, 'A date this year'],
    'H2:H2': [{ type: 'text', op: 'notContains', a: 'x' }, ''], 'E2:E9': [{ type: 'range', source: 'Names!A1:A2' }, ''],
  }
  const rules = (x) => Object.fromEntries(x.sheets[0].validation.map((v) => [v.range.replace(/^A!/, ''), [v.rule, v.help]]))
  assert.deepEqual(rules(first), want)
  assert.deepEqual(rules(await again(first)), want)
  assert.equal(valid(first.m, { type: 'any' }, 'whatever'), true)
})

test('page settings, print titles and all areas of conditional formatting', async () => {
  const after = `<conditionalFormatting sqref="A1:A3 C1:C3"><cfRule type="cellIs" priority="1" operator="greaterThan"><formula>0</formula></cfRule></conditionalFormatting>
    <conditionalFormatting sqref="E1:E3"><cfRule type="iconSet" priority="2"><iconSet iconSet="3Arrows"><cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet></cfRule></conditionalFormatting>
    <printOptions gridLines="1"/><pageMargins left="0.25" right="0.25" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>
    <pageSetup paperSize="9" fitToHeight="0" orientation="landscape"/><headerFooter><oddFooter>&amp;P of &amp;N</oddFooter></headerFooter>`
  const bytes = await xlsx({ sheets: [{ name: 'A', rows: ROWS, after }], workbook: '<definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">A!$1:$1</definedName></definedNames>' })
  const zip = await JSZip.loadAsync(bytes)
  const sheet = 'xl/worksheets/sheet1.xml'
  zip.file(sheet, (await zip.file(sheet).async('string')).replace('<sheetData>', '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetData>'))
  const first = await open(await zip.generateAsync({ type: 'uint8array' }))
  assert.deepEqual(first.sheets[0].page, { orientation: 'landscape', fitToWidth: 1, fitToHeight: 0, scale: undefined })
  assert.deepEqual(first.sheets[0].conditionalFormats.map((x) => x.range.replace(/^A!/, '')).sort(), ['A1:A3', 'C1:C3'])
  assert.deepEqual(first.skipped, ['a conditional formatting rule on “A”'])
  const out = await JSZip.loadAsync(await exportXlsx(first.m))
  const text = await out.file(sheet).async('string')
  assert.match(text, /<worksheet\b[^>]*><sheetPr><pageSetUpPr fitToPage="1"\/><\/sheetPr>/)
  assert.match(text, /<printOptions gridLines="1"\/><pageMargins left="0.25" right="0.25" top="0.5" bottom="0.5" header="0.3" footer="0.3"\/><pageSetup paperSize="9" fitToWidth="1" fitToHeight="0" orientation="landscape"\/><headerFooter><oddFooter>&amp;P of &amp;N<\/oddFooter><\/headerFooter>/)
  assert.match(await out.file('xl/workbook.xml').async('string'), /<definedName name="_xlnm.Print_Titles" localSheetId="0">A!\$1:\$1<\/definedName>/)
})

test('a new item never lands on the row of another', (t) => {
  const m = new Model('Workbook', 'en', 'UTC', 'en')
  const real = Math.random
  t.after(() => { Math.random = real })
  let n = 0
  Math.random = () => (n++ < 4 ? 0.5 : real())
  for (const c of [1, 2, 3]) setNote(m, { sheet: 0, r1: 1, c1: c }, 'note ' + c)
  assert.deepEqual(readMeta(m, 'note').map((x) => x.text).sort(), ['note 1', 'note 2', 'note 3'])
})
