// End-to-end check of app updates (web/src/sw.js, web/src/lib/update.js):
// a page running build A learns that build B was deployed, offers it, keeps
// working meanwhile (even for a file of A the deploy deleted), saves what
// was being typed when Update is clicked, and lands on B. Then a build the
// operator marked as required (OS_UPDATE_REQUIRED=1) is applied by itself
// while the tab is hidden, or offered with the stronger prompt if not.
//
// It "deploys" by rewriting the build the server serves: OS_WEB_DIR (default
// web/dist, what dev/run.sh serves) gets a new version in index.html and
// sw.js, and loses one of A's files, exactly as a deploy's rsync --delete
// would. Everything is put back at the end. Run it against a local instance:
//
//   OS_BASE=http://<name>.localhost:<port> OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-update.cjs
const fs = require('fs')
const path = require('path')
const { connect, login, collect, BASE } = require('./browser.cjs')

const DIST = process.env.OS_WEB_DIR || path.join(__dirname, '../web/dist')
const USER = process.env.OS_E2E_USER
const PASS = process.env.OS_E2E_PASS
if (!USER || !PASS) throw new Error('set OS_E2E_USER and OS_E2E_PASS')
if (!/^http:\/\/[^/]*localhost[:/]|^http:\/\/127\./.test(BASE + '/')) throw new Error('run this against a local instance (OS_BASE=http://<name>.localhost:<port>): it rewrites the build the server serves')

const file = (f) => path.join(DIST, f)
const read = (f) => fs.readFileSync(file(f), 'utf8')
const saved = {}
const keep = (f) => (saved[f] ??= read(f))

// deploy turns the served build into version `to`, optionally required.
// drop: a file the new build no longer has.
function deploy(from, to, { required = false, drop = null } = {}) {
  keep('index.html')
  keep('sw.js')
  fs.writeFileSync(file('index.html'), read('index.html').replace(`content="${from}"`, `content="${to}"`))
  let sw = read('sw.js').replace(`const VERSION = '${from}'`, `const VERSION = '${to}'`)
  if (drop) sw = sw.replace(JSON.stringify(drop) + ',', '')
  sw = sw.replace(/const REQUIRED = '(true|false)' === 'true'/, `const REQUIRED = '${required}' === 'true'`)
  fs.writeFileSync(file('sw.js'), sw)
}

const moved = []
function restore() {
  for (const [f, text] of Object.entries(saved)) fs.writeFileSync(file(f), text)
  for (const [from, to] of moved) fs.renameSync(to, from)
}

const version = (page) => page.evaluate(() => document.querySelector('meta[name=os-version]')?.content)
// The build of the newest service worker on the device: the waiting one if
// the browser has not yet let it take charge, else the one in charge.
const workerVersion = (page) => page.evaluate(async () => {
  const sw = navigator.serviceWorker
  const reg = await sw.getRegistration()
  const w = reg?.waiting || reg?.active
  if (!w) return null
  return new Promise((res) => {
    const on = (e) => e.source === w && e.data?.type === 'os-version' && (sw.removeEventListener('message', on), res(e.data.version))
    sw.addEventListener('message', on)
    w.postMessage('os-version')
  })
})

