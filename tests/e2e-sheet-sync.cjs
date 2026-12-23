// Spreadsheet sync, end to end: two devices of one person on one sheet.
//
//   - the log is folded while typing, not only on reconnecting
//   - a colleague's edit that follows everything on screen keeps Undo
//   - a collision is one rebuild of a short log
//   - reconnecting with an unsent edit and 300 missed ones is one rebuild
//   - an edit the server stored but never confirmed is not applied twice,
//     although the log was folded past it meanwhile
//   - an edit made offline on a state a restored version replaced is refused,
//     stays out of the shared sheet and is saved as a spreadsheet of its own
//
//   OS_BASE=... OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-sheet-sync.cjs
//
// It prints how long the rebuilds took. Needs a browser with remote
// debugging (see browser.cjs).
const { connect, login, collect, BASE } = require('./browser.cjs')

const ME = { user: process.env.OS_E2E_USER, pass: process.env.OS_E2E_PASS }
if (!ME.user || !ME.pass) throw new Error('set OS_E2E_USER and OS_E2E_PASS')

const until = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, arg, { timeout })
const ready = (page) => until(page, () => window.__sheet?.model && window.__sheet.sock?.online && window.__sheet.canEdit)
const saved = (page) => until(page, () => window.__sheet.saved && window.__sheet.sock.online, null, 120000)
const at = (page, r, c) => page.evaluate(([r, c]) => window.__sheet.model.getFormattedCellValue(0, r, c), [r, c])
// type makes n edits, one action each, in column c from row r down.
const type = (page, n, r, c, text) =>
  page.evaluate(([n, r, c, text]) => {
    const s = window.__sheet
    for (let i = 0; i < n; i++) s.act((m) => m.setUserInput(0, r + i, c, text + i))
  }, [n, r, c, text])
// watch counts the rebuilds from here on and what they took.
const watch = (page) =>
  page.evaluate(() => {
    const s = window.__sheet
    const w = (window.__rebuilds = { n: 0, ms: 0, most: 0 })
    const rebuild = Object.getPrototypeOf(s).rebuild
    s.rebuild = function () {
      const t = performance.now()
      rebuild.call(this)
      const ms = performance.now() - t
      w.n++
      w.ms += ms
      w.most = Math.max(w.most, ms)
    }
  })
const rebuilds = (page) => page.evaluate(() => window.__rebuilds)
// offline cuts the sheet's connection and keeps it from coming back.
const offline = async (page) => {
  await page.evaluate(() => {
    const k = window.__sheet.sock
    k.connect = () => {}
    k.ws.close()
  })
  await until(page, () => !window.__sheet.sock.online)
}
const online = (page) =>
  page.evaluate(() => {
    const k = window.__sheet.sock
    delete k.connect
    delete k.receive
    k.connect()
  })
// The two workbooks hold the same cells.
const look = (page) =>
  page.evaluate(() => {
    const m = window.__sheet.model
    const out = []
    for (let r = 1; r <= 420; r++) for (let c = 1; c <= 8; c++) out.push(m.getCellContent(0, r, c))
    return out.join('\u0001')
  })
