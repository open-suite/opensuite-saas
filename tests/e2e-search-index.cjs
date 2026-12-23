// End-to-end check of when a document's words reach the search index
// (lib/sync.js, server/search.go): never on the typing cadence, within two
// minutes for an editor left open, at once when its tab closes, and from the
// next editor when a tab died without sending anything.
//
//   OS_BASE=http://name.localhost:port OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-search-index.cjs
//
// Takes about three minutes: it waits out the two-minute interval once, for
// a document and a spreadsheet side by side.
const { connect, login, BASE } = require('./browser.cjs')

const ADMIN = { user: process.env.OS_E2E_USER, pass: process.env.OS_E2E_PASS }
if (!ADMIN.user || !ADMIN.pass) throw new Error('set OS_E2E_USER and OS_E2E_PASS to an administrator account')
const EVERY = 120 // seconds: TEXT_EVERY in lib/sync.js
const cell = (col, row) => ({ x: 46 + 90 * col - 45, y: 24 + 25 * row - 12 })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Every text message a page sends for the index is noted, with its time.
const noteText = () => {
  window.__text = []
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function (data) {
    if (data instanceof Uint8Array && data[0] === 10 && this.url.includes('/api/docs/')) window.__text.push({ at: Date.now(), bytes: data.length })
    return send.call(this, data)
  }
}
// The checks run in background tabs, where the periodic send reads the text
// in one go. A tab that believes it is on screen takes the other path: the
// text read in idle time, a step at a time.
const onScreen = () => Object.defineProperty(Document.prototype, 'hidden', { get: () => false })

