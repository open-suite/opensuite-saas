// Mail's side menu: the folders of a group (or a mailbox shared with the
// person) fold and unfold in place, by the arrow or by its name, so that all
// can be folded at once. What is listed does not change, a folded group stays
// marked, and a reload keeps it. Times a fold.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-mail-fold.cjs
//
// The account must be an administrator. Makes two groups and removes them.
// OS_E2E_SHOTS=<dir> saves screenshots.
const path = require('path')
const { connect, login, BASE } = require('./browser.cjs')

;(async () => {
  const b = await connect()
  const ok = (msg) => console.log('  ok  ' + msg)
  const check = (cond, msg) => { if (!cond) throw new Error(msg) }
  const run = Date.now().toString(36)
  const groups = []
  let page
  const json = (method, url, body) => page.evaluate(([method, url, body]) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then(async (r) => {
    if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`)
    return r.status === 204 ? null : r.json()
  }), [method, url, body])
  const shot = (name) => process.env.OS_E2E_SHOTS && page.screenshot({ path: path.join(process.env.OS_E2E_SHOTS, name + '.png') })
  try {
    page = await b.open()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    const me = await json('GET', '/api/boot')
    for (const name of ['Orders', 'Returns']) {
      const g = await json('POST', '/api/v1/groups', { name: `${name} ${run}`, username: name.toLowerCase() + '-' + run, description: '' })
      groups.push(g)
      await json('PUT', `/api/v1/groups/${g.id}/members/${me.user.id}`, { role: 'user' })
    }
    const [orders, returns] = groups
    const name = (g) => `.mail-side button.folder[title^="${g.name} "]`
    const arrow = (g) => `.mail-side .gr-fold[aria-label$="folders of ${g.name}"]`
    // The groups whose folders show, by what each arrow says, and the folders there are.
    const state = () => page.evaluate(() => ({
      open: [...document.querySelectorAll('.gr-fold[aria-expanded="true"]')].map((x) => x.getAttribute('aria-label').replace('Hide folders of ', '').split(' ')[0]).join(),
      subs: document.querySelectorAll('.mail-side .gr-sub').length,
      on: [...document.querySelectorAll('.mail-side .folder.on')].map((x) => x.title.split(' ')[0]).join(),
    }))
    const is = async (open, on, what) => {
      await page.waitForTimeout(80)
      const s = await state()
      check(s.open === open && s.on === on && !!s.subs === !!open, `${what}: ${JSON.stringify(s)}`)
    }
    await page.goto(BASE + '/mail')
    await page.waitForSelector(arrow(returns))
    await page.waitForSelector('.mail-side .folder.on')
    await is('', 'Inbox', 'groups do not start folded')

    await page.click(arrow(orders))
    await page.waitForSelector('.gr-sub[title="Sent"]')
    await is('Orders', 'Inbox', 'the arrow does not unfold in place')
    await shot('fold-open')
    await page.click(arrow(orders))
    await is('', 'Inbox', 'the arrow does not fold in place')
    ok('the arrow unfolds and folds a group without leaving the folder listed')

    await page.click(name(orders))
    await is('Orders', 'Orders', 'a group chosen by name does not unfold')
    await page.click(name(orders))
    await is('', 'Orders', 'its name clicked again does not fold it')
    await shot('fold-closed')
    await page.click(name(orders))
    await is('Orders', 'Orders', 'its name does not unfold it again')
    await page.click(name(returns))
    await is('Returns', 'Returns', 'another group does not take its place')
    ok('a name opens the group, folds it when clicked again, and only one is unfolded')

    await page.click('.gr-sub[title="Sent"]')
    await is('Returns', 'Sent', 'a folder of the group is not marked')
    await page.click(arrow(returns))
    await is('', 'Returns', 'a folded group is not marked while its Sent is listed')
    await page.reload()
    await page.waitForSelector(arrow(returns))
    await page.waitForSelector('.mail-side .folder.on')
    await is('', 'Returns', 'a reload unfolds it')
    await page.click(name(returns))
    await is('', 'Returns', 'its name does not go to its inbox first')
    await page.click(name(returns))
    await is('Returns', 'Returns', 'its name does not unfold it at its inbox')
    await page.click('.mail-side > .folder[title="Inbox"]')
    await is('', 'Inbox', "going to one's own mail does not fold it")
    ok('all can be folded while a group is listed; it stays marked, also after a reload')

    const ms = await page.evaluate(async (sel) => {
      const all = []
      for (let i = 0; i < 10; i++) {
        const t = performance.now()
        document.querySelector(sel).click()
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
        all.push(performance.now() - t)
      }
      return Math.max(...all)
    }, arrow(orders))
    check(ms <= 100, `folding took ${ms.toFixed(0)} ms`)
    ok(`folding takes at most ${ms.toFixed(0)} ms`)
    check(!errors.length, 'page errors: ' + errors.join('; '))
  } catch (e) {
    console.error('FAIL ' + e.message)
    if (page) await shot('fold-fail')
    process.exitCode = 1
  } finally {
    for (const g of groups) await json('DELETE', '/api/v1/groups/' + g.id).catch((e) => console.error('left behind: ' + g.name + ' ' + e.message))
    await b.close()
  }
})()
