// A draft popped out into a window of its own opens with its text, also when
// the conversation kept on the device is from before the draft was written;
// one that is gone says so, and is never shown as an empty message. Puts a
// message and a draft in the mailbox and removes them.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-popped-draft.cjs
const { connect, login, BASE } = require('./browser.cjs')

;(async () => {
  const b = await connect()
  let page, ids = []
  const jmap = (calls) => page.evaluate((calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses), calls)
  try {
    page = await b.open()
    page.setDefaultTimeout(10000)
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    const me = await page.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.mail?.address || x.user.email))
    const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
    const box = (role) => boxes.list.find((m) => m.role === role).id
    const run = Date.now().toString(36)
    const put = async (email) => {
      const [[, set]] = await jmap([['Email/set', { create: { m: { from: [{ email: me }], receivedAt: new Date().toISOString(), htmlBody: [{ partId: 'h', type: 'text/html' }], ...email } } }, '0']])
      if (!set.created?.m) throw new Error('a message could not be made: ' + JSON.stringify(set.notCreated))
      ids.push(set.created.m.id)
      return set.created.m
    }
    const first = await put({ mailboxIds: { [box('inbox')]: true }, to: [{ email: me }], subject: 'Popped ' + run, messageId: [run + '@example.com'], bodyValues: { h: { value: '<p>The question.</p>' } } })
    await page.goto(BASE + '/mail')
    await page.click(`.mrow:has-text("Popped ${run}")`)
    await page.waitForFunction(() => document.querySelector('.msg iframe')?.contentDocument?.body?.textContent.includes('The question.'))
    await page.waitForTimeout(2500) // the device keeps its copy
    // The app is not running while the draft is written, so its copy is old.
    await page.goto(BASE + '/api/health')
    const kv = (value) => page.evaluate((value) => new Promise((done, fail) => {
      indexedDB.databases().then((dbs) => {
        const out = {}
        let left = dbs.length
        for (const { name } of dbs) {
          const open = indexedDB.open(name)
          open.onerror = () => fail(open.error)
          open.onsuccess = () => {
            const db = open.result
            const end = () => { db.close(); --left || done(value ? null : out) }
            if (!db.objectStoreNames.contains('kv')) return end()
            const tx = db.transaction('kv', value ? 'readwrite' : 'readonly')
            const store = tx.objectStore('kv')
            tx.oncomplete = end
            if (value) for (const [k, v] of Object.entries(value[name] || {})) store.put(v, k)
            else store.openCursor().onsuccess = (e) => {
              const c = e.target.result
              if (!c) return
              if (c.value?.emails) (out[name] ??= {})[c.key] = c.value
              c.continue()
            }
          }
        }
      })
    }), value)
    const old = await kv()
    if (!Object.keys(old).length) throw new Error('the device keeps no copy of the mail')
    const stale = async () => {
      await page.goto(BASE + '/api/health')
      await kv(old)
    }
    const draft = await put({ mailboxIds: { [box('drafts')]: true }, keywords: { $draft: true, $seen: true }, to: [{ email: 'someone@example.com' }], subject: 'Re: Popped ' + run, inReplyTo: [run + '@example.com'], references: [run + '@example.com'], bodyValues: { h: { value: '<p>The answer so far.</p>' } } })
    if (draft.threadId !== first.threadId) throw new Error('the draft is not in the conversation')
    const url = `${BASE}/mail/compose?draft=${draft.id}&thread=${draft.threadId}`
    for (let i = 0; i < 4; i++) {
      await stale()
      await page.goto(url)
      await page.waitForSelector('.compose-popped .compose-body')
      const got = await page.evaluate(() => ({ subject: document.querySelector('#c-subj').value, to: document.querySelector('#c-to').value, text: document.querySelector('.compose-body').innerText }))
      if (!got.text.includes('The answer so far.') || !got.to.includes('someone@example.com') || !got.subject.includes(run)) throw new Error(`opening ${i + 1} shows ${JSON.stringify(got)}`)
    }
    console.log("  ok  a draft newer than the device's copy opens with its text, four times of four")
    // The worst order: the server answers first, the device's old copy is
    // read next, and the compose window's code comes after that.
    const slow = await b.open({ beside: page })
    const cdp = await slow.context().newCDPSession(slow)
    await cdp.send('Network.enable')
    await cdp.send('Network.setBypassServiceWorker', { bypass: true })
    let held = 0
    await slow.route('**/assets/mail-compose-*.js', async (route) => {
      held++
      await new Promise((r) => setTimeout(r, 2500))
      await route.continue()
    })
    // The refresh of the inbox would fetch the conversation once more.
    await slow.route('**/api/mail/jmap*', async (route) => {
      if (!route.request().postData()?.includes('"Thread/get",{"ids"')) await new Promise((r) => setTimeout(r, 4000))
      await route.continue().catch(() => {})
    })
    await slow.addInitScript(() => {
      const late = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')
      const wait = (set) => function (fn) { set.call(this, fn && function (e) { setTimeout(() => fn.call(this, e), 1200) }) }
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', { ...late, set: wait(late.set) })
    })
    await stale()
    await slow.goto(url)
    await slow.waitForSelector('.compose-popped .compose-body')
    const text = await slow.textContent('.compose-body')
    if (!held) throw new Error("the window's code was not held back, so this proves nothing")
    if (!text.includes('The answer so far.')) throw new Error('with the device slower than the server it opens empty')
    console.log("  ok  also when the device's old copy is read after the server has answered")
    await page.goto(`${BASE}/mail/compose?draft=nosuchdraft&thread=${draft.threadId}`)
    await page.waitForSelector('text=This draft is no longer here.')
    if (await page.$('.compose')) throw new Error('a draft that is gone is shown as an empty message')
    console.log('  ok  a draft that is gone says so')
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 8).join('\n'))
    process.exitCode = 1
  } finally {
    if (ids.length) await jmap([['Email/set', { destroy: ids }, '0']]).catch(() => {})
    await b.close()
  }
})()
