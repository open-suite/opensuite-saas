// End-to-end check of a message's attachment cards and the attachment viewer:
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-attachments.cjs
//
// Puts a message with four attachments in the inbox (long names, a PDF, a
// photo, a Word file, a short text file) and checks, wide and on a phone:
// every card is the same width, a size never wraps, a long name is cut in the
// middle so its extension still shows, the full name is the tooltip, and
// nothing moves as thumbnails arrive. Then: the PDF card shows page 1,
// Download is the only action floating on hover, "Download all" is a zip of
// all four, a photo and a PDF open in the viewer (whose arrows step through
// the two, with Download and nothing else), Esc closes. A click opens the
// rest in the app: the text file and the Word file in Docs, an Excel and an
// OpenDocument spreadsheet in Sheets, a PowerPoint file in Slides (its
// picture shows, and is stored), each in the "From mail" folder, with no copy
// of the file saved; opening one again opens the same document.
// OS_SHOTS=<dir> also saves screenshots in light and dark.
const path = require('path')
const { connect, login, collect, BASE } = require('./browser.cjs')
const fs = require('fs')
const { photoPng, xlsx, ods } = require('./fixtures.cjs')

const RUN = Date.now().toString(36)
const FILES = [
  { name: 'Settlement Report 27-11-2026 Department of Finance and Economic Development.pdf', type: 'application/pdf', pdf: true },
  { name: '11e67f17-79bf-4945-913c-f2a1b3c4d5e6.png', type: 'image/png', png: true },
  { name: 'Quarterly board minutes and resolutions for the financial year 2026.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docx: true },
  { name: `notes-${RUN}.txt`, type: 'text/plain' },
]

function onePagePdf(title) {
  const text = `BT /F1 22 Tf 60 760 Td (${title}) Tj ET 0.9 0.3 0.2 rg 60 600 300 120 re f`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const at = objs.map((o, i) => {
    const off = out.length
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
    return off
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out)
}

const check = (ok, what) => {
  if (!ok) throw new Error(what)
  console.log(' ok   ' + what)
}

;(async () => {
  const b = await connect()
  const problems = []
  let page
  let email = null
  let reply = null
  let sheetsMail = null
  let fromMailBefore = null
  const made = [] // documents opened from attachments
  try {
    page = await b.open()
    collect(page, 'reader', problems)
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    const fromMail = () => page.evaluate(() => fetch('/api/files').then((r) => r.json()).then((l) => l.nodes.find((n) => n.kind === 'folder' && !n.parent && !n.trashed && n.name === 'From mail')))
    fromMailBefore = await fromMail()
    const run = RUN
    const subject = `Attachments check ${run}`
    const bodies = FILES.map((f) => (f.pdf ? onePagePdf('Settlement ' + run) : f.png ? photoPng(800, 600, 7) : Buffer.from('Attachment check ' + run + '\n'.repeat(3))).toString('base64'))
    email = await page.evaluate(async ({ files, bodies, subject }) => {
      const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
      const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
      const inbox = boxes.list.find((m) => m.role === 'inbox').id
      const boot = await fetch('/api/boot').then((r) => r.json())
      const me = boot.mail?.address || boot.user.email
      const attachments = []
      for (let i = 0; i < files.length; i++) {
        // A real Word file, so Open in Docs has something to convert.
        const body = files[i].docx
          ? new Uint8Array(await (await fetch('/api/convert?from=html&to=docx', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: '<h1>Board minutes</h1><p>The board approved the budget.</p>' })).arrayBuffer())
          : Uint8Array.from(atob(bodies[i]), (c) => c.charCodeAt(0))
        const up = await fetch('/api/mail/upload', { method: 'POST', headers: { 'Content-Type': files[i].type }, body }).then((r) => r.json())
        attachments.push({ blobId: up.blobId, type: files[i].type, name: files[i].name, disposition: 'attachment' })
      }
      const [[, set]] = await jmap([['Email/set', { create: { m: {
        mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Finance', email: me }], to: [{ email: me }],
        subject, receivedAt: new Date().toISOString(),
        bodyValues: { t: { value: 'The settlement report and the site photo are attached.' } }, textBody: [{ partId: 't', type: 'text/plain' }], attachments,
      } } }, '0']])
      return set.created.m.id
    }, { files: FILES, bodies, subject })

    const openMessage = async () => {
      await page.goto(BASE + '/mail')
      // A reload keeps the conversation that was open (it is a history
      // step), and on a phone the list is then hidden behind it.
      await page.waitForSelector('.mrow', { state: 'attached' })
      if ((await page.$eval('.read-scroll h1', (h) => h.textContent).catch(() => '')) !== subject) await page.click(`.mrow:has-text("${subject}")`)
      await page.waitForFunction((s) => document.querySelector('.read-scroll h1')?.textContent === s && document.querySelectorAll('.attc').length === 4, subject)
    }
    // layout reads every card: its box, and whether its size and name fit.
    const layout = () => page.$$eval('.attc', (cards) => cards.map((c) => {
      const r = c.getBoundingClientRect()
      const size = c.querySelector('.attc-size')
      const tail = c.querySelector('.attc-tail').getBoundingClientRect()
      const name = c.querySelector('.attc-name').getBoundingClientRect()
      return {
        w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top),
        sizeLines: Math.round(size.getBoundingClientRect().height / parseFloat(getComputedStyle(size).lineHeight)),
        sizeText: size.textContent,
        tailText: c.querySelector('.attc-tail').textContent,
        tailInside: tail.width > 0 && tail.right <= name.right + 0.5 && tail.left >= name.left - 0.5,
        title: c.querySelector('.attc-main').title,
      }
    }))
    const checkLayout = (cards, where) => {
      check(new Set(cards.map((c) => c.w)).size === 1, `${where}: every card is the same width (${cards[0].w} px)`)
      check(cards.every((c) => c.sizeLines === 1), `${where}: no size wraps (${cards.map((c) => c.sizeText).join(', ')})`)
      cards.forEach((c, i) => {
        const ext = FILES[i].name.slice(FILES[i].name.lastIndexOf('.'))
        check(c.tailText.endsWith(ext) && c.tailInside, `${where}: "${FILES[i].name.slice(0, 24)}…" shows its end "${c.tailText}"`)
        check(c.title === FILES[i].name, `${where}: the full name is the tooltip`)
      })
    }

    // Wide.
    await openMessage()
    const before = await layout()
    checkLayout(before, 'wide')
    await page.waitForFunction(() => [...document.querySelectorAll('.attc-thumb img')].length === 2 && [...document.querySelectorAll('.attc-thumb img')].every((i) => i.complete && i.naturalWidth), null, { timeout: 30000 })
    const after = await layout()
    check(after.every((c, i) => c.w === before[i].w && c.h === before[i].h && c.x === before[i].x && c.y === before[i].y), 'nothing moves as the thumbnails arrive')
    check(await page.$eval('.attc:nth-child(1) .attc-thumb img', (i) => i.classList.contains('attc-page')), 'the PDF card shows its first page')
    check(await page.$eval('.attc:nth-child(3) .attc-thumb', (t) => !t.querySelector('img') && !!t.querySelector('.kind-icon')), 'the Word file shows its type icon')

    await page.hover('.attc:nth-child(3)')
    await page.waitForTimeout(250)
    check(await page.$eval('.attc:nth-child(3) .attc-actions', (a) => getComputedStyle(a).opacity === '1' && a.children.length === 1 && !!a.querySelector('a[download][aria-label^="Download"]')), 'hovering a card shows Download and nothing else')
    check(await page.$eval('.attc:nth-child(1) .attc-actions', (a) => getComputedStyle(a).opacity === '0'), 'the other cards keep it hidden')
    check(await page.$$eval('.attc-main', (l) => l.map((x) => x.getAttribute('aria-label').split(' ')[0]).join()) === 'Open,Open,Open,Open', 'every card opens in the app')

    // The scan also finds the Word file's own zip entries; only the four
    // attachment names count.
    const zip = await page.$eval('.attc-all', async (a) => {
      const res = await fetch(a.href)
      const buf = new Uint8Array(await res.arrayBuffer())
      const names = []
      for (let i = 0; i + 30 < buf.length; i++) {
        if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 3 && buf[i + 3] === 4) {
          const n = buf[i + 26] | (buf[i + 27] << 8)
          names.push(new TextDecoder().decode(buf.slice(i + 30, i + 30 + n)))
        }
      }
      return { type: res.headers.get('content-type'), names, file: a.getAttribute('download') }
    })
    check(zip.type === 'application/zip' && zip.names.filter((n) => FILES.some((f) => f.name === n)).length === 4, `"Download all" is a zip of all four (${zip.file})`)

    const shots = process.env.OS_SHOTS
    const shoot = async (name) => {
      if (!shots) return
      await page.mouse.move(5, 5)
      const el = await page.$('.read-scroll')
      await el.screenshot({ path: path.join(shots, name) })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await shoot('attachments-light.png')
    await page.emulateMedia({ colorScheme: 'dark' })
    await shoot('attachments-dark.png')
    if (shots) {
      await page.hover('.attc:nth-child(1)')
      await page.waitForTimeout(250)
      await (await page.$('.attc-wrap')).screenshot({ path: path.join(shots, 'attachments-hover-dark.png') })
    }
    await page.emulateMedia({ colorScheme: 'light' })

    // The viewer: a photo, the arrows, a PDF, Esc.
    await page.click('.attc:nth-child(2) .attc-main')
    await page.waitForSelector('.pdf-overlay .img-stage[data-ready]')
    check((await page.textContent('.pdf-overlay .preview-count')).trim() === '2 of 2', 'the photo opens in the viewer, "2 of 2" (the PDF and the photo)')
    check(await page.$eval('.pdf-overlay .preview-float', (f) => f.children.length === 1 && !!f.querySelector('a[download]')), 'only Download floats in the viewer')
    if (shots) await page.screenshot({ path: path.join(shots, 'viewer-image-light.png') })
    await page.keyboard.press('+')
    await page.waitForFunction(() => document.querySelector('.img-stage.zoomed'))
    await page.keyboard.press('0')
    await page.waitForFunction(() => document.querySelector('.img-stage.fit'))
    check(true, 'the photo zooms with + and fits again with 0')
    await page.keyboard.press('ArrowLeft')
    await page.waitForSelector('.pdf-overlay .pdf-pages[data-ready]')
    check((await page.textContent('.pdf-overlay .preview-count')).trim() === '1 of 2', 'ArrowLeft steps to the PDF, which shows')
    if (shots) {
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.waitForTimeout(200)
      await page.screenshot({ path: path.join(shots, 'viewer-pdf-dark.png') })
      await page.emulateMedia({ colorScheme: 'light' })
    }
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('.pdf-overlay'))
    check(true, 'Esc closes the viewer')

    // A phone.
    await page.setViewportSize({ width: 390, height: 844 })
    await openMessage()
    const phone = await layout()
    checkLayout(phone, 'phone')
    check(phone[0].y === phone[1].y && phone[2].y > phone[0].y, 'phone: two cards a row')
    check(await page.$eval('.attc:nth-child(1) .attc-actions', (a) => matchMedia('(hover: none)').matches ? getComputedStyle(a).opacity === '1' : true), 'phone: the actions show without hover where there is none')
    if (shots) await shoot('attachments-phone-light.png')
    await page.setViewportSize({ width: 1440, height: 900 })

    // A click opens the rest in the app: each a new document, filed in
    // "From mail", with no copy of the file saved; a second click opens the
    // same document.
    const bootDocs = () => page.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((b) => b.docs || []))
    const filesNamed = (name) => page.evaluate((name) => fetch('/api/files').then((res) => res.json()).then((l) => l.nodes.filter((n) => n.name === name)), name)
    const opened = async (kind, what) => {
      const id = page.url().split('/').pop()
      made.push(id)
      let doc
      for (let i = 0; i < 40 && !doc; i++) {
        doc = (await bootDocs()).find((d) => d.id === id)
        if (!doc) await page.waitForTimeout(250)
      }
      const folder = await fromMail()
      check(doc && doc.kind === kind && folder && doc.folder === folder.id, `${what} is filed in "From mail"`)
      return id
    }
    const docText = (text) => page.waitForFunction((t) => document.querySelector('.paper')?.textContent.includes(t), text)
    await openMessage()
    await page.click('.attc:nth-child(4) .attc-main')
    await docText('Attachment check ' + run)
    check(true, 'a text file opens in Docs with its text')
    const textDoc = await opened('doc', "the text file's document")
    await openMessage()
    await page.click('.attc:nth-child(4) .attc-main')
    await docText('Attachment check ' + run)
    check(page.url().endsWith('/d/' + textDoc), 'opening it again opens the same document')

    await openMessage()
    await page.click('.attc:nth-child(3) .attc-main')
    await docText('The board approved the budget.')
    await page.waitForFunction(() => document.querySelector('.doc-title')?.value === 'Board minutes')
    check(true, 'a Word file opens in Docs, titled by its heading')
    const wordDoc = await opened('doc', "the Word file's document")
    // Another device (a fresh page) finds the same document on the server.
    const other = await b.open()
    collect(other, 'other device', problems)
    await login(other, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    await other.goto(BASE + '/mail')
    await other.click(`.mrow:has-text("${subject}")`)
    await other.waitForFunction(() => document.querySelectorAll('.attc').length === 4)
    await other.click('.attc:nth-child(3) .attc-main')
    await other.waitForFunction((t) => document.querySelector('.paper')?.textContent.includes(t), 'The board approved the budget.')
    check(other.url().endsWith('/d/' + wordDoc), 'another device opens the same document')
    await other.close()
    check((await filesNamed(FILES[2].name)).length === 0 && (await filesNamed(FILES[3].name)).length === 0, 'no copy of the files is saved')

    // Spreadsheets and a presentation, in a message of their own.
    const sheetSubject = 'Spreadsheets check ' + run
    const books = [
      { name: `sales-${run}.xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: (await xlsx([['Shop', 'Sales'], ['Waterfront', 1200], ['Harbour', 950]])).toString('base64') },
      { name: `takings-${run}.ods`, type: 'application/vnd.oasis.opendocument.spreadsheet', body: (await ods([['Shop', 'Takings'], ['Waterfront', 1200], ['Harbour', 950], ['Total', { f: 'of:=SUM([.B2:.B3])', v: 2150 }]])).toString('base64') },
      { name: `webinar-${run}.pptx`, type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', body: fs.readFileSync(path.join(__dirname, '../server/demo/loom-webinar.pptx')).toString('base64') },
    ]
    sheetsMail = await page.evaluate(async ({ books, subject }) => {
      const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
      const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
      const inbox = boxes.list.find((m) => m.role === 'inbox').id
      const boot = await fetch('/api/boot').then((r) => r.json())
      const me = boot.mail?.address || boot.user.email
      const attachments = []
      for (const f of books) {
        const up = await fetch('/api/mail/upload', { method: 'POST', headers: { 'Content-Type': f.type }, body: Uint8Array.from(atob(f.body), (c) => c.charCodeAt(0)) }).then((r) => r.json())
        attachments.push({ blobId: up.blobId, type: f.type, name: f.name, disposition: 'attachment' })
      }
      const [[, set]] = await jmap([['Email/set', { create: { m: {
        mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Shops', email: me }], to: [{ email: me }],
        subject, receivedAt: new Date().toISOString(),
        bodyValues: { t: { value: 'This week\'s figures and the webinar deck.' } }, textBody: [{ partId: 't', type: 'text/plain' }], attachments,
      } } }, '0']])
      return set.created.m.id
    }, { books, subject: sheetSubject })
    const openBooks = async () => {
      await page.goto(BASE + '/mail')
      await page.click(`.mrow:has-text("${sheetSubject}")`)
      await page.waitForFunction(() => document.querySelectorAll('.attc').length === 3)
    }
    const openSheet = async (nth) => {
      await openBooks()
      await page.click(`.attc:nth-child(${nth}) .attc-main`)
      await page.waitForFunction(() => window.__sheet?.model && document.querySelector('.formula-bar .ref')?.textContent === 'A1', null, { timeout: 15000 })
    }
    const cell = (s, r, c) => page.evaluate(([s, r, c]) => window.__sheet.model.getFormattedCellValue(s, r, c), [s, r, c])
    await openSheet(1)
    check(await cell(0, 2, 1) === 'Waterfront' && await cell(0, 3, 2) === '950', 'an Excel file opens in Sheets with its cells')
    const book = await opened('sheet', "the Excel file's spreadsheet")
    await openSheet(1)
    check(page.url().endsWith('/s/' + book), 'opening it again opens the same spreadsheet')
    await openSheet(2)
    const total = await page.evaluate(() => window.__sheet.model.getCellContent(0, 4, 2))
    check(await cell(0, 4, 2) === '2150' && total === '=SUM(B2:B3)', `an OpenDocument file opens in Sheets with its cells and formulas (${total} = ${await cell(0, 4, 2)})`)
    const sheetNames = await page.evaluate(() => window.__sheet.model.getWorksheetsProperties().map((p) => p.name))
    check(sheetNames.includes('Takings') && sheetNames.includes('Notes'), 'every sheet of the OpenDocument file comes across, named (' + sheetNames.join(', ') + ')')
    if (process.env.OS_SHOTS) await page.screenshot({ path: path.join(process.env.OS_SHOTS, 'open-in-sheets-ods.png') })
    await opened('sheet', "the OpenDocument file's spreadsheet")

    await openBooks()
    await page.click('.attc:nth-child(3) .attc-main')
    await page.waitForFunction(() => document.querySelectorAll('.sl-strip .sl-thumb').length === 6, null, { timeout: 15000 })
    check(true, 'a PowerPoint file opens in Slides with its six slides')
    await opened('slides', "the PowerPoint file's presentation")
    // Its picture shows at once from this device and is then stored.
    const pictures = await page.evaluate(() => window.__deck.ydoc.getMap('slides').toJSON())
    const srcs = Object.values(pictures).flatMap((sl) => Object.values(sl.els || {})).filter((e) => e.type === 'image').map((e) => e.src)
    check(srcs.length > 0 && srcs.every((s) => /^\/api\/blobs\/[a-z0-9]{20}$/.test(s)), `the picture is named by the server's address (${srcs.join(', ')})`)
    let stored = false
    for (let i = 0; i < 40 && !stored; i++) {
      stored = await page.evaluate((srcs) => Promise.all(srcs.map((s) => fetch(s).then((r) => r.ok))).then((l) => l.every(Boolean)), srcs)
      if (!stored) await page.waitForTimeout(250)
    }
    check(stored, 'the picture is uploaded behind the open')
    check((await filesNamed(books[0].name)).length + (await filesNamed(books[2].name)).length === 0, 'no copy of the spreadsheet or presentation is saved')

    // Someone answers without the files: Forward still carries them (it
    // carries the conversation's files, not only the last message's).
    await openMessage()
    reply = await page.evaluate(async ({ id, subject }) => {
      const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
      const [[, got]] = await jmap([['Email/get', { ids: [id], properties: ['messageId', 'mailboxIds', 'from'] }, '0']])
      const m = got.list[0]
      const [[, set]] = await jmap([['Email/set', { create: { r: {
        mailboxIds: m.mailboxIds, keywords: {}, from: m.from, to: m.from, subject: 'Re: ' + subject, inReplyTo: m.messageId, references: m.messageId,
        receivedAt: new Date().toISOString(), bodyValues: { t: { value: 'Thanks, all received.' } }, textBody: [{ partId: 't', type: 'text/plain' }],
      } } }, '0']])
      return set.created.r.id
    }, { id: email, subject })
    await page.waitForFunction(() => document.querySelectorAll('.read-scroll .msg').length === 2, null, { timeout: 15000 })
    await page.click('.read-bar [aria-label="More actions"]')
    await page.click('.menu-item:has-text("Forward")')
    await page.waitForSelector('.compose')
    const chips = await page.$$eval('.compose .att .ellipsis', (x) => x.map((e) => e.textContent))
    check(chips.length === 4 && FILES.every((f) => chips.includes(f.name)), `Forward after a reply without files carries the conversation's four (${chips.length})`)
    await page.click('.compose [aria-label="Discard"]')

    check(problems.length === 0, 'no errors in the page' + (problems.length ? ': ' + problems.join('; ') : ''))
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 6).join('\n'))
    if (page && process.env.OS_SHOTS) await page.screenshot({ path: path.join(process.env.OS_SHOTS, 'failed.png') }).catch(() => {})
    process.exitCode = 1
  } finally {
    if (page && email) {
      await page.evaluate((id) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: [['Email/set', { destroy: id }, '0']] }) }), [email, reply, sheetsMail].filter(Boolean)).catch(() => {})
    }
    if (page && made.length) await page.evaluate((ids) => Promise.all(ids.map((id) => fetch('/api/docs/' + id, { method: 'DELETE' }))), made).catch(() => {})
    // The "From mail" folder this run made, if there was none before.
    if (page && fromMailBefore === undefined) {
      await page.evaluate(() => fetch('/api/files').then((r) => r.json()).then((l) => l.nodes.filter((n) => n.kind === 'folder' && !n.parent && n.name === 'From mail').forEach((n) => fetch('/api/files/' + n.id, { method: 'DELETE' })))).catch(() => {})
    }
    await b.close()
  }
})()
