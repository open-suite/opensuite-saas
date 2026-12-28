// End-to-end check of the spreadsheet's menus and data tools against a live
// Open Suite, with two people in the same workbook: the menu bar and its
// search, freezing, sorting (one Undo), a shared filter, a filter view only
// its opener sees, data validation, checkboxes, conditional formatting,
// fonts and wrapping, a pivot table that follows its data, find and replace,
// an Excel download that keeps the filter and validation, and typing a
// table (the sheet tab's menu, Enter after Tab, paste into a taller
// selection, fill down, £ amounts), and cells that read another
// spreadsheet. Fails on any console error or failed
// request.
//
//   OS_BASE=... OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-sheet-tools.cjs
//
// Run tests/e2e.cjs once first: it creates the colleague these checks sign in as.
const JSZip = require('../web/node_modules/jszip')
const { connect, login, collect, subMenuShown, BASE } = require('./browser.cjs')

const { state } = require('./browser.cjs').remember()
const ADMIN = { user: process.env.OS_E2E_USER, pass: process.env.OS_E2E_PASS }
const COLLEAGUE_PASS = process.env.OS_E2E_COLLEAGUE_PASS || 'compilers-are-great-07'
if (!ADMIN.user || !ADMIN.pass) throw new Error('set OS_E2E_USER and OS_E2E_PASS to an administrator account')
if (!state.colleague?.changed) throw new Error('run tests/e2e.cjs first: it creates the colleague')
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

const cell = (col, row) => ({ x: 46 + 90 * col - 45, y: 24 + 25 * row - 12 }) // centre of a default-size cell
const until = (page, fn, arg, timeout = 8000) => page.waitForFunction(fn, arg, { timeout })
const shown = (page, r, c) => page.evaluate(([r, c]) => window.__sheet.model.getFormattedCellValue(window.__sheet.sheet, r, c), [r, c])

async function menu(page, top, ...path) {
  await page.click(`.mb-btn:text-is("${top}")`)
  for (let i = 0; i < path.length; i++) {
    const sel = `.menu .menu-item:has(.mb-label:text-is("${path[i]}"))`
    if (i < path.length - 1) {
      await page.hover(sel)
      await subMenuShown(page)
    } else await page.click(sel)
  }
}

async function selectRange(page, a, b) {
  await page.click('.grid-scroll', { position: cell(...a) })
  await page.keyboard.down('Shift')
  await page.click('.grid-scroll', { position: cell(...b) })
  await page.keyboard.up('Shift')
}

