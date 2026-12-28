// Charts and pictures in Excel files. The engine writes no drawings, so a
// download gets our charts as Excel's own (DrawingML: xl/drawings, xl/charts,
// their relationships and content types), each series pointing at its cells,
// and our pictures beside them (xl/media). An upload reads both back into the
// hidden sheets that hold them here (sheet-charts.js, sheet-meta.js). Used by
// sheet-xlsx.js, on a private copy of the workbook.
import { colName } from './sheet-data.js'
import { chartsIn, toNumber, parseRange, writeChart, palette } from './sheet-charts.js'
import { addMeta, readMeta, MIN_PICTURE } from './sheet-meta.js'
import { HEAD, NS_R, xml, unxml, insertBefore, rels, relsPath, addRel, addTypes, P, attr, relId, child, all, valOf, relTargets } from './xlsx-parts.js'

const EMU = 9525 // per pixel
const MIN_W = 220 // the smallest chart the grid lets anyone make (charts.jsx)
const MIN_H = 150
const NS_C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const NS_XDR = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'
const CT_DRAWING = 'application/vnd.openxmlformats-officedocument.drawing+xml'
const CT_CHART = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'

const val = (tag, v) => `<c:${tag} val="${v}"/>`

// --- writing -----------------------------------------------------------------

// An area as Excel writes it in a chart: always quoted, always absolute.
function areaText(name, a) {
  const one = a.r1 === a.r2 && a.c1 === a.c2
  return `'${name.replace(/'/g, "''")}'!$${colName(a.c1)}$${a.r1}${one ? '' : `:$${colName(a.c2)}$${a.r2}`}`
}

const count = (a) => (a.r2 - a.r1 + 1) * (a.c2 - a.c1 + 1)
const CACHED = 400 // points kept with each series, as many as the grid draws
const PLAIN = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i

// The cells of a one-row or one-column area, in order. Each series also
// carries its values as they are now (Excel shows them until it
// recalculates); a typed number is taken as typed, and only a formula's
// result is read through its format, which is slower.
function cellsOf(m, a, numbers) {
  const out = []
  for (let r = a.r1; r <= a.r2; r++) {
    for (let c = a.c1; c <= a.c2 && out.length < CACHED; c++) {
      if (!numbers) { out.push(m.getFormattedCellValue(a.sheet, r, c)); continue }
      const typed = m.getCellContent(a.sheet, r, c)
      if (PLAIN.test(typed)) { out.push(Number(typed)); continue }
      const text = m.getFormattedCellValue(a.sheet, r, c)
      out.push(text && m.getCellType(a.sheet, r, c) === 1 ? toNumber(text, m.getCellStyle(a.sheet, r, c).style.num_fmt) : NaN)
    }
  }
  return out
}

function strRef(m, name, a) {
  const pts = cellsOf(m, a).map((t, i) => `<c:pt idx="${i}"><c:v>${xml(t)}</c:v></c:pt>`).join('')
  return `<c:strRef><c:f>${xml(areaText(name, a))}</c:f><c:strCache><c:ptCount val="${count(a)}"/>${pts}</c:strCache></c:strRef>`
}

function numRef(m, name, a) {
  const pts = cellsOf(m, a, true).map((n, i) => (isNaN(n) ? '' : `<c:pt idx="${i}"><c:v>${n}</c:v></c:pt>`)).join('')
  return `<c:numRef><c:f>${xml(areaText(name, a))}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${count(a)}"/>${pts}</c:numCache></c:numRef>`
}

// The areas a chart draws, following its settings the way chartData does:
// the label area (categories) and one value area, with its name, per series.
function areasOf(chart) {
  const { ref } = chart
  const h = chart.headers ? 1 : 0
  const l = chart.labels ? 1 : 0
  const at = (r1, c1, r2, c2) => ({ sheet: ref.sheet, r1, c1, r2, c2 })
  const series = []
  let cat = null
  if (!chart.byRows) {
    if (ref.r1 + h > ref.r2) return { cat, series }
    if (l) cat = at(ref.r1 + h, ref.c1, ref.r2, ref.c1)
    for (let c = ref.c1 + l; c <= ref.c2; c++) series.push({ name: h ? at(ref.r1, c, ref.r1, c) : null, values: at(ref.r1 + h, c, ref.r2, c) })
  } else {
    if (ref.c1 + h > ref.c2) return { cat, series }
    if (l) cat = at(ref.r1, ref.c1 + h, ref.r1, ref.c2)
    for (let r = ref.r1 + l; r <= ref.r2; r++) series.push({ name: h ? at(r, ref.c1, r, ref.c1) : null, values: at(r, ref.c1 + h, r, ref.c2) })
  }
  return { cat, series }
}

