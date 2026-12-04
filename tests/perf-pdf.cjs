// Speed check for the PDF viewer, against the product rule: on a warm app,
// clicking a PDF puts its first page on screen within 100 ms. Timed inside the
// page, from the click to the frame that paints the drawn first page.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/perf-pdf.cjs
//
// Puts daily-report style messages in the inbox (a six-page PDF each, named
// without an extension, the way the report that prompted this arrives) and
// one PDF in a new folder in Files, and removes them afterwards. Also checks
// that the attachment is shown with its extension and fetched only once.
//
// The app is a returning visitor's (service worker installed, page loaded
// again). Mail is measured three ways:
// - a message below the conversations the app warms ahead, read for a second
//   before the PDF is clicked (its bytes are fetched when it is opened);
// - the same, clicked the moment the attachment shows: then the budget is
//   from the bytes' arrival to the painted page, with no further requests;
// - the newest message, whose PDF the app already put on the device.
// And a photo attached to a message, read for a second, opened in the image
// viewer.
const { connect, login, BASE } = require('./browser.cjs')
const { photoPng } = require('./fixtures.cjs')

const BUDGET = 100
const MESSAGES = 5
const EARLY = 3
const PHOTOS = 3 // messages with a photo, opened in the image viewer
const FILLERS = 8 // newer messages without attachments, above the measured ones
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
let over = false
function report(label, samples, budget = BUDGET) {
  const m = med(samples)
  if (budget && m > budget) over = true
  console.log(`${budget && m > budget ? 'OVER' : ' ok '}  ${label}: median ${m.toFixed(0)} ms (min ${Math.min(...samples).toFixed(0)}, max ${Math.max(...samples).toFixed(0)}, n=${samples.length})`)
}

// reportPdf writes a plain multi-page report: a title, a ruled table of
// figures and a footer on every page, in the standard fonts.
function reportPdf(title, pages = 6) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c)
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>']
  const kids = []
  for (let p = 0; p < pages; p++) {
    let s = `BT /F2 18 Tf 50 790 Td (${esc(title)}) Tj ET\nBT /F1 10 Tf 50 772 Td (Page ${p + 1} of ${pages}) Tj ET\n0.85 0.9 0.97 rg 50 730 495 18 re f 0 0 0 rg\n`
    s += 'BT /F2 9 Tf 56 736 Td (Department) Tj 180 0 Td (Target) Tj 80 0 Td (Actual) Tj 80 0 Td (Variance) Tj ET\n'
    for (let r = 0; r < 38; r++) {
      const y = 716 - r * 17
      const t = 1000 + ((p * 38 + r) * 7919) % 9000
      const a = t + (((p * 38 + r) * 104729) % 1200) - 600
      s += `BT /F1 9 Tf 56 ${y} Td (${esc(`Department ${p * 38 + r + 1} - Region ${(r % 7) + 1}`)}) Tj 180 0 Td (${t}) Tj 80 0 Td (${a}) Tj 80 0 Td (${a - t}) Tj ET\n`
      s += `0.8 G 50 ${y - 5} m 545 ${y - 5} l S\n`
    }
    s += `0.3 0.5 0.8 rg 50 40 ${40 + p * 60} 10 re f 0 0 0 rg BT /F1 8 Tf 50 26 Td (Generated for the speed check) Tj ET\n`
    const contents = objs.length + 2
    kids.push(objs.length + 1)
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${contents} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>`)
    objs.push(`<< /Length ${Buffer.byteLength(s)} >>\nstream\n${s}endstream`)
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => k + ' 0 R').join(' ')}] /Count ${pages} >>`
  let out = '%PDF-1.4\n'
  const at = objs.map((o, i) => {
    const off = Buffer.byteLength(out)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
    return off
  })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return out
}