;(async () => {
  const b = await connect()
  const problems = []
  const ok = (msg) => console.log('  ok  ' + msg)
  try {
    const A = keep('index.html').match(/name="os-version" content="([0-9a-f]+)"/)?.[1]
    if (!A) throw new Error('the served build has no os-version (built before this check existed?)')
    const B = A.slice(0, 10) + 'bb'
    const C = A.slice(0, 10) + 'cc'

    const P = await b.open()
    collect(P, 'page', problems)
    await login(P, USER, PASS)
    await P.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30000 })
    if ((await version(P)) !== A || (await workerVersion(P)) !== A) throw new Error('not running build A')
    ok(`build ${A} on the device and in charge`)

    // A document to type into while the update arrives.
    await P.click('a[href="/"]')
    await P.click('text=New document')
    await P.waitForSelector('.paper')
    const docPath = new URL(P.url()).pathname
    await P.click('.paper')
    await P.keyboard.type('Before the update.')
    await P.waitForTimeout(800)

    // Deploy B: a new version, and one of A's files gone from the server.
    const assets = JSON.parse(read('sw.js').match(/const ASSETS = (\[.*?\])\n/)[1])
    const gone = assets.find((a) => /\/assets\/admin-.*\.js$/.test(a)) || assets.find((a) => a.endsWith('.js'))
    moved.push([file(gone), file(gone) + '.away'])
    fs.renameSync(file(gone), file(gone) + '.away')
    deploy(A, B, { drop: gone })

    // Reopened (a reload, or an installed app started again): the first load
    // is still A, straight from the device, and B is fetched behind it.
    await P.goto(BASE + docPath)
    await P.waitForSelector('.paper')
    if ((await version(P)) !== A) throw new Error('the reload did not start from the device copy of A')
    const steps = () => P.evaluate(() => ({ length: history.length, n: history.state?.n }))
    const beforeOffer = await steps()
    await P.waitForSelector('.toast-update', { timeout: 90000 })
    if (await P.$('.toast-required')) throw new Error('an ordinary update showed the required prompt')
    if ((await workerVersion(P)) !== B) throw new Error('B is not on the device although the prompt shows')
    ok('B deployed: the page running A offers it ("' + (await P.textContent('.toast-update')).trim() + '")')

    // A still works, including a file of A the deploy deleted.
    const status = await P.evaluate((u) => fetch(u).then((r) => r.status), gone)
    if (status !== 200) throw new Error(`A's deleted file ${gone} answered ${status}`)
    ok("A keeps working after B took over: its deleted files come from the device")

    // The offer is not a step of Back (AGENTS.md, "Back and Escape"): it
    // added no history entry, Escape leaves it alone, and one Back from the
    // next screen returns straight to the document.
    const atDoc = await steps()
    if (atDoc.length !== beforeOffer.length || atDoc.n !== beforeOffer.n) throw new Error('the offer left a history step: ' + JSON.stringify({ beforeOffer, atDoc }))
    await P.click('.rail a[href="/mail"]')
    await P.waitForSelector('.mrow')
    await P.keyboard.press('Escape')
    await P.waitForTimeout(200)
    if (new URL(P.url()).pathname !== '/mail' || !(await P.$('.toast-update'))) throw new Error('Escape with the offer showing left Mail or dismissed the offer')
    await P.goBack()
    await P.waitForSelector('.paper')
    const back = await steps()
    if (new URL(P.url()).pathname !== docPath || back.n !== atDoc.n || !(await P.$('.toast-update'))) throw new Error('Back with the offer showing did not return to the document in one step: ' + JSON.stringify({ atDoc, back }))
    ok('the offer is no Back step: Escape leaves it, one Back returns from Mail to the document')

    // Typing right up to the click: nothing may be lost.
    const tag = 'typed just before updating ' + Date.now().toString(36)
    await P.click('.paper')
    await P.keyboard.press('End')
    await P.keyboard.type(' ' + tag)
    await Promise.all([
      P.waitForEvent('framenavigated', { timeout: 20000 }),
      P.click('.toast-update button'),
    ])
    await P.waitForSelector('.paper')
    if ((await version(P)) !== B) throw new Error('Update did not land on B')
    if ((await workerVersion(P)) !== B) throw new Error('B is not the newest worker after the update')
    if (await P.$('.toast-update')) throw new Error('B still offers an update')
    await P.waitForFunction((t) => document.querySelector('.paper')?.textContent.includes(t), tag, { timeout: 10000 })
    ok('Update reloads into B, with the text typed just before the click')

    // The server has it too: a device with no copy of its own sees it.
    const Q = await b.open()
    collect(Q, 'other device', problems)
    await login(Q, USER, PASS)
    await Q.goto(BASE + docPath)
    await Q.waitForFunction((t) => document.querySelector('.paper')?.textContent.includes(t), tag, { timeout: 15000 })
    if ((await version(Q)) !== B) throw new Error('a fresh visit did not get B')
    ok('the edit reached the server before the reload; a fresh visit starts on B')

    // A fresh start after B is on the device is B at once, with no second reload.
    await P.goto(BASE + '/')
    await P.waitForSelector('.rail')
    if ((await version(P)) !== B) throw new Error('a reload after the update was not B')

    // Deploy C, marked as required.
    deploy(B, C, { required: true })
    const hidden = await P.evaluate(() => document.visibilityState === 'hidden')
    await P.goto(BASE + '/files')
    await P.waitForSelector('.rail')
    if (hidden) {
      // Nobody is looking at a background tab: it switches by itself.
      await P.waitForFunction((c) => document.querySelector('meta[name=os-version]')?.content === c, C, { timeout: 90000 })
      await P.waitForSelector('.rail')
      if (!(await P.url()).endsWith('/files')) throw new Error('the automatic update lost the screen: ' + P.url())
      ok('a required update (C) is applied by itself while the tab is hidden, on the same screen')
    } else {
      await P.waitForSelector('.toast-update.toast-required', { timeout: 90000 }).catch(async (e) => {
        const reg = await P.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => ({ active: !!r?.active, waiting: !!r?.waiting, installing: !!r?.installing })))
        throw new Error(`${e.message.split('\n')[0]}; page ${await version(P)}, worker ${await workerVersion(P)}, registration ${JSON.stringify(reg)}`)
      })
      await Promise.all([P.waitForEvent('framenavigated'), P.click('.toast-update button')])
      await P.waitForSelector('.rail')
      if ((await version(P)) !== C) throw new Error('Update did not land on C')
      ok('a required update (C) shows the stronger prompt and lands on C')
    }

    // B is A's code with one file deleted, so a page of B that loads that
    // file from the server (the fresh visit) gets the one expected 404, and
    // the browser's console line about it, which names no address; anything
    // else is a problem.
    const expected = (p) => p.includes(gone) || (/console: Failed to load resource: .* 404/.test(p) && problems.some((q) => q.startsWith(p.split(' console')[0] + ' 404') && q.includes(gone)))
    const real = problems.filter((p) => !expected(p))
    if (real.length) throw new Error('problems during the run:\n' + real.join('\n'))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 12).join('\n'))
    process.exitCode = 1
  } finally {
    restore()
    await b.close()
  }
})()