;(async () => {
  const b = await connect()
  const problems = []
  let created = null
  let cleanup = null
  const pages = {}
  const ok = (msg) => console.log('  ok  ' + msg)
  try {
    const A = (pages.admin = await b.open())
    const B = (pages.colleague = await b.open())
    cleanup = async (id) => {
      await A.goto(BASE + '/')
      await A.evaluate(async (id) => fetch('/api/docs/' + id, { method: 'DELETE' }), id)
      console.log('  ok  cleaned up the test spreadsheet')
    }
    for (const page of [A, B]) page.setDefaultTimeout(10000)
    collect(A, 'admin', problems)
    collect(B, 'colleague', problems)
    await login(A, ADMIN.user, ADMIN.pass)
    await login(B, state.colleague.user, COLLEAGUE_PASS)
    const rows = ['Region,Rep,Amount,Done', 'North,Ann,10,', 'South,Bob,20,', 'North,Cy,5,', 'East,Di,7,', 'South,Ed,12,']
    const doc = await A.evaluate(async (content) => (await fetch('/api/v1/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'sheet', title: 'E2E sheet tools', content }) })).json(), rows.join('\n'))
    created = doc.id
    await A.evaluate(async (id) => fetch('/api/docs/' + id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ access: 'org' }) }), doc.id)
    await A.goto(BASE + '/s/' + doc.id)
    await B.goto(BASE + '/s/' + doc.id)
    await A.waitForSelector('.menubar')
    await B.waitForSelector('.menubar')
    await until(A, () => window.__sheet?.model && window.__sheet.sock?.online, null, 20000)
    await until(B, () => window.__sheet?.model && window.__sheet.sock?.online && window.__sheet.canEdit, null, 20000)

    // The menu bar: keyboard and search.
    await A.click('.grid-scroll', { position: cell(1, 1) })
    await A.keyboard.press('Alt+/')
    await A.waitForSelector('input[aria-label="Search the menus"]', { timeout: 5000 })
    // The box takes the focus after the paint, which a background tab does late.
    await until(A, () => document.activeElement?.getAttribute('aria-label') === 'Search the menus')
    await A.keyboard.type('bold')
    await A.keyboard.press('Enter')
    await until(A, () => window.__sheet.style().font.b)
    if (!(await A.evaluate(() => document.activeElement?.classList.contains('grid-wrap')))) throw new Error('the grid lost focus after a menu search')
    await A.click('.mb-btn:text-is("File")')
    await A.waitForSelector('.mb-btn.on:text-is("File")')
    await A.keyboard.press('ArrowRight')
    await A.waitForSelector('.mb-btn.on:text-is("Edit")')
    await A.keyboard.press('Escape')
    ok('menus: search finds and applies Bold, arrows move between menus, the grid keeps focus')

    // Freeze the heading row.
    await menu(A, 'View', 'Freeze', '1 row')
    await until(B, () => window.__sheet.fr === 1)
    ok('freeze: one row frozen, for both people')

    // Sort the data under the heading by Amount, Z to A, then undo it in one step.
    await A.click('.grid-scroll', { position: cell(3, 2) })
    await menu(A, 'Data', 'Sort sheet by column C, Z → A')
    await until(B, () => window.__sheet.model.getFormattedCellValue(0, 2, 3) === '20')
    if ((await shown(A, 1, 1)) !== 'Region') throw new Error('the frozen heading moved when sorting')
    await A.click('.grid-scroll', { position: cell(5, 8) })
    await A.keyboard.press(mod + '+z')
    await until(B, () => window.__sheet.model.getFormattedCellValue(0, 2, 3) === '10')
    ok('sort: rows move under a frozen heading, and one Undo puts them all back')

    // A shared filter hides East for both.
    await A.click('.grid-scroll', { position: cell(1, 2) })
    await A.click('[aria-label="Create a filter"]')
    await until(B, () => !!window.__sheet.filter)
    await A.click('.grid-scroll', { position: { x: 46 + 90 - 10, y: 24 + 12 } })
    await A.waitForSelector('.sp-float')
    await A.click('.sp-float .chart-check:has-text("East") input')
    await A.click('.sp-float button:text-is("OK")')
    await until(B, () => window.__sheet.hidden.has(5))
    ok('filter: the filter and what it hides reach the colleague')

    // A filter view hides North for its opener only.
    await menu(A, 'Data', 'Filter views', 'Create new filter view')
    await A.waitForSelector('.sp-viewbar')
    await A.click('.grid-scroll', { position: { x: 46 + 90 - 10, y: 24 + 12 } })
    await A.waitForSelector('.sp-float')
    await A.click('.sp-float .chart-check:has-text("North") input')
    await A.click('.sp-float button:text-is("OK")')
    await until(A, () => window.__sheet.hidden.has(2) && window.__sheet.hidden.has(4))
    await B.waitForTimeout(800)
    if (await B.evaluate(() => window.__sheet.hidden.has(2))) throw new Error('a filter view changed the colleague’s sheet')
    const viewUrl = A.url()
    if (!/fv=/.test(viewUrl)) throw new Error('the filter view is not in the address')
    await B.goto(viewUrl)
    await until(B, () => window.__sheet?.view && window.__sheet.hidden?.has(2))
    await B.click('[aria-label="Close filter view"]')
    await until(B, () => !window.__sheet.view && !window.__sheet.hidden.has(2))
    await A.click('[aria-label="Close filter view"]')
    ok('filter view: hides rows only for whoever opens it, and its link opens it for the colleague')

    // Data validation: a dropdown refuses other input; checkboxes toggle.
    await selectRange(A, [1, 2], [1, 6])
    await menu(A, 'Data', 'Data validation')
    await A.fill('[aria-label="Items"]', 'North\nSouth\nEast\nWest')
    await A.click('.chart-panel button:text-is("Save rule")')
    await A.click('[aria-label="Close data validation"]')
    await A.click('.grid-scroll', { position: cell(1, 2) })
    await A.keyboard.type('Mars')
    await A.keyboard.press('Enter')
    await A.waitForSelector('.toast-error')
    await A.keyboard.press('Escape')
    if ((await shown(A, 2, 1)) !== 'North') throw new Error('a refused value was kept')
    await selectRange(A, [4, 2], [4, 6])
    await menu(A, 'Insert', 'Checkbox')
    await A.click('.grid-scroll', { position: cell(4, 3) })
    await until(B, () => window.__sheet.model.getFormattedCellValue(0, 3, 4) === 'TRUE')
    ok('validation: a dropdown refuses other values, and a checkbox ticks for both people')

    // Conditional formatting colours amounts over 10.
    await selectRange(A, [3, 2], [3, 6])
    await menu(A, 'Format', 'Conditional formatting')
    await A.fill('[aria-label="Value or formula"]', '10')
    await A.click('.chart-panel button:text-is("Done")')
    await until(B, () => window.__sheet.sheet === 0 && !!window.__sheet.cell(3, 3).fill && !window.__sheet.cell(2, 3).fill)
    await A.click('[aria-label="Close conditional formatting"]')
    ok('conditional formatting: the rule colours matching cells for the colleague')

    // Font, size and wrapping.
    await A.click('.grid-scroll', { position: cell(2, 2) })
    await A.selectOption('[aria-label="Font"]', 'Georgia')
    await A.selectOption('[aria-label="Font size"]', '18')
    await until(B, () => { const f = window.__sheet.model.getCellStyle(0, 2, 2).style.font; return f.name === 'Georgia' && f.sz === 18 })
    if (!(await B.evaluate(() => window.__sheet.model.getRowHeight(0, 2) > 25))) throw new Error('the row did not grow for the larger text')
    ok('format: font and size reach the colleague and the row grows to fit')

    // A pivot table that follows new data.
    await A.click('.grid-scroll', { position: cell(1, 2) })
    await menu(A, 'Insert', 'Pivot table')
    await A.click('.modal button:text-is("Create")')
    await A.waitForSelector('[aria-label="Pivot table editor"]')
    await A.selectOption('[aria-label="Add to rows"]', { label: 'Region' })
    await A.selectOption('[aria-label="Add a value"]', { label: 'Amount' })
    await until(A, () => window.__sheet.model.getFormattedCellValue(window.__sheet.sheet, 1, 2) === 'Sum of Amount')
    const pivotSheet = await A.evaluate(() => window.__sheet.sheet)
    const table = () => A.evaluate((s) => [1, 2, 3, 4, 5].map((r) => [1, 2].map((c) => window.__sheet.model.getFormattedCellValue(s, r, c)).join('=')).join(' '), pivotSheet)
    if ((await table()) !== 'Region=Sum of Amount East=7 North=15 South=32 Grand total=54') throw new Error('pivot table: ' + await table())
    await B.evaluate(() => window.__sheet.useSheet(0))
    // Rows above are filtered or taller now, so the cell is chosen, not clicked.
    await B.focus('.grid-wrap')
    await B.evaluate(() => window.__sheet.select(7, 1))
    for (const [text, key] of [['West', 'Tab'], ['Fay', 'Tab'], ['9', 'Enter']]) {
      await B.keyboard.type(text)
      await B.keyboard.press(key)
    }
    await until(A, (s) => window.__sheet.model.getFormattedCellValue(s, 5, 1) === 'West' && window.__sheet.model.getFormattedCellValue(s, 6, 2) === '63', pivotSheet)
    ok('pivot table: sums by region, and a row the colleague adds shows up in it')

    // Find and replace across sheets.
    await A.evaluate(() => window.__sheet.useSheet(0))
    await A.click('.grid-scroll', { position: cell(5, 9) })
    await menu(A, 'Edit', 'Find and replace')
    await A.fill('.modal [aria-label="Find"]', 'South')
    await A.fill('.modal [aria-label="Replace with"]', 'Sud')
    await A.click('.modal button:text-is("Replace all")')
    await A.waitForSelector('.modal .sp-note:has-text("Replaced in")')
    await A.click('.modal [aria-label="Close"]')
    await until(B, () => window.__sheet.model.getFormattedCellValue(0, 3, 1) === 'Sud')
    ok('find and replace: replaces in every sheet, for both people')

    // Excel keeps the filter and the validation.
    await A.evaluate(() => {
      // Keep the file in the page instead of saving it to the Downloads folder.
      const click = HTMLAnchorElement.prototype.click
      const make = URL.createObjectURL
      let last = null
      URL.createObjectURL = (blob) => make.call(URL, (last = blob))
      HTMLAnchorElement.prototype.click = function () {
        if (this.download) window.__saved = { blob: last }
        else click.call(this)
      }
    })
    await menu(A, 'File', 'Download', 'Microsoft Excel (.xlsx)')
    await until(A, () => window.__saved, null, 20000)
    const b64 = await A.evaluate(async () => {
      const buf = new Uint8Array(await window.__saved.blob.arrayBuffer())
      let s = ''
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000))
      return btoa(s)
    })
    const zip = await JSZip.loadAsync(Buffer.from(b64, 'base64'))
    const xml = await zip.file('xl/worksheets/sheet1.xml').async('string')
    for (const part of ['<autoFilter ', '<dataValidation ', '<pane ', 'hidden="1"']) if (!xml.includes(part)) throw new Error('the Excel file lacks ' + part)
    if (Object.keys(zip.files).some((f) => /sheet[4-9]\.xml$/.test(f))) throw new Error('hidden helper sheets went into the Excel file')
    ok('Excel: the download keeps frozen rows, the filter and its hidden rows, and the validation')

    // Typing a table on a new sheet: its tab's menu, Enter after Tab, a
    // pasted row filling a taller selection, fill down, and a pound amount.
    await A.click('[aria-label="Add sheet"]')
    await A.click('.sheet-tab.on')
    await A.waitForSelector('.menu-fixed .menu-item:has-text("Rename")')
    const covered = await A.evaluate(() => {
      const b = [...document.querySelectorAll('.menu-fixed .menu-item')].find((e) => e.textContent.includes('Rename')).getBoundingClientRect()
      return !document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.closest('.menu-fixed')
    })
    if (covered) throw new Error('the sheet tab menu is hidden')
    await A.click('.menu-fixed .menu-item:has-text("Rename")')
    await A.waitForSelector('.sheet-tab-name:focus')
    await A.keyboard.type('Tips')
    await A.keyboard.press('Enter')
    await until(B, () => window.__sheet.sheets.some((sh) => sh.name === 'Tips'))
    const tips = await A.evaluate(() => window.__sheet.sheet)
    await A.click('.grid-scroll', { position: cell(1, 1) })
    for (const [text, key] of [['Name', 'Tab'], ['Tips', 'Enter'], ['Ivan', 'Tab'], ['42', 'Enter'], ['Jo', 'Tab'], ['38', 'Enter'], ['Kim', 'Tab'], ['51', 'Enter']]) {
      await A.keyboard.type(text)
      await A.keyboard.press(key)
    }
    // The box is redrawn on the next frame, which a background tab does late.
    await until(A, () => document.querySelector('.formula-bar .ref').textContent === 'A5').catch(async () => {
      throw new Error('Enter after Tab did not go back to column A: ' + (await A.textContent('.formula-bar .ref')))
    })
    await A.click('.grid-scroll', { position: cell(3, 2) })
    await A.keyboard.type('=B2*2')
    await A.keyboard.press('Enter')
    await A.click('.grid-scroll', { position: cell(3, 2) })
    await A.keyboard.press(`${mod}+c`)
    await selectRange(A, [3, 3], [3, 4])
    await A.keyboard.press(`${mod}+v`)
    await until(A, (s) => window.__sheet.model.getCellContent(s, 4, 3) === '=B4*2', tips)
    await A.keyboard.press(`${mod}+z`)
    await until(A, (s) => window.__sheet.model.getCellContent(s, 3, 3) === '' && window.__sheet.model.getCellContent(s, 4, 3) === '', tips)
    await selectRange(A, [3, 2], [3, 4])
    await A.keyboard.press(`${mod}+d`)
    await until(B, (s) => window.__sheet.model.getCellContent(s, 4, 3) === '=B4*2' && window.__sheet.model.getFormattedCellValue(s, 4, 3) === '102', tips)
    await A.click('.grid-scroll', { position: cell(2, 6) })
    await A.keyboard.press('F2')
    await A.waitForSelector('.cell-editor:focus')
    await A.keyboard.insertText('£12.50')
    await A.keyboard.press('Enter')
    await until(B, (s) => window.__sheet.model.getCellContent(s, 6, 2) === '12.5' && window.__sheet.model.getFormattedCellValue(s, 6, 2) === '£12.50', tips)
    ok('typing a table: the tab menu renames, Enter goes back to the first column, a row pastes into a taller selection (one Undo), fill down, £ amounts')

    // A name Excel refuses is explained in plain words and the field stays
    // open to correct it.
    await A.dblclick('.sheet-tab.on')
    await A.waitForSelector('.sheet-tab-name:focus')
    await A.keyboard.press(`${mod}+a`)
    await A.keyboard.type('Week: 49')
    if ((await A.getAttribute('.sheet-tab-name', 'aria-invalid')) !== 'true') throw new Error('the tab field does not show the name is not allowed')
    await A.keyboard.press('Enter')
    await A.waitForSelector(".toast:has-text(\"A sheet name can't contain\")", { timeout: 3000 })
    if (!(await A.$('.sheet-tab-name:focus'))) throw new Error('the tab field closed on a refused name')
    await A.keyboard.press('Escape')
    if ((await A.evaluate((s) => window.__sheet.sheets[s].name, tips)) !== 'Tips') throw new Error('the refused name changed the sheet')
    ok('sheet names: a colon is explained and the field stays open; Escape keeps the old name')

    // The workbook's hidden sheets (charts, filters) are added as edits that
    // reach the colleague too; the engine's selected sheet must stay the one
    // on screen, or copy and paste act on the hidden sheet.
    await selectRange(A, [1, 1], [2, 5])
    await A.click('[aria-label="Insert chart"]')
    await until(B, () => window.__sheet.sheets.some((sh) => sh.name.startsWith('_charts_')))
    for (const [name, page] of [['admin', A], ['colleague', B]]) {
      const v = await page.evaluate(() => ({ open: window.__sheet.sheet, engine: window.__sheet.model.getSelectedView().sheet }))
      if (v.open !== v.engine) throw new Error(`${name}: the engine selected sheet ${v.engine} while ${v.open} is on screen`)
    }
    const bSheet = await B.evaluate(() => window.__sheet.sheet)
    await B.click('.grid-scroll', { position: cell(1, 1) })
    await B.keyboard.press(`${mod}+c`)
    await B.click('.grid-scroll', { position: cell(8, 1) })
    await B.keyboard.press(`${mod}+v`)
    await until(B, (s) => window.__sheet.model.getCellContent(s, 1, 8) === window.__sheet.model.getCellContent(s, 1, 1), bSheet)
    await B.keyboard.press(`${mod}+z`)
    await until(B, (s) => window.__sheet.model.getCellContent(s, 1, 8) === '', bSheet)
    ok('hidden sheets: after a chart arrives, both people still copy and paste on the sheet they see')

    // A note is written on a cell, reaches the colleague and shows beside the
    // cell; a rule can carry help alone; a picture goes in, moves with a drag
    // and is deleted.
    await A.click('[aria-label="Add sheet"]')
    const plain = await A.evaluate(() => window.__sheet.sheets[window.__sheet.sheet].name)
    await B.click('.sheet-tab:text-is("' + plain + '")')
    await A.click('.grid-scroll', { position: cell(5, 8) })
    await A.keyboard.press('Shift+F2')
    await A.waitForSelector('.sheet-note:focus')
    await A.keyboard.type('Counted twice')
    await A.click('.sp-foot .btn:has-text("Save")')
    await A.waitForSelector('.sheet-tip:has-text("Counted twice")')
    await until(B, () => window.__sheet.notes.size === 1)
    if (await B.$('.sheet-tip')) throw new Error('the note shows away from its cell')
    const over = await B.locator('.grid-scroll').boundingBox()
    await B.mouse.move(over.x + cell(5, 8).x, over.y + cell(5, 8).y)
    await B.waitForSelector('.sheet-tip:has-text("Counted twice")')
    await B.mouse.move(over.x + cell(5, 10).x, over.y + cell(5, 10).y)
    await B.waitForSelector('.sheet-tip', { state: 'detached' })
    await A.evaluate(async ([id, sheet]) => {
      const r = await fetch(`/api/v1/documents/${id}/sheet-ops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: [{ op: 'validation', sheet, range: 'F8', rule: { type: 'any' }, help: 'Whole hours' }] }) })
      if (!r.ok) throw new Error(await r.text())
    }, [doc.id, plain])
    await until(B, () => window.__sheet.sheetRules.length === 1)
    await B.click('.grid-scroll', { position: cell(6, 8) })
    await B.waitForSelector('.sheet-tip:has-text("Whole hours")')
    const choosing = A.waitForEvent('filechooser')
    await menu(A, 'Insert', 'Picture')
    await (await choosing).setFiles({ name: 'square.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') })
    await A.waitForSelector('.picture.on img')
    await until(B, () => { const i = document.querySelector('.picture img'); return i?.complete && i.naturalWidth === 1 })
    const at = await A.locator('.picture').boundingBox()
    await A.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
    await A.mouse.down()
    await A.mouse.move(at.x + at.width / 2 + 60, at.y + at.height / 2 + 30, { steps: 4 })
    await A.mouse.up()
    await until(B, (x) => window.__sheet.meta('picture')[0]?.x > x, await B.evaluate(() => window.__sheet.colX[4] + 40))
    await A.keyboard.press('Delete')
    await until(B, () => !document.querySelector('.picture'))
    ok('a note shows beside its cell for both people, help shows without a rule, a picture is added, moved and deleted')

    // A sheet duplicated from its tab, and a copy of the whole spreadsheet,
    // which opens at once and is the server's too.
    const tabs = await A.locator('.sheet-tabs .sheet-tab').count()
    await A.click('.sheet-tab:text-is("' + plain + '")')
    if (!(await A.$('.menu-item:has-text("Duplicate")'))) await A.click('.sheet-tab.on')
    await A.click('.menu-item:has-text("Duplicate")')
    await A.waitForSelector('.sheet-tab.on:text-is("' + plain + ' (2)")')
    await until(B, (n) => document.querySelectorAll('.sheet-tabs .sheet-tab').length === n, tabs + 1)
    await until(A, () => window.__sheet.notes.size === 1)
    await menu(A, 'File', 'Make a copy')
    await A.waitForURL((u) => u.pathname.startsWith('/s/') && !u.pathname.includes(doc.id))
    const copied = new URL(A.url()).pathname.split('/').pop()
    try {
      await until(A, (n) => document.querySelectorAll('.sheet-tabs .sheet-tab').length === n, tabs + 1)
      let twin
      for (let i = 0; i < 40 && !twin; i++) {
        twin = await A.evaluate(async (id) => { const r = await fetch('/api/v1/documents/' + id); return r.ok ? r.json() : null }, copied)
        if (!twin) await A.waitForTimeout(100)
      }
      if (twin?.title !== 'Copy of E2E sheet tools') throw new Error('the copy on the server: ' + JSON.stringify(twin))
    } finally {
      await A.goto(BASE + '/s/' + doc.id)
      await A.evaluate(async (id) => fetch('/api/docs/' + id, { method: 'DELETE' }), copied)
    }
    await until(A, () => window.__sheet?.model && window.__sheet.sock?.online, null, 20000)
    ok('copies: a sheet from its tab, notes included, and the whole spreadsheet from the File menu')

    // A formula that reads another spreadsheet, which then follows it, for a
    // colleague who cannot open that one too; undone, redone, and let go of.
    const rates = await A.evaluate(async () => (await fetch('/api/v1/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'sheet', title: 'E2E rates', content: 'Name,Rate\nAda,50\nBo,60' }) })).json())
    try {
      await A.goto(BASE + '/s/' + doc.id)
      await until(A, () => window.__sheet?.model && window.__sheet.sock?.online && window.__sheet.spreadsheets().some((d) => d.title === 'E2E rates'), null, 20000)
      await A.click('.sheet-tabs button[aria-label="Add sheet"]')
      await A.click('.grid-scroll', { position: cell(1, 1) })
      await A.keyboard.type("='[Nothing here]Sheet1'!A1")
      await A.keyboard.press('Enter')
      await A.waitForSelector('.toast:has-text("You have no spreadsheet called")')
      await A.keyboard.press('Escape')
      const tab = await A.evaluate(() => window.__sheet.sheets[window.__sheet.sheet].name)
      const inB = (r, c, want) => until(B, ([tab, r, c, want]) => { const m = window.__sheet.model; const s = m.getWorksheetsProperties().findIndex((x) => x.name === tab); return s >= 0 && m.getFormattedCellValue(s, r, c) === want }, [tab, r, c, want])
      await A.keyboard.type("='[e2e rates]Sheet1'!B2*2")
      await A.keyboard.press('Enter')
      await until(A, () => window.__sheet.model.getFormattedCellValue(window.__sheet.sheet, 1, 1) === '100')
      await inB(1, 1, '100')
      await A.click('.grid-scroll', { position: cell(1, 1) })
      await until(A, () => document.querySelector('input[aria-label="Cell contents"]').value === "='[E2E rates]Sheet1'!B2*2")
      // Filled down it reads the next row, which is let through as well.
      await selectRange(A, [1, 1], [1, 2])
      await A.keyboard.press(mod + '+d')
      await inB(2, 1, '120')
      await A.keyboard.press(mod + '+z')
      await until(A, () => window.__sheet.model.getFormattedCellValue(window.__sheet.sheet, 2, 1) === '')
      await A.keyboard.press(mod + '+Shift+z')
      await inB(2, 1, '120')
      await A.evaluate(async (id) => fetch(`/api/v1/documents/${id}/cells`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start: 'B2', values: [[70], [80]] }) }), rates.id)
      await inB(1, 1, '140')
      await inB(2, 1, '160')
      await menu(A, 'Data', 'Linked spreadsheets…')
      await A.waitForSelector('.sl-list .list-row:has-text("E2E rates")')
      await A.click('.sl-list button:has-text("Keep values only")')
      await until(A, () => !document.querySelector('.sl-list') && window.__sheet.model.getCellContent(window.__sheet.sheet, 1, 1) === '140')
      await A.keyboard.press('Escape')
      await inB(1, 1, '140')
    } finally {
      await A.evaluate(async (id) => fetch('/api/docs/' + id, { method: 'DELETE' }), rates.id)
    }
    ok('links: a formula reads another spreadsheet and follows it, for a colleague too; filled, undone, and kept as values')

    // With one menu open, clicking another opens it.
    await A.click('.mb-btn:text-is("File")')
    await A.click('.mb-btn:text-is("Edit")')
    await A.waitForSelector('.menubar .mb-drop .mb-label:text-is("Fill down")', { timeout: 3000 })
    await A.keyboard.press('Escape')
    ok('menus: clicking another menu while one is open shows it')

    if (problems.length) throw new Error('problems during the run:\n' + problems.join('\n'))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 12).join('\n'))
    for (const [name, page] of Object.entries(pages)) {
      const at = await page.evaluate(() => {
        const s = window.__sheet
        return { url: location.href, model: !!s?.model, online: s?.sock?.online, sel: s?.sel, cf: s?.model?.getConditionalFormattingList(0), toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent), panel: document.querySelector('.chart-panel')?.getAttribute('aria-label') }
      }).catch((x) => x.message)
      console.error(`  ${name}: ${JSON.stringify(at)}`)
    }
    if (problems.length) console.error(problems.slice(0, 12).join('\n'))
    process.exitCode = 1
  } finally {
    if (created) await cleanup?.(created).catch(() => {})
    await b.close()
  }
})()