const fill = (i) => `<a:solidFill><a:srgbClr val="${palette[i % palette.length].slice(1).toUpperCase()}"/></a:solidFill>`

function richText(text, rotate) {
  return `<c:tx><c:rich><a:bodyPr${rotate ? ' rot="-5400000" vert="horz"' : ''}/><a:lstStyle/><a:p><a:pPr><a:defRPr b="${rotate === undefined ? 1 : 0}"/></a:pPr><a:r><a:rPr lang="en-US" b="${rotate === undefined ? 1 : 0}"/><a:t>${xml(text)}</a:t></a:r></a:p></c:rich></c:tx>`
}
const titleXml = (text, rotate) => `<c:title>${richText(text, rotate)}<c:overlay val="0"/></c:title>`

const LABELS = '<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/>'

function axisXml(kind, id, cross, pos, title, { gridlines, between } = {}) {
  return `<c:${kind}>${val('axId', id)}<c:scaling><c:orientation val="minMax"/></c:scaling>${val('delete', 0)}${val('axPos', pos)}` +
    (gridlines ? '<c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E3E8EE"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>' : '') +
    (title ? titleXml(title, pos === 'l' || pos === 'r') : '') +
    (kind === 'valAx' ? '<c:numFmt formatCode="General" sourceLinked="1"/>' : '') +
    `${val('majorTickMark', 'out')}${val('minorTickMark', 'none')}${val('tickLblPos', 'nextTo')}${val('crossAx', cross)}${val('crosses', 'autoZero')}` +
    (kind === 'catAx' ? `${val('auto', 1)}${val('lblAlgn', 'ctr')}${val('lblOffset', 100)}${val('noMultiLvlLbl', 0)}` : val('crossBetween', between || 'between')) +
    `</c:${kind}>`
}

