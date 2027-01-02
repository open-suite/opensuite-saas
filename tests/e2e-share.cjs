// Sharing into Open Suite, and the Android app's bridge (AGENTS.md, "Android
// app"). The app itself is played by a stand-in for its OpenSuiteApp object,
// so this checks the web half; android/README.md says how to check the app.
//
//   OS_BASE=http://share.localhost:8655 node tests/e2e-share.cjs
//
// Makes its own organisation, so it only runs where sign-up is open.
//
//   pwa      an installed web app: a form posted to /share is kept by the
//            service worker, and the page offers it.
//   mail     what was shared fills a new mail: subject, text, attachment. With
//            no connection it is kept, and is one draft once back.
//   files    shared files are uploaded to Files.
//   chat     what was shared waits in the conversation's message box, with
//            what was being written there, and nothing is sent. Only where
//            chat runs.
//   push     the switches go to the app, not to the browser's push service;
//            refused in Android, the card says so.
//   save     a file the page made goes to the app.
//   sign-in  the page can change the address.
const { connect, BASE } = require('./browser.cjs')

let failed = 0
const check = (cond, msg, detail) => {
  if (!cond) failed++
  console.log((cond ? '  ok  ' : 'FAIL  ') + msg + (cond || detail === undefined ? '' : ' ' + JSON.stringify(detail)))
}

// What the app's bridge does (MainActivity.kt), as far as the page can tell.
function standIn() {
  const s = (window.__app = { asked: [], allowed: true, shared: null, parts: [], push: { chat: false, calls: false, mail: false } })
  window.OpenSuiteApp = {
    onmessage: null,
    postMessage(text) {
      const m = JSON.parse(text)
      s.asked.push(m)
      const out = { id: m.id }
      if (m.do === 'push' && s.allowed) s.push = { chat: m.chat, calls: m.calls, mail: m.mail }
      if (m.do === 'state' || m.do === 'push') Object.assign(out, s.push, { allowed: s.allowed, battery: false, failed: false })
      if (m.do === 'shared') out.shared = s.shared
      if (m.do === 'save') { s.parts.push(m); out.ok = true }
      if (m.do === 'sharedDone') s.shared = null
      setTimeout(() => this.onmessage({ data: JSON.stringify(out) }), 5)
    },
  }
}

