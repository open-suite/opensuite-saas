// Speed check for the PDF viewer, against the product rule: on a warm app,
// clicking a PDF puts its first page on screen within 100 ms. Timed inside the
// page, from the click to the frame that paints the drawn first page.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/perf-pdf.cjs
//
// Puts five daily-report style messages in the inbox (a six-page PDF each,
// named without an extension, the way the report that prompted this arrives)
// and one PDF in a new folder in Files, and removes them afterwards. Also
// checks that the attachment is shown with its extension.
const { connect, login, BASE } = require('./browser.cjs')

const BUDGET = 100
const MESSAGES = 5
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
      window.__until = (cond) => new Promise((res) => {
        if (cond()) return res()
        const mo = new MutationObserver(() => { if (cond()) { mo.disconnect(); res() } })
        mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true })
      })
      window.__painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
    })
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)

    const run = Date.now().toString(36)
    const pdfs = Array.from({ length: MESSAGES }, (_, i) => reportPdf(`Department Performance ${run} #${i + 1}`))
    Object.assign(made, await page.evaluate(async ({ pdfs, run }) => {
      const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
      const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
      const inbox = boxes.list.find((m) => m.role === 'inbox').id
      const boot = await fetch('/api/boot').then((r) => r.json())
      const me = boot.mail?.address || boot.user.email
      const emails = []
      for (let i = 0; i < pdfs.length; i++) {
        const up = await fetch('/api/mail/upload', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfs[i] }).then((r) => r.json())
        const [[, set]] = await jmap([['Email/set', { create: { m: {
          mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Reports', email: me }], to: [{ email: me }],
          subject: `Daily report ${run} ${i + 1}`, receivedAt: new Date(Date.now() - i * 60000).toISOString(),
          bodyValues: { t: { value: 'Please find the daily report attached.' } }, textBody: [{ partId: 't', type: 'text/plain' }],
          attachments: [{ blobId: up.blobId, type: 'application/pdf', name: 'Department Performance_20261204', disposition: 'attachment' }],
        } } }, '0']])
        emails.push(set.created.m.id)
      }
      const folder = await fetch('/api/files/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'PDF speed check ' + run }) }).then((r) => r.json())
      await fetch(`/api/files/upload?parent=${folder.id}&name=${encodeURIComponent('Quarterly report.pdf')}`, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfs[0] })
      return { emails, folder: folder.id }
    }, { pdfs, run }))

    // A warm app: loaded once, its idle work (the viewer, the worker) done.
    await page.goto(BASE + '/mail')
    await page.waitForSelector('.mrow')
    await page.waitForTimeout(2500)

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

    const firsts = []
    const agains = []
    for (let i = 0; i < MESSAGES; i++) {
      await page.click(`.mrow:has-text("Daily report ${run} ${i + 1}")`)
      await page.waitForSelector('.atts .att')
      const shown = await page.textContent('.atts .att .ellipsis')
      if (shown !== 'Department Performance_20261204.pdf') throw new Error(`attachment shown as "${shown}"`)
      // Reading the message for a moment, as a person does before clicking.
      await page.waitForTimeout(700)
      firsts.push(await click('.atts .att', ready))
      const label = await page.textContent('.pdf-at')
      if (!/^1 \/ 6$/.test(label.trim())) throw new Error(`page counter reads "${label}"`)
      const drawn = await page.$$eval('.pdf-page canvas', (c) => c.length)
      if (drawn >= 6 && i === 0) console.log('info  every page was drawn at once (expected only those near the view)')
      await page.keyboard.press('PageDown')
      await page.waitForFunction(() => document.querySelector('.pdf-at')?.textContent.trim() === '2 / 6')
      await page.keyboard.press('Escape')
      await page.waitForFunction(new Function('return ' + closed))
      await page.waitForTimeout(150)
      agains.push(await click('.atts .att', ready))
      await page.keyboard.press('Escape')
      await page.waitForFunction(new Function('return ' + closed))
      await page.waitForTimeout(150)
    }
    report('mail: click a PDF attachment, first page painted (first open)', firsts)
    report('mail: open the same PDF again', agains)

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