async function same(A, B, what) {
  await saved(A)
  await saved(B)
  const deadline = Date.now() + 15000
  while ((await look(A)) !== (await look(B))) {
    if (Date.now() > deadline) throw new Error(`the two devices differ after ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

;(async () => {
  const b = await connect()
  const problems = []
  const made = []
  const ok = (msg) => console.log('  ok  ' + msg)
  let A
  try {
    A = await b.open()
    const B = await b.open()
    collect(A, 'first device', problems)
    collect(B, 'second device', problems)
    await login(A, ME.user, ME.pass)
    await login(B, ME.user, ME.pass)
    // 400 rows with a formula each and a total, so recalculating costs something.
    const rows = ['n,double,total']
    for (let i = 1; i <= 400; i++) rows.push(`${i},=A${i + 1}*2,${i === 1 ? '=SUM(B2:B401)' : ''}`)
    const doc = await A.evaluate(async (content) => (await fetch('/api/v1/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'sheet', title: 'E2E sheet sync', content }) })).json(), rows.join('\n'))
    made.push(doc.id)
    await A.goto(BASE + '/s/' + doc.id)
    await B.goto(BASE + '/s/' + doc.id)
    await ready(A)
    await ready(B)

    // 1. Typing folds the log.
    await A.evaluate(() => {
      const k = window.__sheet.sock
      window.__snapshots = 0
      const send = k.sendSnapshot
      k.sendSnapshot = function (...a) {
        window.__snapshots++
        return send.apply(this, a)
      }
    })
    await watch(A)
    await watch(B)
    for (let i = 0; i < 15; i++) {
      await type(A, 100, 2 + i * 100, 5, 'a' + i + '.')
      await saved(A)
    }
    await until(A, () => window.__sheet.log.length < 150)
    const folded = await A.evaluate(() => ({ log: window.__sheet.log.length, sent: window.__snapshots }))
    if (folded.sent < 5) throw new Error(`1,500 edits and ${folded.sent} snapshots were sent`)
    await until(B, () => window.__sheet.model.getCellContent(0, 1501, 5) === 'a14.99')
    const logB = await B.evaluate(() => window.__sheet.log.length)
    if (logB >= 150) throw new Error(`the device that only received still holds a log of ${logB}`)
    ok(`after 1,500 edits the log holds ${folded.log} on the author's device (${folded.sent} snapshots sent) and ${logB} on the other`)

    // 2. An edit that follows what is on screen keeps Undo.
    await type(A, 1, 2, 6, 'mine')
    await saved(A)
    await type(B, 1, 3, 6, 'theirs')
    await until(A, () => window.__sheet.model.getCellContent(0, 3, 6) === 'theirs0')
    if ((await rebuilds(A)).n) throw new Error('a colleague\'s edit after ours was confirmed rebuilt the workbook')
    await A.evaluate(() => window.__sheet.undo())
    if ((await at(A, 2, 6)) !== '' || (await at(A, 3, 6)) !== 'theirs0') throw new Error('Undo after a colleague\'s edit did not take back ours alone')
    await same(A, B, 'an undo')
    ok('a colleague\'s edit after ours keeps Undo, and no rebuild')

    // 3. A collision: our edit is on its way when theirs is stored first.
    await A.evaluate(() => {
      const ws = window.__sheet.sock.ws
      window.__held = []
      ws.send = (f) => window.__held.push(f)
    })
    await type(A, 1, 4, 6, 'late')
    await type(B, 1, 5, 6, 'first')
    await until(A, () => window.__sheet.model.getCellContent(0, 5, 6) === 'first0')
    const hit = await rebuilds(A)
    if (hit.n !== 1) throw new Error(`a collision rebuilt the workbook ${hit.n} times`)
    await A.evaluate(() => {
      const ws = window.__sheet.sock.ws
      delete ws.send
      for (const f of window.__held) ws.send(f)
    })
    await same(A, B, 'a collision')
    ok(`a collision after 1,500 edits: one rebuild, ${hit.ms.toFixed(1)} ms`)

    // 4. Back online with an unsent edit and 300 missed ones.
    await offline(A)
    await type(A, 1, 6, 6, 'unsent')
    for (let i = 0; i < 3; i++) {
      await type(B, 100, 2 + i * 100, 7, 'b' + i + '.')
      await saved(B)
    }
    await watch(A)
    const t0 = Date.now()
    await online(A)
    await saved(A)
    await until(A, () => window.__sheet.model.getCellContent(0, 301, 7) === 'b2.99')
    const back = await rebuilds(A)
    if (back.n !== 1) throw new Error(`reconnecting with an unsent edit rebuilt the workbook ${back.n} times`)
    await same(A, B, 'a reconnect')
    ok(`reconnect with an unsent edit and 300 missed: one rebuild, ${back.ms.toFixed(1)} ms (${Date.now() - t0} ms until saved)`)

    // 5. Stored, never confirmed, folded past: not applied twice.
    await A.evaluate(() => (window.__sheet.sock.receive = () => {}))
    await A.evaluate(() => window.__sheet.act((m) => m.insertRows(0, 2, 1)))
    await until(B, () => window.__sheet.model.getCellContent(0, 2, 1) === '' && window.__sheet.model.getCellContent(0, 3, 1) === '1')
    await offline(A)
    await type(B, 160, 2, 8, 'c') // enough for the second device to fold the insert into a snapshot
    await saved(B)
    await until(B, () => window.__sheet.log.length < 150)
    await new Promise((r) => setTimeout(r, 300))
    await online(A)
    await saved(A)
    await same(A, B, 'an edit confirmed late')
    if ((await at(A, 3, 1)) !== '1' || (await at(A, 4, 1)) !== '2') throw new Error('the inserted row is there twice')
    ok('an edit stored but never confirmed, then folded into a snapshot, is there once')

    // 6. Made offline on a state a restored version replaced: refused.
    const version = await A.evaluate(async (id) => (await fetch(`/api/docs/${id}/versions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Before' }) })).json(), doc.id)
    await offline(A)
    await type(A, 2, 10, 6, 'only-mine')
    const before = await A.evaluate(() => window.__sheet.undos.length)
    const restored = await B.evaluate(async ([id, v]) => (await fetch(`/api/docs/${id}/versions/${v}/restore`, { method: 'POST' })).status, [doc.id, version.id])
    if (restored !== 200) throw new Error('restore: ' + restored)
    await online(A)
    await A.waitForSelector('.toast-act', { timeout: 15000 })
    const said = await A.textContent('.toast-act')
    if (!/2 changes you made offline could not be added/.test(said)) throw new Error('the message reads: ' + said)
    await saved(A)
    if ((await at(A, 10, 6)) !== '' || (await at(B, 10, 6)) !== '') throw new Error('a refused edit is in the shared sheet')
    await same(A, B, 'a refusal')
    await A.click('.toast-act button')
    await until(A, (id) => window.__sheet?.model && window.__sheet.id !== id, doc.id)
    const copy = await A.evaluate(() => window.__sheet.id)
    made.push(copy)
    if ((await at(A, 10, 6)) !== 'only-mine0' || (await at(A, 11, 6)) !== 'only-mine1') throw new Error('the copy does not hold the refused edits')
    const title = await A.inputValue('.doc-title')
    if (title !== 'E2E sheet sync (my unsaved changes)') throw new Error('the copy is called ' + title)
    ok(`a refused edit stays out of the shared sheet and is saved as "${title}" (${before} undo steps were held)`)

    if (problems.length) throw new Error('problems:\n  ' + problems.join('\n  '))
    console.log('SHEET SYNC OK')
  } finally {
    if (A) {
      await A.goto(BASE + '/').catch(() => {})
      for (const id of made) await A.evaluate(async (id) => fetch('/api/docs/' + id, { method: 'DELETE' }), id).catch(() => {})
    }
    await b.close()
  }
})().catch((e) => {
  console.error('FAILED:', e.message)
  process.exit(1)
})
