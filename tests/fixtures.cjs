// Files the checks put in mailboxes and folders, made on the spot.
const zlib = require('zlib')

// photoPng is a photo-like PNG (a colour gradient with fine grain, so it
// compresses about as badly as a real photo), as a Buffer.
exports.photoPng = function photoPng(width = 1000, height = 750, seed = 1) {
  const row = 1 + width * 3
  const raw = Buffer.alloc(row * height)
  let x = seed >>> 0 || 1
  for (let y = 0; y < height; y++) {
    raw[y * row] = 0
    for (let i = 0; i < width; i++) {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      const o = y * row + 1 + i * 3
      raw[o] = Math.min(255, (i * 240) / width + (x & 7))
      raw[o + 1] = Math.min(255, (y * 200) / height + ((x >> 4) & 7))
      raw[o + 2] = 170 + ((x >> 8) & 15)
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// Spreadsheets for the attachment checks, zipped with the web app's own zip
// library (web/node_modules).
const JSZip = require('../web/node_modules/jszip')

// ods makes an OpenDocument spreadsheet; a cell is a number, a string, or
// { f: 'of:=SUM([.B2:.B3])', v: 2150 }. Two sheets, the second named "Notes".
exports.ods = async function ods(rows) {
  const z = new JSZip()
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  z.file('mimetype', 'application/vnd.oasis.opendocument.spreadsheet', { compression: 'STORE' })
  z.file('META-INF/manifest.xml', '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>')
  const cell = (v) => typeof v === 'number'
    ? `<table:table-cell office:value-type="float" office:value="${v}"><text:p>${v}</text:p></table:table-cell>`
    : typeof v === 'object'
      ? `<table:table-cell table:formula="${esc(v.f)}" office:value-type="float" office:value="${v.v}"><text:p>${v.v}</text:p></table:table-cell>`
      : `<table:table-cell office:value-type="string"><text:p>${esc(v)}</text:p></table:table-cell>`
  const body = rows.map((r) => `<table:table-row>${r.map(cell).join('')}<table:table-cell table:number-columns-repeated="1020"/></table:table-row>`).join('') + '<table:table-row table:number-rows-repeated="1048000"><table:table-cell table:number-columns-repeated="1024"/></table:table-row>'
  z.file('content.xml', `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2"><office:body><office:spreadsheet><table:table table:name="Takings">${body}</table:table><table:table table:name="Notes"><table:table-row><table:table-cell office:value-type="string"><text:p>Counted twice</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`)
  return z.generateAsync({ type: 'nodebuffer', mimeType: 'application/vnd.oasis.opendocument.spreadsheet' })
}

// xlsx makes a one-sheet Excel workbook ("Sales") of numbers and strings.
exports.xlsx = async function xlsx(rows) {
  const z = new JSZip()
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const col = (i) => String.fromCharCode(65 + i)
  z.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
  z.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
  z.file('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>')
  z.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
  const data = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => typeof v === 'number'
    ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>`
    : `<c r="${col(ci)}${ri + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`).join('')}</row>`).join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${data}</sheetData></worksheet>`)
  return z.generateAsync({ type: 'nodebuffer' })
}