;(async () => {
  const b = await connect()
  const errors = []
  try {
    const run = Date.now().toString(36)
    const signUp = (page, who) => page.evaluate(({ who, run }) => fetch('/api/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: `Share ${who} ${run}`, name: 'Sam Share', username: 'sam', password: 'made-up-' + run + '-pass' }),
    }).then((r) => r.status), { who, run })

    // --- the installed web app ---
    const web = await b.open({ width: 412, height: 915 })
    web.on('pageerror', (e) => errors.push('web: ' + e.message))
    await web.goto(BASE + '/')
    if (await signUp(web, 'web') !== 200) throw new Error('sign-up refused')
    await web.goto(BASE + '/')
    await web.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 20000 })
    const manifest = await web.evaluate(() => fetch('/manifest.webmanifest').then((r) => r.json()))
    check(manifest.share_target?.action === '/share', 'the manifest offers Open Suite as a share target')
    await web.evaluate(() => {
      const f = document.createElement('form')
      f.method = 'POST'; f.action = '/share'; f.enctype = 'multipart/form-data'
      const add = (name, value) => { const i = document.createElement('input'); i.name = name; i.value = value; f.append(i) }
      add('title', 'A page'); add('text', 'Worth reading'); add('url', 'https://example.com/a')
      const i = document.createElement('input'); i.type = 'file'; i.name = 'files'
      const d = new DataTransfer(); d.items.add(new File(['hello'], 'note.txt', { type: 'text/plain' })); i.files = d.files
      f.append(i)
      document.body.append(f); f.submit()
    })
    await web.waitForSelector('.share-file', { timeout: 10000 })
    const seen = await web.evaluate(() => document.querySelector('.share-what').innerText)
    check(/note\.txt/.test(seen) && /Worth reading\s+https:\/\/example\.com\/a/.test(seen), 'web app: the text, the link and the file are offered', seen)

    // --- the Android app ---
    const app = await b.open({ width: 412, height: 915 })
    app.on('pageerror', (e) => errors.push('app: ' + e.message))
    await app.addInitScript(standIn)
    await app.route('**/_app/shared/0', (r) => r.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') }))
    await app.goto(BASE + '/')
    await app.waitForSelector('.auth-card')
    await app.click('.auth-address')
    check(await app.evaluate(() => window.__app.asked.some((m) => m.do === 'address')), 'the sign-in page can change the address')
    if (await signUp(app, 'app') !== 200) throw new Error('sign-up refused')
    await app.goto(BASE + '/')
    await app.waitForSelector('.rail')
    await app.waitForFunction(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.mail?.ready), null, { timeout: 20000, polling: 1000 })
    const share = (s) => app.evaluate((s) => { window.__app.shared = s; return window.osOpen('/share') }, s)
    const picture = { name: 'Holiday.png', type: 'image/png', size: 70, url: '/_app/shared/0' }

    await share({ text: '', subject: '', files: [picture] })
    await app.click('text=Save to Files')
    await app.waitForSelector('text=Holiday.png')
    await app.waitForFunction(() => fetch('/api/files').then((r) => r.json()).then((x) => JSON.stringify(x).includes('Holiday.png')), null, { timeout: 15000, polling: 500 })
    check(true, 'a shared picture is saved to Files')
    check(await app.evaluate(() => window.__app.shared === null), 'what was shared is let go of')

    await share({ text: 'See <b>this</b>\nhttps://example.com/b', subject: 'Plans', files: [picture] })
    await app.click('text=New mail')
    await app.waitForSelector('text=Holiday.png', { timeout: 10000 })
    const mail = await app.evaluate(() => ({ subject: [...document.querySelectorAll('input')].map((i) => i.value).includes('Plans'), body: document.querySelector('[contenteditable=true]')?.innerText }))
    check(mail.subject && /See <b>this<\/b>\s+https:\/\/example\.com\/b/.test(mail.body || ''), 'a new mail has the subject, the text as typed, and the attachment', mail)

    // Shared with no connection, and the app gone before it is back.
    await app.click('.compose header [aria-label="Save and close"]')
    await app.context().setOffline(true)
    await share({ text: 'From the train', subject: 'Offline', files: [picture] })
    await app.click('text=New mail')
    await app.waitForSelector('.att-waiting:has-text("Holiday.png")', { timeout: 10000 })
    await app.waitForTimeout(1000)
    await app.goto('about:blank')
    await app.context().setOffline(false)
    await app.goto(BASE + '/mail')
    await app.waitForSelector('.rail')
    const drafts = () => app.evaluate(async () => {
      const ask = (methodCalls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls }) }).then((r) => r.json()).then((r) => r.methodResponses.map((x) => x[1]))
      const [, g] = await ask([['Email/query', { filter: { hasKeyword: '$draft' } }, 'q'], ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['subject', 'preview', 'attachments'] }, 'g']])
      return g.list.map((e) => [e.subject, e.preview, (e.attachments || []).map((a) => a.name).join()].join(' | ')).sort()
    })
    const want = (l) => l.length === 2 && l[0] === 'Offline | From the train | Holiday.png' && l[1].startsWith('Plans | ') && l[1].endsWith(' | Holiday.png')
    let kept = []
    for (let n = 0; n < 30 && !want(kept); n++) { await app.waitForTimeout(500); kept = await drafts() }
    await app.waitForTimeout(2000)
    kept = await drafts()
    check(want(kept), 'shared mail is in Drafts once each, file and all, also when shared offline and the app was closed', kept)

    if (await app.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.chat?.ready))) {
      const added = await app.evaluate(() => fetch('/api/admin/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Grace Hopper', username: 'grace' }) }).then((r) => r.status))
      if (added >= 300) throw new Error('adding a colleague: ' + added)
      await app.goto(BASE + '/')
      const sends = []
      app.on('request', (r) => /\/send\/m\.room\.message|media\/v3\/upload/.test(r.url()) && sends.push(r.url()))
      const box = () => app.evaluate(() => ({ text: document.querySelector('.composer textarea')?.value, files: [...document.querySelectorAll('.ch-wait-item')].map((x) => x.title) }))
      for (const text of ['first', 'second']) {
        await share({ text, subject: '', files: [picture] })
        await app.click('.share-list >> text=Grace Hopper')
        await app.waitForSelector('.ch-wait-item')
      }
      const both = { text: 'first\nsecond', files: ['Holiday.png', 'Holiday.png'] }
      const now = await box()
      check(JSON.stringify(now) === JSON.stringify(both), 'shared to a conversation, it waits in the box with what was there', now)
      await app.waitForFunction(() => window.__app.shared === null)
      await app.reload()
      await app.waitForSelector('.ch-wait-item')
      const later = await box()
      check(JSON.stringify(later) === JSON.stringify(both), 'and is still there after a reload', later)
      check(sends.length === 0, 'nothing was uploaded or sent', sends)
      await app.press('.composer textarea', 'Enter')
      await app.waitForSelector('.timeline .bubble-row:not(.pending) .ch-tile', { timeout: 15000 })
      check((await app.$$('.timeline .bubble-row')).length === 1 && sends.filter((u) => /\/send\//.test(u)).length === 1, 'Enter sends it all as one message')
    } else console.log('  --  chat does not run here; sharing to a conversation not checked')

    const whole = await app.evaluate(async () => {
      const bytes = new Uint8Array(2_000_001).map((_, i) => i * 7)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/x-test' }))
      a.download = 'big.bin'
      document.body.append(a)
      a.click()
      a.remove()
      const parts = window.__app.parts
      for (let n = 0; n < 100 && !parts.at(-1)?.last; n++) await new Promise((r) => setTimeout(r, 50))
      const got = atob(parts.map((p) => p.part).join(''))
      return parts.length > 1 && parts[0].name === 'big.bin' && got.length === bytes.length && bytes.every((v, i) => got.charCodeAt(i) === v)
    })
    check(whole, 'a file the page made reaches the app whole, in parts')

    await app.goto(BASE + '/account')
    await app.waitForSelector('input[name=notify-chat]:not([disabled])')
    await app.click('input[name=notify-chat]')
    await app.waitForFunction(() => window.__app.push.chat)
    check(await app.evaluate(() => fetch('/api/push').then((r) => r.json()).then((x) => x.devices.length === 0)), 'the switch goes to the app; no browser subscription is made')
    await app.waitForSelector('text=Allow in the background')
    check(true, 'Android holding the app back is said, with the way out')
    await app.evaluate(() => { window.__app.allowed = false })
    await app.click('input[name=notify-mail]')
    await app.waitForSelector("text=Android's settings")
    check(true, 'refused in Android, the card says where to allow it')

    await app.goto(BASE + '/')
    await app.click('.rail-more')
    await app.click('text=Sign out')
    await app.waitForSelector('.auth-card')
    check(true, 'signed out')
  } catch (e) {
    failed++
    console.log('FAIL  ' + (e.stack || e))
  } finally {
    await b.close()
  }
  for (const e of errors) { failed++; console.log('FAIL  page error: ' + e) }
  console.log(failed ? `\n${failed} failed` : '\nall passed')
  process.exit(failed ? 1 : 0)
})()