// chartXml is one chart's part (xl/charts/chartN.xml), or '' when it has no
// data to point at. `name` is the name of the sheet its data is on.
function chartXml(m, chart, name) {
  const type = chart.type || 'column'
  const { cat, series } = areasOf(chart)
  const tx = (s, i) => `<c:tx>${s.name ? strRef(m, name, s.name) : `<c:v>Series ${i + 1}</c:v>`}</c:tx>`
  const head = (i) => `${val('idx', i)}${val('order', i)}`
  const labels = chart.values ? `<c:dLbls>${LABELS}</c:dLbls>` : ''
  const catXml = cat ? `<c:cat>${strRef(m, name, cat)}</c:cat>` : ''
  const stacked = !!chart.stacked && ['column', 'bar', 'area'].includes(type)
  let plot
  let axes = ''
  const bottom = chart.xTitle || ''
  const left = chart.yTitle || ''
  if (type === 'column' || type === 'bar') {
    const sers = series.map((s, i) => `<c:ser>${head(i)}${tx(s, i)}<c:spPr>${fill(i)}</c:spPr>${val('invertIfNegative', 0)}${catXml}<c:val>${numRef(m, name, s.values)}</c:val></c:ser>`).join('')
    plot = `<c:barChart>${val('barDir', type === 'bar' ? 'bar' : 'col')}${val('grouping', stacked ? 'stacked' : 'clustered')}${val('varyColors', 0)}${sers}${labels}${val('gapWidth', 80)}${stacked ? val('overlap', 100) : ''}${val('axId', 1)}${val('axId', 2)}</c:barChart>`
    axes = type === 'bar'
      ? axisXml('catAx', 1, 2, 'l', left) + axisXml('valAx', 2, 1, 'b', bottom, { gridlines: true })
      : axisXml('catAx', 1, 2, 'b', bottom) + axisXml('valAx', 2, 1, 'l', left, { gridlines: true })
  } else if (type === 'line') {
    const sers = series.map((s, i) => `<c:ser>${head(i)}${tx(s, i)}<c:spPr><a:ln w="28575" cap="rnd">${fill(i)}<a:round/></a:ln></c:spPr><c:marker>${val('symbol', 'none')}</c:marker>${catXml}<c:val>${numRef(m, name, s.values)}</c:val>${val('smooth', 0)}</c:ser>`).join('')
    plot = `<c:lineChart>${val('grouping', 'standard')}${val('varyColors', 0)}${sers}${labels}${val('marker', 1)}${val('axId', 1)}${val('axId', 2)}</c:lineChart>`
    axes = axisXml('catAx', 1, 2, 'b', bottom) + axisXml('valAx', 2, 1, 'l', left, { gridlines: true })
  } else if (type === 'area') {
    const sers = series.map((s, i) => `<c:ser>${head(i)}${tx(s, i)}<c:spPr>${fill(i)}</c:spPr>${catXml}<c:val>${numRef(m, name, s.values)}</c:val></c:ser>`).join('')
    plot = `<c:areaChart>${val('grouping', stacked ? 'stacked' : 'standard')}${val('varyColors', 0)}${sers}${labels}${val('axId', 1)}${val('axId', 2)}</c:areaChart>`
    axes = axisXml('catAx', 1, 2, 'b', bottom) + axisXml('valAx', 2, 1, 'l', left, { gridlines: true })
  } else if (type === 'pie') {
    const points = cat || series[0]?.values
    const n = points ? count(points) : 0
    const dpts = (i) => (i ? '' : Array.from({ length: Math.min(n, 400) }, (_, k) => `<c:dPt>${val('idx', k)}${val('bubble3D', 0)}<c:spPr>${fill(k)}</c:spPr></c:dPt>`).join(''))
    const sers = series.map((s, i) => `<c:ser>${head(i)}${tx(s, i)}${dpts(i)}${catXml}<c:val>${numRef(m, name, s.values)}</c:val></c:ser>`).join('')
    plot = `<c:pieChart>${val('varyColors', 1)}${sers}${labels}${val('firstSliceAng', 0)}</c:pieChart>`
  } else if (type === 'scatter') {
    // As drawn here: horizontal values from the label column when it holds
    // numbers, otherwise from the first series when there are several.
    let ys = series
    let xs = null
    if (cat && cellsOf(m, cat, true).some((n) => !isNaN(n))) xs = cat
    else if (series.length > 1) {
      xs = series[0].values
      ys = series.slice(1)
    }
    const xXml = xs ? `<c:xVal>${numRef(m, name, xs)}</c:xVal>` : ''
    const sers = ys.map((s, i) => `<c:ser>${head(i)}${tx(s, i)}<c:spPr><a:ln w="19050"><a:noFill/></a:ln></c:spPr><c:marker>${val('symbol', 'circle')}${val('size', 6)}<c:spPr>${fill(i)}<a:ln><a:noFill/></a:ln></c:spPr></c:marker>${xXml}<c:yVal>${numRef(m, name, s.values)}</c:yVal>${val('smooth', 0)}</c:ser>`).join('')
    plot = `<c:scatterChart>${val('scatterStyle', 'lineMarker')}${val('varyColors', 0)}${sers}${labels}${val('axId', 1)}${val('axId', 2)}</c:scatterChart>`
    axes = axisXml('valAx', 1, 2, 'b', bottom, { between: 'midCat' }) + axisXml('valAx', 2, 1, 'l', left, { gridlines: true, between: 'midCat' })
  } else return ''
  const title = chart.title ? `${titleXml(chart.title)}${val('autoTitleDeleted', 0)}` : val('autoTitleDeleted', 1)
  const legend = chart.legend === 'none' ? '' : `<c:legend>${val('legendPos', chart.legend === 'right' ? 'r' : 'b')}${val('overlay', 0)}</c:legend>`
  return `${HEAD}<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">${val('roundedCorners', 0)}<c:chart>${title}<c:plotArea><c:layout/>${plot}${axes}</c:plotArea>${legend}${val('plotVisOnly', 1)}${val('dispBlanksAs', 'gap')}</c:chart>` +
    '<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="6350"><a:solidFill><a:srgbClr val="D9DEE4"/></a:solidFill></a:ln></c:spPr>' +
    '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="3C4650"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>' +
    '</c:chartSpace>'
}

// Where a point in the grid falls: the cell (counted from 0, as drawings
// count) and the offset into it.
function cellAt(size, px) {
  let i = 1
  let at = 0
  while (i < 16384 && at + size(i) <= px) at += size(i++)
  return { i: i - 1, off: Math.round((px - at) * EMU) }
}

