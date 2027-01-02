// Nothing appears to do nothing (AGENTS.md, north star): what can't be there
// at once shows its progress within 100 ms of the click, where the person
// clicked, and a failure says so there, with Retry. What is on the device
// still opens without a bar.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-progress.cjs [words of a check's name]
//
// OS_PHONE=1 runs it at a phone's size; OS_E2E_PART=1/3 runs every third
// check, so three runs side by side do all. The connection is made slow, cut and
// broken in the browser. Chat is checked where there is chat, with the
// colleague from tests/e2e.cjs. Everything it makes is removed again, but for
// two chat messages.
// OS_SHOTS=<folder> keeps a picture of each wait, in light and dark.
const path = require('path')
const { connect, login, remember, BASE } = require('./browser.cjs')
const { photoPng } = require('./fixtures.cjs')

const BUDGET = 100
const PHONE = !!process.env.OS_PHONE
const SHOTS = process.env.OS_SHOTS
const only = process.argv.slice(2).join(' ')
const [part, parts] = (process.env.OS_E2E_PART || '1/1').split('/').map(Number)
const RUN = Date.now().toString(36) + (PHONE ? 'p' : 'w') + part
let n = 0
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const KB = 1024

// pdfOf is a one-page PDF with size bytes nobody looks at inside.
function pdfOf(title, size) {
  const text = `BT /F1 22 Tf 60 760 Td (${title}) Tj ET 0.9 0.3 0.2 rg 60 600 300 120 re f`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${size} >>\nstream\n${'x'.repeat(size)}\nendstream`,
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

const line = `A line of the notes ${RUN}, as long as such a line is.\n`
const FILES = {
  // Small, and the connection slower: a mailbox takes 50 MB of uploads an hour.
  pdf: { name: `report-${RUN}.pdf`, type: 'application/pdf', body: pdfOf('Report ' + RUN, 250 * KB) },
  photo: { name: `photo-${RUN}.png`, type: 'image/png', body: photoPng(400, 300, 7) },
  text: { name: `notes-${RUN}.txt`, type: 'text/plain', body: Buffer.from(line.repeat(Math.ceil((200 * KB) / line.length))) },
  bin: { name: `backup-${RUN}.bin`, type: 'application/octet-stream', body: Buffer.alloc(300 * KB, 7) },
}

;(async () => {
  const b = await connect()
  const failed = []
  const made = { mail: [], files: [], docs: [] }
  let page, first

  // In the page: seen() is the first thing of a selector a person can see
  // now; act() clicks (or hands over files) and measures until one is.
  const helpers = () => {
    window.saved = [] // files handed to the person, not put on this computer
    const click = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function () {
      if (this.download && this.href.startsWith('blob:')) return void window.saved.push(this.download)
      return click.call(this)
    }
    window.said = []
    new MutationObserver(() => {
      const t = document.querySelector('.toasts [role=status]')?.textContent
      if (t && window.said.at(-1) !== t) window.said.push(t)
    }).observe(document, { childList: true, subtree: true, characterData: true })
    window.seen = (sel) => [...document.querySelectorAll(sel)].find((el) => {
      const r = el.getBoundingClientRect()
      if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false
      for (let e = el; e; e = e.parentElement) if (getComputedStyle(e).opacity === '0' || getComputedStyle(e).visibility === 'hidden') return false
      return true
    })
    const tick = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0) })
    window.act = async ({ on, files, shows, ms = 4000 }) => {
      let list
      if (files) {
        list = new DataTransfer()
        for (const f of files) list.items.add(new File([new Uint8Array(f.size).fill(7)], f.name, { type: f.type || 'application/octet-stream' }))
      }
      const el = document.querySelector(on)
      if (!el) throw new Error('nothing to click: ' + on)
      const t0 = performance.now()
      if (list) {
        el.files = list.files
        el.dispatchEvent(new Event('change', { bubbles: true }))
      } else el.click()
      while (performance.now() - t0 < ms) {
        const got = window.seen(shows)
        if (got) return { ms: performance.now() - t0, text: got.textContent }
        await tick()
      }
      return { ms: Infinity, text: '' }
    }
    // barred says whether a wait was ever to be seen before `ready`.
    window.barred = async ({ on, ready }) => {
      const t0 = performance.now()
      document.querySelector(on).click()
      let bar = null
      while (!window.seen(ready) && performance.now() - t0 < 4000) {
        bar ??= window.seen('.wait, .loading, .wait-over')?.className
        await new Promise((r) => requestAnimationFrame(r))
      }
      return { bar, ready: !!window.seen(ready), ms: performance.now() - t0 }
    }
  }

  const size = PHONE ? { width: 412, height: 915 } : { width: 1440, height: 900 }
  const open = async (beside) => {
    // A busy computer can take longer to make a tab than b.open waits.
    const p = await b.open({ ...size, beside }).catch(() => b.open({ ...size, beside }))
    p.setDefaultTimeout(15000)
    await p.addInitScript(helpers)
    p.net = await p.context().newCDPSession(p)
    await p.net.send('Network.enable')
    return p
  }
  // slow: bytes a second each way; 0 is as fast as it goes.
  const slow = (rate) => page.net.send('Network.emulateNetworkConditions', { offline: false, latency: rate ? 40 : 0, downloadThroughput: rate || -1, uploadThroughput: rate || -1 })
  const cut = (off) => page.net.send('Network.emulateNetworkConditions', { offline: off, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
  const shot = async (name) => {
    if (!SHOTS) return
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: path.join(SHOTS, `${name}-${PHONE ? 'phone' : 'wide'}-${colorScheme}.png`) })
    }
    await page.emulateMedia({ colorScheme: 'light' })
  }
  const act = async (what) => {
    const got = await page.evaluate((what) => window.act(what), what)
    if (got.ms > BUDGET) throw new Error(`${got.ms === Infinity ? 'nothing is shown' : `shown after ${got.ms.toFixed(0)} ms`}: ${what.shows}`)
    return got
  }
  const until = (sel, text = '') => page.waitForFunction(([sel, text]) => window.seen(sel)?.textContent.includes(text), [sel, text], { polling: 50 }).catch(() => { throw new Error(`no ${sel} with "${text}"`) })
  const gone = (sel) => page.waitForFunction((sel) => !document.querySelector(sel), sel, { polling: 50 }).catch(() => { throw new Error(`${sel} stays`) })
  // moves: the bar under sel tells a screen reader how far it is, and goes on.
  const moves = async (sel) => {
    const now = () => page.evaluate((sel) => Number(document.querySelector(sel + ' [role=progressbar]')?.getAttribute('aria-valuenow') ?? NaN), sel)
    await page.waitForFunction((sel) => document.querySelector(sel + ' [role=progressbar]')?.getAttribute('aria-valuenow'), sel, { polling: 30 }).catch(() => { throw new Error('the bar never says how far it is') })
    const from = await now()
    await page.waitForFunction(([sel, from]) => Number(document.querySelector(sel + ' [role=progressbar]')?.getAttribute('aria-valuenow')) > from, [sel, from], { polling: 30 }).catch(() => { throw new Error(`the bar stays at ${from}%`) })
  }
  // calm: the app rehearses its editors while idle just after it starts, which
  // on a busy computer holds the page up for longer than what is measured.
  const calm = () => page.evaluate(() => new Promise((done) => {
    let t = setTimeout(done, 1200)
    new PerformanceObserver(() => {
      clearTimeout(t)
      t = setTimeout(done, 1200)
    }).observe({ type: 'longtask' })
    setTimeout(done, 10000)
  }))
  const savedAs = (name) => page.waitForFunction((name) => window.saved.includes(name), name, { polling: 50 }).catch(async () => { throw new Error(`${name} was not saved: ${await page.evaluate(() => window.saved.join())}`) })

  const check = async (name, fn) => {
    if (only && !name.includes(only)) return
    if (n++ % parts !== part - 1) return
    const t0 = Date.now()
    try {
      page = await open(first)
      await fn()
      console.log(`  ok  ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
    } catch (e) {
      failed.push(name)
      console.log(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 5).join('\n      ')}`)
      if (SHOTS) await page?.screenshot({ path: path.join(SHOTS, `FAIL-${name.replace(/\W+/g, '-')}.png`) }).catch(() => {})
    } finally {
      if (page) {
        await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
        await slow(0).catch(() => {})
        await page.close().catch(() => {})
      }
    }
  }

  try {
    first = await open()
    await login(first, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    // A mailbox of a new account takes a moment.
    for (let i = 0; i < 40 && !(await first.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.mail?.address || ''))); i++) await wait(500)
    const post = (url, body, type = 'application/json') => first.evaluate(async ({ url, body, type }) => {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body: type === 'application/json' ? body : Uint8Array.from(atob(body), (c) => c.charCodeAt(0)) })
      if (!r.ok) throw new Error(url + ' ' + r.status)
      return r.json()
    }, { url, body: Buffer.isBuffer(body) ? body.toString('base64') : JSON.stringify(body), type })
    const jmap = (calls) => post('/api/mail/jmap', { methodCalls: calls }).then((r) => r.methodResponses.map((x) => x[1]))
    const boot = await first.evaluate(() => fetch('/api/boot').then((r) => r.json()))
    const me = boot.mail?.address || boot.user.email
    const [{ list: boxes }] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
    const inbox = boxes.find((m) => m.role === 'inbox').id
    const blobs = {} // subject -> its files
    const mail = async (subject, list) => {
      const attachments = []
      // A few bytes of its own, so each message has files of its own.
      for (const f of list) attachments.push({ blobId: (await post('/api/mail/upload', Buffer.concat([f.body, Buffer.from('\n%' + subject)]), f.type)).blobId, type: f.type, name: f.name, disposition: 'attachment' })
      const [set] = await jmap([['Email/set', { create: { m: {
        mailboxIds: { [inbox]: true }, keywords: { $seen: true }, from: [{ name: 'Finance', email: me }], to: [{ email: me }], subject, receivedAt: new Date().toISOString(),
        bodyValues: { t: { value: 'The files are attached.' } }, textBody: [{ partId: 't', type: 'text/plain' }], attachments,
      } } }, '0']])
      made.mail.push(set.created.m.id)
      // In the message they have other ids than the uploads had.
      const [{ list: [stored] }] = await jmap([['Email/get', { ids: [set.created.m.id], properties: ['attachments'] }, '0']])
      blobs[subject] = stored.attachments.map((a) => a.blobId)
    }
    const order = ['pdf', 'photo', 'text', 'bin']
    const folder = await post('/api/files/folders', { name: 'Waiting ' + RUN })
    made.files.push(folder.id)
    const stored = {}
    for (const k of order) stored[k] = await post(`/api/files/upload?parent=${folder.id}&name=${FILES[k].name}`, FILES[k].body, FILES[k].type)
    await first.route('**/api/mail/blob/**', (r) => r.abort()) // what is fetched ahead would then be on the device
    await first.goto(BASE + '/mail')
    await first.waitForSelector('.mail-rows')
    await first.waitForTimeout(2500) // the app is on the device
    await first.goto(BASE + '/api/health')

    // message opens one whose files the device doesn't have: nothing is
    // fetched ahead until it is open and the connection is slow, and never
    // another message's. allow: '' none, 'own', 'refuse' (the server fails).
    let allow = ''
    const message = async (n, rate) => {
      allow = ''
      if (!blobs[`Waiting ${n} ${RUN}`]) await mail(`Waiting ${n} ${RUN}`, order.map((k) => FILES[k]))
      const own = blobs[`Waiting ${n} ${RUN}`]
      await page.route('**/api/mail/blob/**', (r) => {
        if (!allow || !own.some((id) => r.request().url().includes(id))) return r.abort()
        return allow === 'own' ? r.continue() : r.fulfill({ status: 500, body: '{}' })
      })
      await page.goto(BASE + '/mail')
      await page.click(`.mrow:has-text("Waiting ${n} ${RUN}")`)
      await page.waitForFunction(() => document.querySelectorAll('.attc').length === 4)
      await page.waitForTimeout(700)
      allow = 'own'
      if (rate) await slow(rate)
    }
    const card = (k) => `.attc:nth-child(${order.indexOf(k) + 1})`

    await check('mail: downloading shows on the card, with how far, and is told to a screen reader', async () => {
      await message(1, 120 * KB)
      await act({ on: card('bin') + ' .attc-main', shows: card('bin') + ' .wait' })
      await until(card('bin') + ' .wait', 'Downloading')
      await moves(card('bin'))
      await shot('mail-download')
      await savedAs(FILES.bin.name)
      await gone(card('bin') + ' .wait')
      const said = await page.evaluate(() => window.said.join(' | '))
      if (!said.includes('Downloading ' + FILES.bin.name) || !said.includes('done')) throw new Error('told: ' + said)
    })

    await check('mail: opening in the app shows on the card until it opens', async () => {
      await message(1, 100 * KB)
      await act({ on: card('text') + ' .attc-main', shows: card('text') + ' .wait' })
      await until(card('text') + ' .wait', 'Downloading')
      await moves(card('text'))
      await shot('mail-open')
      await page.waitForURL('**/d/*')
      made.docs.push(page.url().split('/').pop())
      await until('.paper', 'A line of the notes')
    })

    await check('mail: a PDF and a photo not on the device show it in the viewer; on the device, no bar', async () => {
      await message(3, 100 * KB)
      await act({ on: card('pdf') + ' .attc-main', shows: '.pdf-overlay .loading' })
      await until('.pdf-overlay .loading', 'Downloading')
      await moves('.pdf-overlay .loading')
      await shot('mail-pdf')
      await page.waitForSelector('.pdf-overlay .pdf-pages[data-ready]')
      await page.keyboard.press('Escape')
      await gone('.pdf-overlay')
      await act({ on: card('photo') + ' .attc-main', shows: '.pdf-overlay .loading, .pdf-overlay .img-stage[data-ready]' })
      await page.waitForSelector('.pdf-overlay .img-stage[data-ready]')
      await page.keyboard.press('Escape')
      await gone('.pdf-overlay')
      await slow(0)
      for (const [k, ready] of [['pdf', '.pdf-overlay .pdf-pages[data-ready]'], ['photo', '.pdf-overlay .img-stage[data-ready] img']]) {
        await page.waitForTimeout(500)
        const got = await page.evaluate((a) => window.barred(a), { on: card(k) + ' .attc-main', ready })
        if (!got.ready) throw new Error(`the ${k} does not open again`)
        if (got.bar) throw new Error(`the ${k} is on the device, and "${got.bar}" shows first`)
        await page.keyboard.press('Escape')
        await gone('.pdf-overlay')
      }
    })

    await check('mail: cut off halfway, and refused, the card says so and Retry finishes', async () => {
      await message(2, 80 * KB)
      await act({ on: card('bin') + ' .attc-main', shows: card('bin') + ' .wait' })
      await moves(card('bin'))
      await cut(true)
      await until(card('bin') + ' .wait-failed', 'The connection was lost.')
      await shot('mail-lost')
      await cut(false)
      allow = 'refuse'
      await page.click(card('bin') + ' .wait-do')
      await until(card('bin') + ' .wait-failed', "couldn't be opened")
      allow = 'own'
      await page.click(card('bin') + ' .wait-do')
      await savedAs(FILES.bin.name)
      await gone(card('bin') + ' .wait')
    })

    await check('mail: Download all shows on its button', async () => {
      await message(2, 400 * KB)
      await act({ on: '.attc-all', shows: '.attc-all .wait-over' })
      await shot('mail-zip')
      await page.waitForFunction(() => window.saved.some((n) => n.endsWith('.zip')), null, { polling: 100 })
    })

    await check('mail: a folder that is not on the device says it is loading, and why it could not', async () => {
      let how = 'hold'
      await page.route('**/api/mail/jmap*', async (r) => {
        if (!(r.request().postData() || '').includes('"Email/query"')) return r.continue()
        if (how === 'hold') await wait(1500)
        return (how === 'refuse' ? r.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"No."}' }) : r.continue()).catch(() => {})
      })
      await page.goto(BASE + '/mail')
      await page.waitForSelector(PHONE ? '.mail-narrow' : '.folder')
      await page.fill('.mail input[type=search]', 'zzunheardof' + RUN)
      await until('.mail-rows .loading', 'Searching')
      await shot('mail-search')
      how = 'refuse'
      await page.fill('.mail input[type=search]', 'zzanother' + RUN)
      await until('.mail-rows .loading-failed', 'Retry')
      how = ''
      await page.click('.mail-rows .loading-failed button')
      await until('.mail-rows .empty', 'No results')
    })

    await check('mail: an attachment on its way up shows in its chip', async () => {
      await page.goto(BASE + '/mail')
      await page.click(PHONE ? '.mail-narrow button:has-text("Compose")' : 'button:has-text("Compose")')
      await page.waitForSelector('.compose-body')
      await slow(150 * KB)
      await act({ on: '.compose input[type=file]', files: [{ name: 'figures.bin', size: 500 * KB }], shows: '.compose .att [role=progressbar]' })
      await moves('.compose .att')
      await shot('mail-upload')
      await gone('.compose .att [role=progressbar]')
      await slow(0)
      await page.click('.compose footer [aria-label="Discard"]')
      await gone('.compose')
    })

    const inFolder = async (rate) => {
      await page.goto(`${BASE}/files/folder/${folder.id}`)
      await page.waitForSelector(`[data-key]:has-text("${FILES.bin.name}")`)
      await page.waitForTimeout(400)
      if (rate) await slow(rate)
    }

    await check('files: uploading shows on the row; cut off, it says so and Retry finishes', async () => {
      await inFolder(200 * KB)
      const name = `upload-${RUN}.bin`
      await act({ on: '.drive input[type=file]', files: [{ name, size: 800 * KB }], shows: '.drive-row .upl [role=progressbar], .ftile .upl [role=progressbar]' })
      await moves('.upl')
      await shot('files-upload')
      await cut(true)
      await until('.drive-why', 'The connection was lost.')
      await shot('files-upload-lost')
      await cut(false)
      await page.click(`[data-key]:has-text("${name}") .wait-do`)
      await page.waitForFunction((name) => {
        const row = [...document.querySelectorAll('[data-key]')].find((r) => r.textContent.includes(name))
        return row && !row.querySelector('.upl, .wait-do')
      }, name, { polling: 100 })
      const there = await page.evaluate((name) => fetch('/api/files').then((r) => r.json()).then((l) => l.nodes.filter((n) => n.name === name).length), name)
      if (there !== 1) throw new Error(`the server has ${there} of it`)
    })

    await check('files: a preview not on the device shows it, and its Download shows on the button', async () => {
      await page.goto(`${BASE}/files/folder/${folder.id}`)
      await page.waitForSelector(`[data-key]:has-text("${FILES.text.name}")`)
      await slow(200 * KB)
      await act({ on: `a[href="/files/file/${stored.text.id}"]`, shows: '.preview .loading' })
      await until('.preview .loading', 'Downloading')
      await moves('.preview .loading')
      await shot('files-preview')
      await page.waitForSelector('.preview-text')
      await act({ on: '.preview-bar a[download]', shows: '.preview-bar .wait-over' })
      await shot('files-download')
      await savedAs(FILES.text.name)
    })

    await check('files: a preview that fails says so, with Retry', async () => {
      // Only the one asked for again is let through: a preview also fetches
      // the files beside it.
      const other = await post('/api/files/folders', { name: 'Waiting too ' + RUN })
      made.files.push(other.id)
      const stored = {}
      for (const k of ['text', 'photo', 'pdf']) stored[k] = await post(`/api/files/upload?parent=${other.id}&name=${FILES[k].name}`, FILES[k].body, FILES[k].type)
      let through = ''
      await page.route('**/api/files/*/content*', (r) => (through && r.request().url().includes(through) ? r.continue() : r.fulfill({ status: 500, body: '{}' })))
      await page.goto(`${BASE}/files/folder/${other.id}`)
      for (const [k, ready] of [['text', '.preview-text'], ['photo', '.preview .img-stage[data-ready]'], ['pdf', '.preview .pdf-pages[data-ready]']]) {
        await page.click(`a[href="/files/file/${stored[k].id}"]`)
        await until('.preview .loading-failed', 'Retry').catch((e) => { throw new Error(`${k}: ${e.message}`) })
        if (k === 'text') await shot('files-failed')
        through = stored[k].id
        await page.click('.preview .loading-failed button')
        await page.waitForSelector(ready).catch(() => { throw new Error(`${k}: Retry does not open it`) })
        await page.click('.preview-bar [aria-label="Close (Esc)"]')
        await gone('.preview')
      }
    })

    await check('docs: one that is not on this device says so, and opens once there is a connection', async () => {
      const doc = await post('/api/docs', { title: 'Waiting ' + RUN, kind: 'doc' })
      const book = await post('/api/docs', { title: 'Waiting too ' + RUN, kind: 'sheet' })
      const deck = await post('/api/docs', { title: 'Waiting three ' + RUN, kind: 'slides' })
      made.docs.push(doc.id, book.id, deck.id)
      await page.route('**/api/docs/*/state*', (r) => r.abort()) // recent ones are fetched ahead
      for (const [d, at, ready] of [[doc, '/d/', '.doc-view'], [book, '/s/', '.grid-wrap'], [deck, '/p/', '.sl-view']]) {
        await cut(false)
        await page.goto(BASE + '/files')
        await page.waitForSelector(`a[href$="${d.id}"]`)
        await calm()
        await cut(true)
        await act({ on: `a[href$="${d.id}"]`, shows: '.arriving, .page > .loading' }).catch((e) => { throw new Error(`${at} ${e.message}`) })
        await until('.arriving', "isn't on this device yet").catch((e) => { throw new Error(`${at} ${e.message}`) })
        await shot('opening' + at.replace(/\//g, '-') + 'offline')
        await cut(false)
        await gone('.arriving').catch((e) => { throw new Error(`${at} ${e.message}`) })
        await page.waitForSelector(ready)
      }
    })

    await check('docs: an export, an import and a picture put in show until they are done, and say when they fail', async () => {
      const doc = await post('/api/docs', { title: 'Waiting to go ' + RUN, kind: 'doc' })
      made.docs.push(doc.id)
      let how = 'hold'
      const hold = async (r) => {
        if (r.request().method() !== 'POST') return r.continue()
        if (how === 'refuse') return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Not this time."}' })
        await wait(1200)
        return r.continue().catch(() => {})
      }
      await page.route('**/api/convert*', hold)
      await page.route('**/api/blobs*', hold)
      await page.goto(BASE + '/d/' + doc.id)
      await page.waitForSelector('.doc-live .paper')
      await calm()
      // pick answers the next "choose a file" with this one.
      const pick = (name, type, b64) => page.evaluate(({ name, type, b64 }) => {
        const click = HTMLInputElement.prototype.click
        HTMLInputElement.prototype.click = function () {
          if (this.type !== 'file') return click.call(this)
          HTMLInputElement.prototype.click = click
          const dt = new DataTransfer()
          dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type }))
          this.files = dt.files
          this.onchange()
        }
      }, { name, type, b64 })
      if (await page.isVisible('.menubar .mb-btn')) {
        const word = async () => {
          await page.click('.menubar .mb-btn:text-is("File")')
          await page.locator('.menubar .menu-item:has(.mb-label:text-is("Download"))').last().hover({ force: true })
          await page.locator('.menubar .menu-item:has(.mb-label:text-is("Microsoft Word (.docx)"))').last().evaluate((el) => (el.id = 'the-item'))
        }
        await word()
        await act({ on: '#the-item', shows: '.toast-wait .wait' })
        await until('.toast-wait .wait', 'Exporting')
        await shot('docs-export')
        await savedAs(`Waiting to go ${RUN}.docx`)
        await gone('.toast-wait')
        how = 'refuse'
        await word()
        await page.evaluate(() => { window.saved = []; document.querySelector('#the-item').click() })
        await until('.toast-wait .wait-failed', 'Not this time.')
        await shot('docs-export-failed')
        how = ''
        await page.click('.toast-wait .wait-do')
        await savedAs(`Waiting to go ${RUN}.docx`)
        how = 'hold'
        await calm()
        await pick('small.png', 'image/png', photoPng(40, 30).toString('base64'))
        await act({ on: '[aria-label="Image"]', shows: '.toast-wait .wait' })
        await until('.toast-wait .wait', 'Uploading')
        await page.waitForSelector('.doc-live .paper img[src^="/api/blobs/"]')
        await gone('.toast-wait')
      }
      await page.goto(BASE + '/files')
      await calm()
      await page.click('button:has-text("New")')
      await pick(`plan-${RUN}.docx`, FILES.bin.type, Buffer.from('not a Word file').toString('base64'))
      await page.locator('.menu-item:has-text("Import Word, Excel or Markdown")').evaluate((el) => (el.id = 'the-item'))
      await act({ on: '#the-item', shows: '.toast-wait .wait' })
      await until('.toast-wait .wait', 'Importing')
      await shot('docs-import')
      await until('.toast-wait .wait-failed', 'Retry')
      await page.click('.toast-wait [aria-label="Dismiss"]')
      await gone('.toast-wait')
    })

    const { state } = remember()
    if (boot.chat && state.colleague?.changed) {
      const talk = async () => {
        await page.goto(BASE + '/chat')
        const name = boot.people.find((p) => p.email === state.colleague.user)?.name
        await page.click(`.conv >> text=${name}`)
        await page.waitForSelector('.chat-main .composer textarea')
        await page.waitForTimeout(500)
      }
      await check('chat: a file shows on the message on its way up, and on its name on its way down; a picture in the viewer', async () => {
        await talk()
        await page.setInputFiles('.chat-main input[type=file]', { name: `chat-${RUN}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(600 * KB, 7) })
        await page.waitForSelector('.chat-main .ch-wait-item')
        await slow(200 * KB)
        await act({ on: '.chat-main .composer .send, .chat-main .composer [aria-label="Send"]', shows: '.chat-main .ch-up [role=progressbar]' })
        await moves('.chat-main .ch-up')
        await shot('chat-upload')
        await gone('.chat-main .ch-up')
        await slow(0)
        await page.setInputFiles('.chat-main input[type=file]', { name: FILES.photo.name, mimeType: 'image/png', buffer: FILES.photo.body })
        await page.waitForSelector('.chat-main .ch-wait-item')
        await page.click('.chat-main .composer .send, .chat-main .composer [aria-label="Send"]')
        await page.waitForSelector(`.chat-main .bubble-row:not(.pending) img.shot[alt="${FILES.photo.name}"]`)
        await page.waitForTimeout(800)
        await talk() // loaded again, so without the sender's own copies
        await page.waitForSelector(`.chat-main img.shot[alt="${FILES.photo.name}"]`)
        await slow(150 * KB)
        await act({ on: `.chat-main img.shot[alt="${FILES.photo.name}"]`, shows: '.pdf-overlay .loading' })
        await shot('chat-picture')
        await page.waitForSelector('.pdf-overlay .img-stage[data-ready]')
        await page.keyboard.press('Escape')
        await gone('.pdf-overlay')
        await page.evaluate((n) => { [...document.querySelectorAll('.chat-main .ch-file')].find((f) => f.textContent.includes(n)).id = 'the-file' }, `chat-${RUN}.bin`)
        await act({ on: '#the-file button', shows: '#the-file .wait' })
        await moves('#the-file')
        await shot('chat-download')
        await savedAs(`chat-${RUN}.bin`)
      })
    } else console.log('      (chat not checked: no chat here, or no colleague yet)')
  } catch (e) {
    failed.push('setting up')
    console.log('FAIL  ' + e.message.split('\n').slice(0, 3).join('\n'))
  } finally {
    // Removed as it was made, by the first tab.
    await first?.evaluate(async ({ mail, files, docs }) => {
      const send = (method, url, body) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).catch(() => {})
      if (mail.length) await send('POST', '/api/mail/jmap', { methodCalls: [['Email/set', { destroy: mail }, '0']] })
      for (const id of files) await send('DELETE', '/api/files/' + id)
      for (const id of docs) await send('DELETE', '/api/docs/' + id)
    }, made).catch(() => {})
    await b.close()
    console.log(failed.length ? `FAILED: ${failed.length}` : 'all good')
    process.exitCode = failed.length ? 1 : 0
  }
})()
