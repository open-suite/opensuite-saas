// Search covers every mailbox a person can open, their own and their groups',
// wherever it starts. In Mail the results are together, newest first, each
// group's marked with its name; a tab narrows them to one mailbox and All
// brings the rest back. A group's result opens in the group's mailbox with
// the results still beside it, and emptying the search returns to the folder
// it started from. Paging keeps the order when one mailbox has more than a
// page. Suite search finds and opens the same mail, and Home has a search
// field at both sizes. Times a search key in Mail and opening a result.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-search-groups.cjs
//
// The account must be an administrator. Makes two groups and a few messages,
// and removes them all. OS_E2E_SHOTS=<dir> saves screenshots.
const path = require('path')
const { connect, login, BASE } = require('./browser.cjs')

const MANY = 60 // messages in the second group: more than one page (50)

;(async () => {
  const b = await connect()
  const ok = (msg) => console.log('  ok  ' + msg)
  const check = (cond, msg) => { if (!cond) throw new Error(msg) }
  const run = Date.now().toString(36)
  const word = 'zanzi' + run
  const groups = []
  let page, own = []
  const json = (method, url, body) => page.evaluate(([method, url, body]) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then(async (r) => {
    if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`)
    return r.status === 204 ? null : r.json()
  }), [method, url, body])
  const jmap = async (calls, group) => (await json('POST', '/api/mail/jmap' + (group ? '?group=' + group.id : ''), { methodCalls: calls })).methodResponses
  const shot = (name) => process.env.OS_E2E_SHOTS && page.screenshot({ path: path.join(process.env.OS_E2E_SHOTS, name + '.png') })
  // Messages in a mailbox's inbox; ago: minutes before now, one each.
  const put = async (group, name, agos) => {
    const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']], group)
    const inbox = boxes.list.find((m) => m.role === 'inbox').id
    const create = Object.fromEntries(agos.map((ago, i) => ['m' + i, {
      mailboxIds: { [inbox]: true }, keywords: { $seen: true }, from: [{ name: name + ' sender', email: 'sender@example.com' }], to: [{ email: 'someone@example.com' }],
      subject: `${name} ${i + 1} ${word}`, receivedAt: new Date(Date.now() - ago * 60000).toISOString().replace(/\.\d+/, ''),
      bodyValues: { t: { value: `Text of ${name} ${i + 1}.` } }, textBody: [{ partId: 't', type: 'text/plain' }],
    }]))
    const [[, set]] = await jmap([['Email/set', { create }, '0']], group)
    const ids = Object.values(set.created || {}).map((e) => e.id)
    check(ids.length === agos.length, 'the messages could not be made: ' + JSON.stringify(set.notCreated))
    return ids
  }
  try {
    page = await b.open()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    const me = await json('GET', '/api/boot')
    for (const name of ['Shared', 'Bookings']) {
      const g = await json('POST', '/api/v1/groups', { name: `${name} ${run}`, username: name.toLowerCase() + '-' + run, description: '' })
      groups.push(g)
      await json('PUT', `/api/v1/groups/${g.id}/members/${me.user.id}`, { role: 'user' })
    }
    const [shared, bookings] = groups
    own = await put(null, 'Mine', [10, 30, 5000])
    await put(shared, 'Shared', [20, 40])
    await put(bookings, 'Bookings', Array.from({ length: MANY }, (_, i) => 100 + i))

    await page.goto(BASE + '/mail')
    await page.waitForSelector(`.mrow:has-text("Mine 1 ${word}")`)
    await page.waitForSelector(`.mail-side button[title^="${shared.name} "]`)
    const rows = () => page.$$eval('.mail-list .mrow', (l) => l.map((r) => ({ subject: r.querySelector('.subj').textContent.replace(/ zanzi.*/, ''), group: r.querySelector('.mrow-in')?.textContent || '' })))
    const subjects = async () => (await rows()).map((r) => r.subject)
    const scope = (name) => page.click(`.mail-scope button:has-text("${name}")`)
    const all = MANY + 5
    await page.fill('.mail-search input', word)
    await page.waitForFunction(() => document.querySelectorAll('.mail-scope button').length === 4)
    await page.waitForFunction(() => document.querySelectorAll('.mail-list .mrow').length >= 50)
    let r = await rows()
    check(r.slice(0, 5).map((x) => x.subject).join() === 'Mine 1,Shared 1,Mine 2,Shared 2,Bookings 1', 'the results are not together, newest first: ' + JSON.stringify(r.slice(0, 6)))
    check(r[1].group && r[4].group && !r[0].group, 'a result does not say which group it is in: ' + JSON.stringify(r.slice(0, 5)))
    // Mine 3 is older than every booking: it must not stand above those not fetched yet.
    check(!r.some((x) => x.subject === 'Mine 3'), 'an old result is listed before newer ones are in')
    await shot('mail-search-all')
    await page.click('.more-row button')
    await page.waitForFunction((n) => document.querySelectorAll('.mail-list .mrow').length === n, all)
    r = await subjects()
    check(r[all - 1] === 'Mine 3' && r[all - 2] === `Bookings ${MANY}`, 'the second page is out of order')
    ok('Mail: a search shows every mailbox together, newest first, also over two pages')

    await scope('Shared')
    await page.waitForFunction(() => document.querySelectorAll('.mail-list .mrow').length === 2)
    check((await subjects()).join() === 'Shared 1,Shared 2', 'the tab shows something else')
    await shot('mail-search-one')
    await scope('My mail')
    await page.waitForFunction(() => document.querySelectorAll('.mail-list .mrow').length === 3)
    await scope('All')
    await page.waitForFunction((n) => document.querySelectorAll('.mail-list .mrow').length === n, all)
    ok('Mail: a tab narrows it to one mailbox, another to the next, and All brings everything back')

    const opened = (what) => page.waitForFunction((s) => document.querySelector('.read-scroll h1')?.textContent.startsWith(s) && document.querySelector('.msg iframe')?.contentDocument?.body?.textContent.includes('Text of ' + s), what)
    await page.click('.mrow:has-text("Shared 1 ")')
    await opened('Shared 1')
    check(await page.$(`text=Reply as ${shared.name}`), "a group's message is not answered as the group")
    check((await rows()).length === all, 'opening a result changed the results')
    await page.keyboard.press('j')
    await opened('Mine 2')
    check(!(await page.$('text=Reply as')), "one's own message is answered as a group")
    await page.click('.mrow:has-text("Shared 2 ")')
    await opened('Shared 2')
    await page.click('.read-bar [aria-label="Archive (e)"]')
    await page.waitForFunction((n) => document.querySelectorAll('.mail-list .mrow').length === n, all - 1)
    const [[, boxes], [, found]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0'], ['Email/query', { filter: { subject: 'Shared' } }, '1']], shared)
    const archive = boxes.list.find((m) => m.role === 'archive')
    let filed = false
    for (let i = 0; i < 20 && !filed; i++) {
      const [[, boxes], [, got]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0'], ['Email/get', { ids: found.ids, properties: ['subject', 'mailboxIds'] }, '1']], shared)
      const to = boxes.list.find((m) => m.role === 'archive') || archive
      filed = to && got.list.some((e) => e.subject.startsWith('Shared 2') && e.mailboxIds[to.id])
      if (!filed) await page.waitForTimeout(250)
    }
    check(filed, "archiving a group's result did not file it in the group's Archive")
    ok('Mail: a result opens, is answered and is archived in the mailbox it is in; the results stay')

    await page.fill('.mail-search input', '')
    await page.waitForSelector('.mail-scope', { state: 'detached' })
    check((await subjects()).includes('Mine 1') && !(await subjects()).some((s) => s.startsWith('Shared')), 'an emptied search does not return to the inbox')
    ok('Mail: emptying the search returns to the folder it started from')

    // Speed: a key in the search box, and opening a group's result.
    const times = await page.evaluate(async (word) => {
      const input = document.querySelector('.mail-search input')
      const painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
      const keys = []
      for (let n = 1; n <= word.length; n++) {
        const t = performance.now()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, word.slice(0, n))
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await painted()
        keys.push(performance.now() - t)
        await new Promise((r) => setTimeout(r, 60))
      }
      await new Promise((r) => setTimeout(r, 2500))
      const row = [...document.querySelectorAll('.mrow')].find((r) => r.textContent.includes('Shared 1 '))
      const t = performance.now()
      row.click()
      while (!document.querySelector('.msg iframe')?.contentDocument?.body?.textContent.includes('Text of Shared 1.')) {
        if (performance.now() - t > 5000) throw new Error('the result did not open: ' + document.querySelector('.mail-read').innerText.slice(0, 200))
        await painted()
      }
      await painted()
      return { key: keys.sort((a, b) => a - b)[Math.floor(keys.length / 2)], worst: Math.max(...keys), open: performance.now() - t }
    }, word)
    check(times.key < 100 && times.open < 100, `too slow: ${JSON.stringify(times)}`)
    ok(`Mail: a search key shows in ${times.key.toFixed(0)} ms (at most ${times.worst.toFixed(0)}), a group's result opens in ${times.open.toFixed(0)} ms`)

    // The suite's search, from Home.
    await page.goto(BASE + '/')
    await page.click('.home-search')
    await page.waitForSelector('.search-panel .search-input:focus')
    await page.keyboard.type(word)
    await page.waitForSelector('.search-panel .sr-row:has-text("Shared 1 ")')
    await shot('suite-search')
    await page.click('.search-panel .sr-row:has-text("Shared 1 ") .sr-main')
    await opened('Shared 1')
    check(await page.$(`text=Reply as ${shared.name}`), "the result did not open in the group's mailbox")
    await page.goBack()
    await page.waitForSelector('.home-search')
    ok("Home: its search field finds a group's mail and opens it there; Back returns to Home")

    await page.setViewportSize({ width: 390, height: 844 })
    await shot('home-phone')
    const box = await page.$eval('.home-search', (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom } })
    check(box.left >= 0 && box.right <= 390 && box.bottom < 844, 'the field is not on a phone screen')
    await page.goto(BASE + '/mail')
    await page.fill('.mail-search input', word)
    await page.waitForFunction(() => document.querySelectorAll('.mail-scope button').length === 4)
    check((await page.evaluate(() => document.documentElement.scrollWidth)) <= 390, 'the results are wider than a phone')
    await shot('mail-search-phone')
    ok('both fit a phone')
    check(!errors.length, 'errors on the page: ' + errors.join('; '))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 8).join('\n'))
    try { await shot('failed') } catch {}
    process.exitCode = 1
  } finally {
    if (own.length) await jmap([['Email/set', { destroy: own }, '0']]).catch(() => {})
    for (const g of groups) await json('DELETE', '/api/v1/groups/' + g.id).catch(() => {})
    await b.close()
  }
})()