// Where a box { x, y, w, h } on a sheet goes in its drawing.
function anchorOf(m, sheet, box) {
  const col = cellAt((c) => m.getColumnWidth(sheet, c), Math.max(0, box.x || 0))
  const row = cellAt((r) => m.getRowHeight(sheet, r), Math.max(0, box.y || 0))
  return { col: col.i, colOff: col.off, row: row.i, rowOff: row.off, cx: Math.round(box.w * EMU), cy: Math.round(box.h * EMU) }
}

// The picture formats browsers show and Excel files hold, by extension.
const PICTURES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp' }

// drawingParts prepares every chart and picture of a workbook for an Excel
// file, while the workbook still has its hidden sheets:
// sheet name -> [{ anchor, xml } or { anchor, src, alt }].
export function drawingParts(m) {
  const props = m.getWorksheetsProperties()
  const out = new Map()
  const add = (sheet, item) => {
    const { name } = props[sheet]
    out.set(name, [...(out.get(name) || []), item])
  }
  for (const pic of readMeta(m, 'picture')) {
    const sheet = props.findIndex((p) => p.sheet_id === pic.sheet)
    if (sheet >= 0 && props[sheet].state === 'visible') add(sheet, { anchor: anchorOf(m, sheet, pic), src: pic.src, alt: pic.alt || '' })
  }
  for (const chart of chartsIn(m)) {
    const sheet = props.findIndex((p) => p.sheet_id === chart.sheet)
    if (sheet < 0 || props[sheet].state !== 'visible' || !chart.ref || props[chart.ref.sheet]?.state !== 'visible') continue
    const part = chartXml(m, chart, props[chart.ref.sheet].name)
    if (!part) continue
    add(sheet, { anchor: anchorOf(m, sheet, { x: chart.x, y: chart.y, w: chart.w || 480, h: chart.h || 300 }), xml: part })
  }
  return out
}

