// End-to-end check of a message's attachment cards and the attachment viewer:
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-attachments.cjs
//
// Puts a message with four attachments in the inbox (long names, a PDF, a
// photo, a Word file, a short text file) and checks, wide and on a phone:
// every card is the same width, a size never wraps, a long name is cut in the
// middle so its extension still shows, the full name is the tooltip, and
// nothing moves as thumbnails arrive. Then: the PDF card shows page 1, the
// actions float on hover, "Download all" is a zip of all four, a photo and a
// PDF open in the viewer, the arrows step through the attachments, Esc
// closes. OS_SHOTS=<dir> also saves screenshots in light and dark.
const path = require('path')
const { connect, login, collect, BASE } = require('./browser.cjs')
const { photoPng } = require('./fixtures.cjs')

const RUN = Date.now().toString(36)
const FILES = [
  { name: 'Settlement Report 27-11-2026 Department of Finance and Economic Development.pdf', type: 'application/pdf', pdf: true },
  { name: '11e67f17-79bf-4945-913c-f2a1b3c4d5e6.png', type: 'image/png', png: true },
  { name: 'Quarterly board minutes and resolutions for the financial year 2026.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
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
  let saved = []
  try {
    page = await b.open()
    collect(page, 'reader', problems)
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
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
        const body = Uint8Array.from(atob(bodies[i]), (c) => c.charCodeAt(0))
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
      await page.click(`.mrow:has-text("${subject}")`)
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
    check(await page.$eval('.attc:nth-child(3) .attc-actions', (a) => getComputedStyle(a).opacity === '1' && !!a.querySelector('a[download]') && !!a.querySelector('[aria-label="Save to Files"]')), 'hovering a card shows Download and Save to Files')
    check(await page.$eval('.attc:nth-child(1) .attc-actions', (a) => getComputedStyle(a).opacity === '0'), 'the other cards keep them hidden')
    await page.hover('.attc:nth-child(4)')
    await page.click('.attc:nth-child(4) [aria-label="Save to Files"]')
    await page.waitForFunction((r) => document.body.textContent.includes(`Saved "notes-${r}.txt" to My files`), run)
    check(true, 'Save to Files on a card saves it')
    saved = await page.evaluate((r) => fetch("/api/files").then((res) => res.json()).then((l) => l.nodes.filter((n) => n.name === `notes-${r}.txt`).map((n) => n.id)), run)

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
    check(zip.type === 'application/zip' && zip.names.length === 4 && FILES.every((f) => zip.names.includes(f.name)), `"Download all" is a zip of all four (${zip.file})`)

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
    check((await page.textContent('.pdf-overlay .preview-count')).trim() === '2 of 4', 'the photo opens in the viewer, "2 of 4"')
    check(!!(await page.$('.pdf-overlay .preview-float a[download]')) && !!(await page.$('.pdf-overlay .preview-float [aria-label="Save to Files"]')), 'Download and Save to Files float in the viewer')
    if (shots) await page.screenshot({ path: path.join(shots, 'viewer-image-light.png') })
    await page.keyboard.press('+')
    await page.waitForFunction(() => document.querySelector('.img-stage.zoomed'))
    await page.keyboard.press('0')
    await page.waitForFunction(() => document.querySelector('.img-stage.fit'))
    check(true, 'the photo zooms with + and fits again with 0')
    await page.keyboard.press('ArrowLeft')
    await page.waitForSelector('.pdf-overlay .pdf-pages[data-ready]')
    check((await page.textContent('.pdf-overlay .preview-count')).trim() === '1 of 4', 'ArrowLeft steps to the PDF, which shows')
    if (shots) {
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.waitForTimeout(200)
      await page.screenshot({ path: path.join(shots, 'viewer-pdf-dark.png') })
      await page.emulateMedia({ colorScheme: 'light' })
    }
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.querySelector('.pdf-overlay .preview-count')?.textContent.trim() === '3 of 4')
    // Download floats over every attachment in the viewer (the stage itself has none).
    check(!!(await page.$('.pdf-overlay .preview-float a[download]')), 'the Word file, stepped to, offers its download')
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

    // Someone answers without the files: Forward still carries them (it
    // carries the conversation's files, not only the last message's).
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
    await page.click('.read-bar [aria-label="Forward"]')
    await page.waitForSelector('.compose')
    const chips = await page.$$eval('.compose .att .ellipsis', (x) => x.map((e) => e.textContent))
    check(chips.length === 4 && FILES.every((f) => chips.includes(f.name)), `Forward after a reply without files carries the conversation's four (${chips.length})`)
    await page.click('.compose [aria-label="Discard"]')

    check(problems.length === 0, 'no errors in the page' + (problems.length ? ': ' + problems.join('; ') : ''))
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 6).join('\n'))
    process.exitCode = 1
  } finally {
    if (page && email) {
      await page.evaluate((id) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: [['Email/set', { destroy: id }, '0']] }) }), [email, reply].filter(Boolean)).catch(() => {})
    }
    if (page && saved.length) await page.evaluate((ids) => Promise.all(ids.map((id) => fetch('/api/files/' + id, { method: 'DELETE' }))), saved).catch(() => {})
    await b.close()
  }
})()