;(async () => {
  const b = await connect()
  let page
  const made = { emails: [], folder: null }
  try {
    page = await b.open()
    await page.addInitScript(() => {
      performance.setResourceTimingBufferSize(100000)
      window.__until = (cond) => new Promise((res) => {
        if (cond()) return res()
        const mo = new MutationObserver(() => { if (cond()) { mo.disconnect(); res() } })
        mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true })
      })
      window.__painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
    })
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)

    const run = Date.now().toString(36)
    const now = Date.now()
    const min = 60000
    const messages = [
      { subject: `Kept report ${run}`, at: now, pdf: true, photo: photoPng(1000, 750, 9).toString('base64') },
      ...Array.from({ length: FILLERS }, (_, i) => ({ subject: `Note ${run} ${i + 1}`, at: now - (i + 1) * 1000 })),
      ...Array.from({ length: MESSAGES }, (_, i) => ({ subject: `Daily report ${run} ${i + 1}`, at: now - 60 * min - i * min, pdf: true })),
      ...Array.from({ length: EARLY }, (_, i) => ({ subject: `Early report ${run} ${i + 1}`, at: now - 120 * min - i * min, pdf: true })),
      ...Array.from({ length: PHOTOS }, (_, i) => ({ subject: `Site photo ${run} ${i + 1}`, at: now - 30 * min - i * min, photo: photoPng(1000, 750, i + 1).toString('base64') })),
    ].map((m, i) => ({ ...m, at: new Date(m.at).toISOString(), body: m.pdf ? reportPdf(`Department Performance ${run} #${i}`) : null }))
    Object.assign(made, await page.evaluate(async ({ messages, run }) => {
      const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
      const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
      const inbox = boxes.list.find((m) => m.role === 'inbox').id
      const boot = await fetch('/api/boot').then((r) => r.json())
      const me = boot.mail?.address || boot.user.email
      const emails = []
      for (const m of messages) {
        const attachments = []
        if (m.body) {
          const up = await fetch('/api/mail/upload', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: m.body }).then((r) => r.json())
          attachments.push({ blobId: up.blobId, type: 'application/pdf', name: 'Department Performance_20261204', disposition: 'attachment' })
        }
        if (m.photo) {
          const png = Uint8Array.from(atob(m.photo), (c) => c.charCodeAt(0))
          const up = await fetch('/api/mail/upload', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png }).then((r) => r.json())
          attachments.push({ blobId: up.blobId, type: 'image/png', name: 'IMG_2041.png', disposition: 'attachment' })
        }
        const [[, set]] = await jmap([['Email/set', { create: { m: {
          mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Reports', email: me }], to: [{ email: me }],
          subject: m.subject, receivedAt: m.at,
          bodyValues: { t: { value: 'Please find the daily report attached.' } }, textBody: [{ partId: 't', type: 'text/plain' }], attachments,
        } } }, '0']])
        emails.push(set.created.m.id)
      }
      const folder = await fetch('/api/files/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'PDF speed check ' + run }) }).then((r) => r.json())
      await fetch(`/api/files/upload?parent=${folder.id}&name=${encodeURIComponent('Quarterly report.pdf')}`, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: messages[0].body })
      return { emails, folder: folder.id }
    }, { messages, run }))

    // A returning visitor's app: installed on the device, loaded again, its
    // idle work (the viewer, the worker, the newest conversations) done.
    await page.goto(BASE + '/mail')
    await page.waitForSelector('.mrow')
    if (BASE.startsWith('https:')) await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 60000 })
    await page.waitForTimeout(3000)
    await page.goto(BASE + '/mail')
    await page.waitForSelector(`.mrow:has-text("Early report ${run} ${EARLY}")`)
    await page.waitForTimeout(3000)

    const click = (selector, ready) => page.evaluate(async ({ selector, ready }) => {
      const t = performance.now()
      document.querySelector(selector).click()
      // eslint-disable-next-line no-new-func
      await window.__until(new Function('return ' + ready))
      await window.__painted()
      return performance.now() - t
    }, { selector, ready })
    const ready = `!!document.querySelector('.pdf-pages[data-ready]')`
    const closed = `!document.querySelector('.pdf-overlay')`

    // Opens a conversation, waits `read` ms after its attachments show, clicks
    // the nth. Returns click → painted, the bytes' arrival → painted, and how
    // often the bytes were fetched.
    const openPdfIn = (subject, read, nth = 0) => page.evaluate(async ({ subject, read, nth }) => {
      const row = [...document.querySelectorAll('.mrow')].find((r) => r.textContent.includes(subject))
      const opened = performance.now()
      row.click()
      const card = () => document.querySelectorAll('.attc-main')[nth]
      await window.__until(() => document.querySelector('.read-scroll h1')?.textContent === subject && card())
      if (read) await new Promise((r) => setTimeout(r, read))
      const t = performance.now()
      card().click()
      await window.__until(() => document.querySelector('.pdf-pages[data-ready], .img-stage[data-ready]'))
      await window.__painted()
      const done = performance.now()
      const src = new URL(card().href).pathname
      const fetched = performance.getEntriesByType('resource').filter((e) => e.startTime >= opened - 1 && e.name.includes(src))
      const arrived = Math.max(t, ...fetched.map((e) => e.responseEnd))
      return { took: done - t, afterBytes: done - arrived, fetches: fetched.length, shown: card().title }
    }, { subject, read, nth })
    const closeViewer = async () => {
      await page.keyboard.press('Escape')
      await page.waitForFunction(new Function('return ' + closed))
      await page.waitForTimeout(150)
    }

    // First, as a returning visitor does: the newest message's PDF, clicked as
    // fast as a person can move to it. (Within some 150 ms of opening, a click
    // also waits for Mail's own work on opening a message: marking it read
    // redraws the list.)
    const fetchCounts = []
    const kept = await openPdfIn(`Kept report ${run}`, 300)
    fetchCounts.push(kept.fetches)
    await closeViewer()

    const firsts = []
    const agains = []
    for (let i = 0; i < MESSAGES; i++) {
      // Reading the message for a moment, as a person does before clicking.
      const r = await openPdfIn(`Daily report ${run} ${i + 1}`, 1000)
      if (r.shown !== 'Department Performance_20261204.pdf') throw new Error(`attachment shown as "${r.shown}"`)
      firsts.push(r.took)
      fetchCounts.push(r.fetches)
      const label = await page.textContent('.pdf-at')
      if (!/^1 \/ 6$/.test(label.trim())) throw new Error(`page counter reads "${label}"`)
      const drawn = await page.$$eval('.pdf-page canvas', (c) => c.length)
      if (drawn >= 6 && i === 0) console.log('info  every page was drawn at once (expected only those near the view)')
      await page.keyboard.press('PageDown')
      await page.waitForFunction(() => document.querySelector('.pdf-at')?.textContent.trim() === '2 / 6')
      await closeViewer()
      agains.push(await click('.attc-main', ready))
      await closeViewer()
    }
    report('mail: read a message 1 s, click its PDF, first page painted', firsts)
    report('mail: open the same PDF again', agains)

    const early = []
    const afterBytes = []
    for (let i = 0; i < EARLY; i++) {
      const r = await openPdfIn(`Early report ${run} ${i + 1}`, 0)
      early.push(r.took)
      afterBytes.push(r.afterBytes)
      fetchCounts.push(r.fetches)
      await closeViewer()
    }
    report('mail: click the PDF the moment it shows, click to painted (network bound)', early, 0)
    report('mail: the same, from the bytes arriving to the page painted', afterBytes)

    report('mail: newest message, PDF clicked 0.3 s after it shows (kept on the device)', [kept.took])

    // A photo: its card's thumbnail fetches it, and the viewer shows the same.
    const photos = []
    const photoBytes = []
    for (let i = 0; i < PHOTOS; i++) {
      const r = await openPdfIn(`Site photo ${run} ${i + 1}`, 1000)
      if (r.shown !== 'IMG_2041.png') throw new Error(`photo shown as "${r.shown}"`)
      photos.push(r.took)
      photoBytes.push(r.afterBytes)
      fetchCounts.push(r.fetches)
      await closeViewer()
    }
    // A 1.3 MB photo can take longer than the second to arrive over a slow
    // link: then the budget is from its arrival.
    report('mail: read a message 1 s, click its photo, picture painted (network bound)', photos, 0)
    report('mail: the same, from the bytes arriving to the picture painted', photoBytes)
    const keptPhoto = await openPdfIn(`Kept report ${run}`, 300, 1)
    if (keptPhoto.shown !== 'IMG_2041.png') throw new Error(`photo shown as "${keptPhoto.shown}"`)
    fetchCounts.push(keptPhoto.fetches)
    await closeViewer()
    report('mail: newest message, photo clicked 0.3 s after it shows (fetched in the background)', [keptPhoto.took])
    if (fetchCounts.some((n) => n > 1)) throw new Error(`an attachment was fetched more than once: ${fetchCounts}`)
    console.log(` ok   each attachment fetched at most once while measured (${fetchCounts.join(' ')})`)

    // Files: point at the PDF, then click it.
    await page.goto(BASE + '/files/folder/' + made.folder)
    await page.waitForSelector('.drive-row[href^="/files/file/"]')
    await page.waitForTimeout(1500)
    const files = []
    for (let i = 0; i < 9; i++) {
      await page.hover('.drive-row[href^="/files/file/"]')
      await page.waitForTimeout(250)
      files.push(await click('.drive-row[href^="/files/file/"]', ready))
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('.preview'))
      await page.mouse.move(5, 5)
      await page.waitForTimeout(150)
    }
    report('files: click a PDF, first page painted', files)

    const load = await page.evaluate(() => Array.from({ length: 9 }, () => {
      const t = performance.now()
      let x = 0
      for (let i = 0; i < 3e6; i++) x += Math.sqrt(i)
      return performance.now() - t + (x ? 0 : 0)
    }))
    console.log(`info  machine check: a fixed workload took ${med(load).toFixed(0)} ms (about 5 ms on an idle machine)`)
    if (over) throw new Error(`over the ${BUDGET} ms budget`)
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 6).join('\n'))
    process.exitCode = 1
  } finally {
    if (page) {
      await page.evaluate(async ({ emails, folder }) => {
        if (emails.length) await fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: [['Email/set', { destroy: emails }, '0']] }) })
        if (folder) await fetch('/api/files/' + folder, { method: 'DELETE' })
      }, made).catch(() => {})
    }
    await b.close()
  }
})()