function drawingXml(items) {
  const anchors = items.map(({ anchor: a, xml: chart, alt }, i) =>
    '<xdr:oneCellAnchor>' +
    `<xdr:from><xdr:col>${a.col}</xdr:col><xdr:colOff>${a.colOff}</xdr:colOff><xdr:row>${a.row}</xdr:row><xdr:rowOff>${a.rowOff}</xdr:rowOff></xdr:from>` +
    `<xdr:ext cx="${a.cx}" cy="${a.cy}"/>` +
    (chart
      ? `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="Chart ${i + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
        '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
        `<a:graphic><a:graphicData uri="${NS_C}"><c:chart xmlns:c="${NS_C}" r:id="rId${i + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame>`
      : `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 2}" name="Picture ${i + 1}" descr="${xml(alt)}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>` +
        `<xdr:blipFill><a:blip r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
        `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${a.cx}" cy="${a.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>`) +
    '<xdr:clientData/></xdr:oneCellAnchor>').join('')
  return `${HEAD}<xdr:wsDr xmlns:xdr="${NS_XDR}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">${anchors}</xdr:wsDr>`
}

// Elements that come after <drawing> in a worksheet.
const AFTER_DRAWING = /<(legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b|<\/worksheet>/

// addDrawings writes the charts and pictures into the zip of an Excel file.
// `files` maps sheet names to their parts (sheetFiles in sheet-xlsx.js);
// image(src) resolves a stored picture's { bytes, mime }. One that is gone,
// or in a format Excel does not take, is left out.
export async function addDrawings(zip, files, drawings, image) {
  let nd = 0
  let nc = 0
  let np = 0
  const types = []
  for (const [name, wanted] of drawings) {
    const path = files.get(name)
    const file = path && zip.file(path)
    if (!file) continue
    const list = []
    for (const item of wanted) {
      if (item.xml) {
        const part = `charts/chart${++nc}.xml`
        zip.file(`xl/${part}`, item.xml)
        types.push(`<Override PartName="/xl/${part}" ContentType="${CT_CHART}"/>`)
        list.push({ ...item, type: 'chart', part })
        continue
      }
      const got = await image?.(item.src).catch(() => null)
      const ext = got && Object.keys(PICTURES).find((e) => PICTURES[e] === got.mime)
      if (!ext) continue
      const part = `media/image${++np}.${ext}`
      zip.file(`xl/${part}`, got.bytes)
      types.push(`<Default Extension="${ext}" ContentType="${got.mime}"/>`)
      list.push({ ...item, type: 'image', part })
    }
    if (!list.length) continue
    const drawing = `xl/drawings/drawing${++nd}.xml`
    zip.file(drawing, drawingXml(list))
    zip.file(relsPath(drawing), rels(list.map((x, i) => `<Relationship Id="rId${i + 1}" Type="${NS_R}/${x.type}" Target="../${x.part}"/>`)))
    types.push(`<Override PartName="/${drawing}" ContentType="${CT_DRAWING}"/>`)
    const id = await addRel(zip, path, 'drawing', `../drawings/drawing${nd}.xml`)
    zip.file(path, insertBefore(await file.async('string'), AFTER_DRAWING, `<drawing r:id="${id}"/>`))
  }
  if (types.length) await addTypes(zip, types)
}

// --- reading -----------------------------------------------------------------

const textOf = (block) => all(block, 't').map((x) => unxml(x[1])).join('') || unxml(child(block, 'v')?.[1] || '')
const formulaOf = (block) => {
  const f = child(block, 'f')?.[1]
  return f == null ? null : unxml(f).replace(/\$/g, '')
}

const TYPES = [['barChart', null], ['bar3DChart', null], ['lineChart', 'line'], ['line3DChart', 'line'], ['areaChart', 'area'], ['area3DChart', 'area'], ['pieChart', 'pie'], ['pie3DChart', 'pie'], ['doughnutChart', 'pie'], ['scatterChart', 'scatter']]

// chartFrom reads one chart part into our settings and data range, or null
// for a chart this app cannot draw.
function chartFrom(m, text) {
  const plotArea = child(text, 'plotArea')?.[1] || ''
  let type = null
  let body = ''
  for (const [tag, t] of TYPES) {
    const x = child(plotArea, tag)
    if (!x) continue
    body = x[1]
    type = t || (valOf(body, 'barDir') === 'bar' ? 'bar' : 'column')
    break
  }
  if (!type) return null
  const area = (f) => (f ? parseRange(m, f, -1) : null)
  const read = all(body, 'ser').map(([, s]) => ({
    name: area(formulaOf(child(s, 'tx')?.[1])),
    cat: area(formulaOf(child(s, 'cat')?.[1] ?? child(s, 'xVal')?.[1])),
    values: area(formulaOf(child(s, 'val')?.[1] ?? child(s, 'yVal')?.[1])),
  }))
  if (!read.length || !read.every((s) => s.values)) return null
  const areas = read.flatMap((s) => [s.name, s.cat, s.values]).filter(Boolean)
  if (areas.some((a) => a.sheet !== areas[0].sheet)) return null
  const ref = { sheet: areas[0].sheet, r1: Math.min(...areas.map((a) => a.r1)), c1: Math.min(...areas.map((a) => a.c1)), r2: Math.max(...areas.map((a) => a.r2)), c2: Math.max(...areas.map((a) => a.c2)) }
  const first = read[0].values
  const byRows = first.r1 === first.r2 && (first.c1 !== first.c2 || (read.length > 1 && read[1].values.r1 !== first.r1))
  // The chart's own title comes before its plot area; axis titles are inside.
  const before = text.slice(0, text.search(new RegExp(`<${P}plotArea[\\s>]`)))
  const title = valOf(before, 'autoTitleDeleted') === '1' ? '' : textOf(child(before, 'title')?.[1])
  const axisTitles = {}
  for (const kind of ['catAx', 'valAx', 'dateAx']) {
    for (const [, ax] of all(plotArea, kind)) {
      const t = child(ax, 'title')
      if (t) axisTitles[valOf(ax, 'axPos')] ||= textOf(t[1])
    }
  }
  const legend = child(text, 'legend')
  const grouping = valOf(body, 'grouping')
  const dLbls = child(body.replace(new RegExp(`<(${P})ser[\\s>][\\s\\S]*?</\\1ser>`, 'g'), ''), 'dLbls')?.[1]
  return {
    ref,
    cfg: {
      type,
      headers: read.some((s) => s.name),
      labels: read.some((s) => s.cat),
      byRows,
      title,
      xTitle: axisTitles.b || '',
      yTitle: axisTitles.l || '',
      legend: !legend ? 'none' : valOf(legend[1], 'legendPos') === 'r' ? 'right' : 'bottom',
      stacked: grouping === 'stacked' || grouping === 'percentStacked',
      values: /^(1|true)$/.test(valOf(dLbls, 'showVal') || ''),
    },
  }
}

// readDrawing adds the charts and pictures drawn on one sheet of an Excel
// file (its part's path and text) to the workbook just made from it.
// store(file) keeps a picture and resolves its address. Returns how many
// charts, pictures and shapes this app has no place for.
export async function readDrawing(m, zip, sheet, path, text, store) {
  const left = { chart: 0, picture: 0, shape: 0 }
  const props = m.getWorksheetsProperties()
  const rid = relId(new RegExp(`<${P}drawing\\s[^>]*>`).exec(text || '')?.[0])
  if (!rid) return left
  const drawing = (await relTargets(zip, path)).get(rid)
  const dtext = drawing && (await zip.file(drawing)?.async('string'))
  if (!dtext) return left
  const targets = await relTargets(zip, drawing)
  const colX = (n) => { let x = 0; for (let c = 1; c <= n; c++) x += m.getColumnWidth(sheet, c); return x }
  const rowY = (n) => { let y = 0; for (let r = 1; r <= n; r++) y += m.getRowHeight(sheet, r); return y }
  const point = (block) => {
    const n = (tag) => Number(child(block, tag)?.[1] || 0)
    return { x: colX(n('col')) + n('colOff') / EMU, y: rowY(n('row')) + n('rowOff') / EMU }
  }
  for (const kind of ['oneCellAnchor', 'twoCellAnchor', 'absoluteAnchor']) {
    for (const [, body] of all(dtext, kind)) {
      const frame = child(body, 'graphicFrame')
      const pic = !frame && !child(body, 'grpSp') && child(body, 'pic')?.[1]
      let found = null
      if (frame) {
        const part = targets.get(relId(new RegExp(`<${P}chart\\s[^>]*>`).exec(body)?.[0]))
        const ctext = part && (await zip.file(part)?.async('string'))
        found = ctext && chartFrom(m, ctext)
      } else if (pic) {
        const part = targets.get(/\s[\w.-]+:embed="([^"]+)"/.exec(pic)?.[1])
        const mime = part && PICTURES[part.split('.').pop().toLowerCase()]
        const bytes = mime && (await zip.file(part)?.async('uint8array'))
        found = bytes && store && { src: await store(new File([bytes], part.split('/').pop(), { type: mime })).catch(() => null) }
        if (!found?.src) found = null
      }
      if (!found) {
        left[frame ? 'chart' : pic ? 'picture' : 'shape']++
        continue
      }
      const ext = new RegExp(`<${P}ext\\s[^>]*>`).exec(body)?.[0]
      let box
      if (kind === 'twoCellAnchor') {
        const from = point(child(body, 'from')?.[1])
        const to = point(child(body, 'to')?.[1])
        box = { ...from, w: to.x - from.x, h: to.y - from.y }
      } else {
        const pos = new RegExp(`<${P}pos\\s[^>]*>`).exec(body)?.[0]
        const from = kind === 'absoluteAnchor' ? { x: Number(attr(pos, 'x') || 0) / EMU, y: Number(attr(pos, 'y') || 0) / EMU } : point(child(body, 'from')?.[1])
        box = { ...from, w: Number(attr(ext, 'cx') || 0) / EMU, h: Number(attr(ext, 'cy') || 0) / EMU }
      }
      const r = Math.round
      if (found.src) {
        const about = new RegExp(`<${P}cNvPr\\s[^>]*>`).exec(pic)?.[0]
        addMeta(m, { kind: 'picture', sheet: props[sheet].sheet_id, x: r(box.x), y: r(box.y), w: Math.max(MIN_PICTURE, r(box.w)), h: Math.max(MIN_PICTURE, r(box.h)), src: found.src, alt: unxml(attr(about, 'descr') || '') })
      } else writeChart(m, { ...found.cfg, sheet: props[sheet].sheet_id, x: r(box.x), y: r(box.y), w: Math.max(MIN_W, r(box.w)), h: Math.max(MIN_H, r(box.h)) }, found.ref)
    }
  }
  return left
}