;(async () => {
  const b = await connect()
  const problems = []
  const created = []
  const ok = (msg) => console.log('  ok  ' + msg)
  const watch = (page, name) => {
    const chat = (url) => /\/_matrix\/|\/api\/chat\//.test(url || '')
    page.on('console', (m) => m.type() === 'error' && !chat(m.location().url) && problems.push(`${name} console: ${m.text()} ${m.location().url || ''}`))
    page.on('pageerror', (e) => problems.push(`${name} error: ${e.message}`))
  }
  let P
  const found = (word) => P.evaluate(async (q) => (await (await fetch('/api/search?q=' + encodeURIComponent(q))).json()).docs.map((d) => d.id), word)
  const until = async (what, seconds, cond) => {
    const t = Date.now()
    while (Date.now() - t < seconds * 1000) {
      if (await cond()) return (Date.now() - t) / 1000
      await sleep(1000)
    }
    throw new Error(`${what}: not within ${seconds} s`)
  }
  try {
    P = await b.open()
    await P.goto(BASE + '/')
    await P.waitForSelector('.auth-card, .rail')
    const tried = await P.evaluate(async ({ user, pass }) => (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: user, password: pass }) })).status, ADMIN)
    if (tried !== 200) {
      const made = await P.evaluate(async ({ user, pass }) => (await fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ org: 'Analytical Engines', name: 'Ada Lovelace', username: user, password: pass, code: '' }) })).status, ADMIN)
      if (made !== 200) throw new Error(`cannot sign in as ${ADMIN.user} (${tried}) or create the account (${made})`)
    }
    await P.goto(BASE + '/')
    await P.waitForSelector('.rail')
    watch(P, 'search')
    const tag = Date.now().toString(36)

    // --- an editor left open: a document and a spreadsheet ---------------------
    const D = await b.open({ beside: P })
    await D.addInitScript(noteText)
    watch(D, 'document')
    await login(D, ADMIN.user, ADMIN.pass)
    await D.click('text=New document')
    await D.waitForSelector('.paper')
    const docId = D.url().split('/').pop()
    created.push(docId)
    await D.fill('.doc-title', `Index plan ${tag}`)
    await D.click('.paper')
    await D.keyboard.type(`The first word is quokka${tag} and it stays on screen.`)

    const S = await b.open({ beside: P })
    await S.addInitScript(noteText)
    await S.addInitScript(onScreen)
    watch(S, 'spreadsheet')
    await S.goto(BASE + '/files')
    await S.click('.page-head button:has-text("New")')
    await S.click('.menu >> text=New spreadsheet')
    await S.waitForSelector('.toolbar .select')
    const sheetId = S.url().split('/').pop()
    created.push(sheetId)
    await S.fill('.doc-title', `Index ledger ${tag}`)
    await S.click('.grid-scroll', { position: cell(1, 1) })
    for (const v of ['Item', `wombat${tag}`, 'Mooring mast']) { await S.keyboard.type(v); await S.keyboard.press('Enter') }
    const typed = Date.now()

    // Ten seconds on (the text used to go out four seconds after a pause)
    // nothing has been read or sent, and the words are not found yet.
    await sleep(10000)
    for (const [page, name] of [[D, 'document'], [S, 'spreadsheet']]) {
      const sent = await page.evaluate(() => window.__text.length)
      if (sent) throw new Error(`the ${name} sent its text ${sent} time(s) within 10 s of typing`)
    }
    if ((await found(`quokka${tag}`)).length || (await found(`wombat${tag}`)).length) throw new Error('found before any text was sent?')
    ok('typing sends no text for the index (none within 10 s of the last key)')

    // Both are found once the interval has passed, each having sent once.
    const slack = 45 // background tabs run timers late
    await until('the open document', EVERY + slack, async () => (await found(`quokka${tag}`)).includes(docId))
    await until('the open spreadsheet', EVERY + slack, async () => (await found(`wombat${tag}`)).includes(sheetId))
    const waited = (Date.now() - typed) / 1000
    for (const [page, name] of [[D, 'document'], [S, 'spreadsheet']]) {
      const sent = await page.evaluate(() => window.__text.length)
      if (sent !== 1) throw new Error(`the ${name} sent its text ${sent} times in ${waited.toFixed(0)} s, expected once`)
    }
    if (waited < EVERY - 15) throw new Error(`found ${waited.toFixed(0)} s after typing: sooner than the interval, so something else sent it`)
    ok(`an editor left open: document and spreadsheet both found ${waited.toFixed(0)} s after typing, one send each`)

    // --- the tab is closed mid-thought --------------------------------------------
    await D.click('.paper')
    await D.keyboard.press('End')
    await D.keyboard.type(` Then narwhal${tag} is typed and the tab is closed.`)
    await D.waitForTimeout(400)
    await D.close()
    const closedAfter = await until('the closed tab', 15, async () => (await found(`narwhal${tag}`)).includes(docId))
    ok(`a tab closed straight after typing: found ${closedAfter.toFixed(0)} s later`)

    // --- a tab that dies without sending anything ------------------------------------
    const X = await b.open({ beside: P })
    await X.goto(BASE + '/d/' + docId)
    await X.waitForFunction((t) => document.querySelector('.paper')?.textContent.includes('narwhal' + t), tag)
    await X.click('.paper')
    await X.keyboard.press('End')
    await X.keyboard.type(` Last, platypus${tag} is typed and the tab dies.`)
    await X.waitForTimeout(1500) // the edit itself reaches the server
    await X.evaluate(() => { WebSocket.prototype.send = () => {} }) // nothing more leaves this page
    await X.close()
    await sleep(3000)
    if ((await found(`platypus${tag}`)).length) throw new Error('the dead tab still got its text to the index: the case was not set up')
    // The next person who may edit opens it; their editor is asked for the text.
    const N = await b.open({ beside: P })
    await N.addInitScript(noteText)
    watch(N, 'next editor')
    await N.goto(BASE + '/d/' + docId)
    await N.waitForFunction((t) => document.querySelector('.paper')?.textContent.includes('platypus' + t), tag, { timeout: 15000 })
    const healed = await until('the next editor', 30, async () => (await found(`platypus${tag}`)).includes(docId))
    ok(`a tab that died without sending: found ${healed.toFixed(0)} s after the next editor opened the document`)

    // --- leaving the editor ------------------------------------------------------------
    await S.click('.grid-scroll', { position: cell(1, 5) })
    await S.keyboard.type(`echidna${tag}`)
    await S.keyboard.press('Enter')
    await S.click('.rail a[href="/files"]')
    const left = await until('the spreadsheet left behind', 15, async () => (await found(`echidna${tag}`)).includes(sheetId))
    ok(`leaving a spreadsheet: found ${left.toFixed(0)} s later`)

    if (problems.length) throw new Error('problems during the run:\n' + problems.join('\n'))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 14).join('\n'))
    process.exitCode = 1
  } finally {
    try {
      for (const id of created) await P.evaluate((id) => fetch('/api/docs/' + id, { method: 'DELETE' }), id)
      ok(`cleaned up ${created.length} test item(s)`)
    } catch {}
    await b.close()
  }
})()
