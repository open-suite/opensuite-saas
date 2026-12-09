// End-to-end check of the compose window's modes and the mail layout
// settings (AGENTS.md, "Compose window and mail layout"). Needs the demo seed
// (OS_DEMO): ada's inbox and grace.hopper as a colleague.
//
//   OS_BASE=http://mailview.localhost:8471 OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-mail-view.cjs
//
// Wide (1440 x 900): Compose minimises to its title bar and is restored by
// the bar or the button; while minimised, Back and Escape act on the page
// (a conversation closes) and the compose stays; full screen is centred over
// a scrim, and a click on the scrim returns it; "Open in a new window" saves
// the draft and points the window it opened at /mail/compose (window.open is
// stubbed, so no real window appears), and a failed save closes that window
// and brings the compose back; the popped window (a background tab beside
// this one) shows the draft and, once sent, closes itself (window.close
// stubbed) and the message is in Sent. The reading pane right, below and
// off is checked by geometry (off: the list, a conversation in its place,
// Back and Escape back to the list); dragging the edge resizes the list
// (width, and height when below) and the size outlives a reload; the arrow
// keys move it and a double click puts it back; compact rows are shorter
// than spacious ones, and one line each when the pane is below.
// Phone (412 x 915, 360 x 780): no sideways overflow with compose open or
// minimised, minimised compose sits above the bottom bar, no full screen or
// pop out, and the layout menu offers density only.
//
// Times (median, in the page, from the click to the painted frame) opening a
// conversation in each pane mode, switching the pane, toggling density, and
// minimising and restoring; each must be under 100 ms. Leaves the layout as
// it found it; sends one message to grace.hopper.
const { connect, login, collect, BASE } = require('./browser.cjs')

const USER = process.env.OS_E2E_USER
const PASS = process.env.OS_E2E_PASS
if (!USER || !PASS) throw new Error('set OS_E2E_USER and OS_E2E_PASS')

const BUDGET = 100
const RUN = Date.now().toString(36)
const SUBJECT = 'Layout check ' + RUN
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]

let failed = 0
let passed = 0
const ok = (msg) => { passed++; console.log('  ok  ' + msg) }
const fail = (msg) => { failed++; console.log('FAIL  ' + msg) }
const check = (cond, msg, detail) => (cond ? ok(msg) : fail(msg + (detail === undefined ? '' : ' (' + JSON.stringify(detail) + ')')))
const timings = []
const report = (label, samples) => {
  const m = med(samples)
  timings.push([label, m])
  check(m <= BUDGET, `${label}: median ${m.toFixed(0)} ms (min ${Math.min(...samples).toFixed(0)}, max ${Math.max(...samples).toFixed(0)}, n=${samples.length})`)
}

// In every tab: a way to wait for the screen and for its frame, and a
// window.open that records instead of opening a real window over the screen.
function helpers() {
  window.__until = (cond) => new Promise((res) => {
    if (cond()) return res()
    const mo = new MutationObserver(() => { if (cond()) { mo.disconnect(); res() } })
    mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true })
  })
  window.__painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
  window.__opened = []
  window.open = (url, name, features) => {
    const w = { url, features, href: null, closed: false, close() { w.closed = true } }
    w.location = { set href(v) { w.href = v }, get href() { return w.href } }
    window.__opened.push(w)
    return w
  }
}

;(async () => {
  const b = await connect()
  const problems = []
  try {
    const page = await b.open({ width: 1440, height: 900 })
    collect(page, 'wide', problems)
    await page.addInitScript(helpers)
    await login(page, USER, PASS)
    await wide(page)
    for (const size of [{ width: 412, height: 915 }, { width: 360, height: 780 }]) {
      const p = await b.open(size)
      collect(p, `${size.width}x${size.height}`, problems)
      await p.addInitScript(helpers)
      await login(p, USER, PASS)
      await phone(p, `${size.width}x${size.height}`)
    }
    // A page the test aborts on purpose logs the failed request.
    const real = problems.filter((p) => !/ 404 |Failed to fetch|net::ERR_FAILED|aborted/i.test(p))
    check(!real.length, 'no errors in the page', real)
  } catch (e) {
    failed++
    console.error('FAILED: ' + e.message.split('\n').slice(0, 8).join('\n'))
  } finally {
    await b.close()
    if (timings.length) console.log('timings: ' + timings.map(([l, m]) => `${l} ${m.toFixed(0)}`).join('; '))
    console.log(`${passed} passed, ${failed} failed`)
    process.exitCode = failed ? 1 : 0
  }

  async function wide(page) {
    const rect = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, shown: getComputedStyle(el).display !== 'none' && r.width > 0 }
    }, sel)
    // timed runs act in the page and waits for ready, then the painted frame.
    const timed = (act, ready) => page.evaluate(async ({ act, ready }) => {
      const t = performance.now()
      // eslint-disable-next-line no-new-func
      new Function(act)()
      // eslint-disable-next-line no-new-func
      await window.__until(new Function('return ' + ready))
      await window.__painted()
      return performance.now() - t
    }, { act, ready })
    const view = () => page.evaluate(() => JSON.parse(localStorage.getItem('os:mail-view') || 'null'))
    const setLayout = async (label) => {
      await page.click('.mail-view [aria-label="Layout"]')
      await page.waitForSelector('.mail-view .menu')
      await page.click(`.mail-view .menu-item:has-text("${label}")`)
    }
    const toList = async () => {
      if (await page.$('.mail.reading')) await page.keyboard.press('Escape')
      await page.waitForSelector('.mail:not(.reading)')
    }

    await page.goto(BASE + '/mail')
    await page.waitForSelector('.mrow')
    const before = await view()
    await page.evaluate(() => localStorage.removeItem('os:mail-view'))
    await page.reload()
    await page.waitForSelector('.mrow')
    await page.waitForTimeout(1500) // the compose chunk loads at idle
    const grace = await page.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((b) => 'grace.hopper@' + b.user.email.split('@')[1]))

    // --- Compose: minimise and restore.
    await page.click('.mail-side .btn-primary')
    await page.waitForSelector('.compose .compose-body')
    await page.fill('#c-to', grace)
    await page.fill('#c-subj', SUBJECT)
    await page.click('.compose-body')
    await page.keyboard.type('Written in the main window, ' + RUN + '.')
    const minimised = () => page.evaluate(() => {
      const c = document.querySelector('.compose')
      return c && { min: c.classList.contains('compose-min'), h: c.getBoundingClientRect().height, body: getComputedStyle(c.querySelector('.compose-body')).display !== 'none', bottom: c.getBoundingClientRect().bottom }
    })
    await page.click('.compose [aria-label="Minimise"]')
    let m = await minimised()
    check(m.min && m.h < 60 && !m.body && Math.abs(m.bottom - 900) < 2, 'Minimise leaves the title bar at the bottom', m)
    await page.click('.compose header .grow')
    m = await minimised()
    check(!m.min && m.h > 300 && m.body, 'a click on the title bar restores it', m)
    await page.click('.compose header .grow')
    m = await minimised()
    check(m.min, 'a click on the title bar of an open one minimises it', m)
    await page.click('.compose [aria-label="Restore"]')
    m = await minimised()
    check(!m.min && m.body, 'the Restore button restores it', m)
    const kept = await page.evaluate(() => document.querySelector('.compose-body').innerText)
    check(kept.includes(RUN), 'the text is still there after minimise and restore')

    // --- Back and Escape with a minimised compose act on the page.
    await page.click('.compose [aria-label="Minimise"]')
    await page.waitForTimeout(300) // the compose's history entry is stepped off
    const firstSubject = await page.textContent('.mrow .subj')
    for (const how of ['Escape', 'Back']) {
      await page.click('.mrow')
      await page.waitForSelector('.mail.reading .read-scroll h1')
      if (how === 'Escape') await page.keyboard.press('Escape')
      else await page.goBack({ waitUntil: 'commit' }).catch(() => {})
      await page.waitForSelector('.mail:not(.reading)', { timeout: 5000 }).catch(() => {})
      const s = await page.evaluate(() => ({ path: location.pathname, reading: !!document.querySelector('.mail.reading'), compose: !!document.querySelector('.compose.compose-min') }))
      check(s.path === '/mail' && !s.reading && s.compose, `${how} with a minimised compose closes the conversation; the compose stays`, s)
    }
    // Restored, it holds Back again: Escape closes it, keeping the draft.
    await page.click('.compose [aria-label="Restore"]')
    await page.waitForTimeout(200)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('.compose'), null, { timeout: 3000 }).catch(() => {})
    check(!(await page.$('.compose')), 'Escape closes a restored compose')
    // Open it again from Drafts.
    await page.click('.folder[title="Drafts"]')
    await page.waitForSelector(`.mrow:has-text("${SUBJECT}")`)
    await page.click(`.mrow:has-text("${SUBJECT}")`)
    await page.waitForSelector('.compose .compose-body')
    check((await page.inputValue('#c-subj')) === SUBJECT, 'the draft reopens from Drafts')

    // --- Full screen, the scrim, and back.
    await page.click('.compose [aria-label="Full screen"]')
    const full = await rect('.compose')
    const scrim = await rect('.compose-scrim')
    check(Math.abs((full.left + full.right) / 2 - 720) < 2 && Math.abs((full.top + full.bottom) / 2 - 450) < 2 && Math.abs(full.width - 960) < 2 && scrim?.width === 1440, 'full screen is centred over a scrim', { full, scrim })
    await page.mouse.click(20, 20)
    await page.waitForTimeout(100)
    let c = await rect('.compose')
    check(!(await page.$('.compose-scrim')) && Math.abs(c.right - 1416) < 2 && Math.abs(c.bottom - 900) < 2, 'a click on the scrim returns it to its corner', c)
    await page.click('.compose [aria-label="Full screen"]')
    await page.click('.compose [aria-label="Exit full screen"]')
    check(!(await page.$('.compose-scrim')) && !(await page.$('.compose-max')), 'Exit full screen returns it too')

    // --- Pop out, the save failing: the window closes, the compose comes back.
    await page.click('.compose-body')
    await page.keyboard.press('End')
    await page.keyboard.type(' More text.')
    await page.route('**/api/mail/jmap**', (r) => r.abort())
    await page.click('.compose [aria-label="Open in a new window"]')
    await page.waitForFunction(() => window.__opened.length === 1 && window.__opened[0].closed, null, { timeout: 8000 }).catch(() => {})
    await page.unroute('**/api/mail/jmap**')
    await page.waitForTimeout(100)
    const back = await page.evaluate(() => ({ opened: window.__opened.map((w) => ({ closed: w.closed, href: w.href, features: w.features })), shown: !!document.querySelector('.compose:not(.compose-leaving)') }))
    check(back.opened.length === 1 && back.opened[0].closed && !back.opened[0].href && back.shown, 'a pop out whose save fails closes its window and the compose comes back', back)

    // --- Pop out: the window opens in the click, the draft is saved and the
    // window pointed at it; the compose leaves the main window.
    const sync = await page.evaluate(async () => {
      window.__opened = []
      document.querySelector('.compose [aria-label="Open in a new window"]').click()
      const opened = window.__opened.length // in the click, as a browser requires
      await window.__painted()
      return { opened, hidden: !document.querySelector('.compose') || getComputedStyle(document.querySelector('.compose')).display === 'none' }
    })
    check(sync.opened === 1 && sync.hidden, 'Open in a new window opens the window in the click and hides the compose in the next frame', sync)
    await page.waitForFunction(() => window.__opened[0]?.href, null, { timeout: 8000 }).catch(() => {})
    const popped = await page.evaluate(() => ({ href: window.__opened[0]?.href, closed: window.__opened[0]?.closed, compose: !!document.querySelector('.compose') }))
    const url = popped.href && new URL(popped.href, BASE)
    check(url && url.pathname === '/mail/compose' && url.searchParams.get('draft') && url.searchParams.get('thread') && !popped.closed && !popped.compose, 'the window is pointed at /mail/compose?draft=…&thread=… and the compose closes', popped)
    const draftId = url && url.searchParams.get('draft')
    const inDrafts = await page.evaluate(async ({ id, subject }) => {
      const r = await fetch('/api/mail/jmap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'], methodCalls: [['Email/get', { ids: [id], properties: ['subject', 'keywords', 'preview'] }, '0']] }) })
      const e = (await r.json()).methodResponses[0][1].list[0]
      return { subject: e?.subject, draft: !!e?.keywords?.$draft, preview: e?.preview }
    }, { id: draftId, subject: SUBJECT })
    check(inDrafts.subject === SUBJECT && inDrafts.draft && inDrafts.preview.includes('More text.'), 'the draft it points at is saved with the latest text', inDrafts)

    // --- The popped window, in a background tab beside this one.
    const pop = await b.open({ width: 720, height: 780, beside: page })
    collect(pop, 'popped', problems)
    await pop.addInitScript(() => {
      window.__closed = 0
      window.close = () => window.__closed++
    })
    await pop.goto(url.href)
    await pop.waitForSelector('.compose.compose-popped .compose-body')
    const p = await pop.evaluate(() => ({
      subject: document.querySelector('#c-subj').value,
      to: document.querySelector('#c-to').value,
      text: document.querySelector('.compose-body').innerText,
      title: document.title,
      buttons: [...document.querySelectorAll('.compose header button')].map((x) => x.getAttribute('aria-label')),
      rail: !!document.querySelector('.rail'),
      fills: Math.abs(document.querySelector('.compose').getBoundingClientRect().height - innerHeight) < 2,
    }))
    check(p.subject === SUBJECT && p.to.includes('grace.hopper') && p.text.includes(RUN) && p.text.includes('More text.'), 'the popped window shows the draft', p)
    check(p.title === SUBJECT && !p.rail && p.fills && p.buttons.join() === 'Save and close', 'it is the whole window, titled by the subject, with only Save and close in its bar', p)
    await pop.click('.compose [aria-label="Attach from Files"]')
    const picker = await pop.waitForSelector('.modal', { timeout: 5000 }).then(() => true, () => false)
    await pop.click('.modal button:has-text("Cancel")').catch(() => {})
    await pop.waitForTimeout(200)
    check(picker && !(await pop.$('.modal')) && !!(await pop.$('.compose-popped')), 'its Attach from Files opens the picker, and Cancel leaves the message')
    await pop.click('.compose-body')
    await pop.keyboard.press('End')
    await pop.keyboard.type(' Sent from its own window.')
    await pop.click('.compose button:has-text("Send")')
    await pop.waitForFunction(() => window.__closed > 0, null, { timeout: 15000 }).catch(() => {})
    check((await pop.evaluate(() => window.__closed)) > 0, 'sending from the popped window closes it')
    await page.click('.folder[title="Sent"]')
    const sent = await page.waitForSelector(`.mrow:has-text("${SUBJECT}")`, { timeout: 10000 }).then(() => true, () => false)
    check(sent, 'the message is in Sent')
    await page.click('.folder[title="Drafts"]')
    await page.waitForTimeout(1500)
    check(!(await page.$(`.mrow:has-text("${SUBJECT}")`)), 'and no longer in Drafts')
    await page.click('.folder[title="Inbox"]')
    await page.waitForSelector('.mrow')

    // --- Reading pane: right (the default), below, off.
    await page.click('.mrow')
    await page.waitForSelector('.mail.reading .msg iframe')
    let list = await rect('.mail-list')
    let read = await rect('.mail-read')
    check(Math.abs(list.right - read.left) < 1 && Math.abs(list.top - read.top) < 1 && Math.abs(list.width - 380) < 1, 'Right of the list: side by side, the list 380 px', { list, read })
    await setLayout('Below the list')
    list = await rect('.mail-list')
    read = await rect('.mail-read')
    check(Math.abs(list.bottom - read.top) < 1 && Math.abs(list.left - read.left) < 1 && Math.abs(list.width - read.width) < 1 && read.height > 200, 'Below the list: the conversation under the list, as wide', { list, read })
    check((await view()).pane === 'below', 'the choice is kept on the device')
    await setLayout('Off')
    list = await rect('.mail-list')
    read = await rect('.mail-read')
    check(!list.shown && read.shown && read.width > 1100 && (await rect('.read-back')).shown, 'Off with a conversation open: it takes the list\'s place, with a back arrow', { list, read })
    await page.click('.read-back')
    await page.waitForSelector('.mail:not(.reading)')
    list = await rect('.mail-list')
    read = await rect('.mail-read')
    check(list.shown && !read.shown && list.width > 1100, 'its back arrow shows the list, as wide as the screen', { list, read })
    for (const how of ['Escape', 'Back']) {
      await page.click('.mrow')
      await page.waitForSelector('.mail.reading .read-scroll h1')
      check(!(await rect('.mail-list')).shown, `Off: opening a conversation replaces the list (${how})`)
      if (how === 'Escape') await page.keyboard.press('Escape')
      else await page.goBack({ waitUntil: 'commit' }).catch(() => {})
      await page.waitForSelector('.mail:not(.reading)', { timeout: 5000 }).catch(() => {})
      check((await rect('.mail-list')).shown && pathOf(page.url()) === '/mail', `Off: ${how} returns to the list`)
    }

    // --- Drag, keys and double click, right of the list.
    await setLayout('Right of the list')
    const drag = async (dx, dy) => {
      const s = await rect('.mail-split')
      const x = s.left + s.width / 2
      const y = s.top + s.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      for (let i = 1; i <= 5; i++) await page.mouse.move(x + (dx * i) / 5, y + (dy * i) / 5)
      await page.mouse.up()
    }
    const w0 = (await rect('.mail-list')).width
    await drag(150, 0)
    const w1 = (await rect('.mail-list')).width
    check(Math.abs(w1 - w0 - 150) < 2 && (await view()).listW === Math.round(w1), 'dragging the edge widens the list and keeps the width', { w0, w1, view: await view() })
    await drag(-2000, 0)
    check(Math.abs((await rect('.mail-list')).width - 260) < 1, 'the list is never narrower than 260 px')
    await drag(2000, 0)
    const widest = await rect('.mail-list')
    const readW = await rect('.mail-read')
    check(Math.abs(readW.width - 360) < 1, 'and always leaves the conversation 360 px', { widest, readW })
    await drag(-(widest.width - w1), 0)
    await page.reload()
    await page.waitForSelector('.mrow')
    check(Math.abs((await rect('.mail-list')).width - w1) < 2, 'the width outlives a reload')
    await page.focus('.mail-split')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    check(Math.abs((await rect('.mail-list')).width - (w1 - 40)) < 2, 'the arrow keys move the edge 20 px a press')
    await page.dblclick('.mail-split')
    await page.waitForTimeout(100)
    check(Math.abs((await rect('.mail-list')).width - 380) < 1 && (await view()).listW === undefined, 'a double click puts it back', await view())

    // Below: the height.
    await setLayout('Below the list')
    const h0 = (await rect('.mail-list')).height
    await drag(0, 120)
    const h1 = (await rect('.mail-list')).height
    check(Math.abs(h1 - h0 - 120) < 2 && (await view()).listH === Math.round(h1), 'below: dragging the edge makes the list taller and keeps it', { h0, h1 })
    await page.reload()
    await page.waitForSelector('.mrow')
    check(Math.abs((await rect('.mail-list')).height - h1) < 2, 'the height outlives a reload')
    await page.focus('.mail-split')
    await page.keyboard.press('ArrowUp')
    check(Math.abs((await rect('.mail-list')).height - (h1 - 20)) < 2, 'ArrowUp moves it up 20 px')
    await page.dblclick('.mail-split')
    await page.waitForTimeout(100)
    check(Math.abs((await rect('.mail-list')).height - h0) < 2, 'a double click puts it back')

    // --- Density.
    const rowH = () => page.evaluate(() => {
      const rows = [...document.querySelectorAll('.mrow')].slice(0, 6)
      const one = rows.filter((r) => {
        const t = ['.who', '.subj', '.date'].map((s) => r.querySelector(s).getBoundingClientRect())
        return Math.max(...t.map((x) => x.bottom)) - Math.min(...t.map((x) => x.top)) < 24
      }).length
      return { h: rows.map((r) => r.getBoundingClientRect().height).reduce((a, x) => a + x, 0) / rows.length, oneLine: one === rows.length }
    })
    for (const pane of ['Right of the list', 'Below the list', 'Off']) {
      await setLayout(pane)
      await toList()
      await setLayout('Spacious')
      const sp = await rowH()
      await setLayout('Compact')
      const co = await rowH()
      check(co.h < sp.h - 10, `${pane}: compact rows are shorter (${co.h.toFixed(0)} px against ${sp.h.toFixed(0)})`)
      if (pane !== 'Right of the list') check(co.oneLine, `${pane}: compact rows are one line each`, co)
      else check(!co.oneLine, `${pane}: compact rows keep two lines`, co)
    }
    const overflowWide = await page.evaluate(() => [...document.querySelectorAll('.mrow')].filter((r) => r.scrollWidth > r.clientWidth + 1).length)
    check(overflowWide === 0, 'no compact row runs past its width')
    await setLayout('Spacious')
    await setLayout('Right of the list')

    // --- Timings (each under 100 ms).
    await toList()
    await page.waitForTimeout(1000)
    for (const pane of ['Right of the list', 'Below the list', 'Off']) {
      await setLayout(pane)
      const t = []
      for (let i = 0; i < 7; i++) {
        await toList()
        await page.click('.folder[title="Inbox"]')
        await page.waitForTimeout(500)
        t.push(await timed(`document.querySelectorAll('.mrow')[${i % 3}].click()`, `document.querySelector('.mail.reading .msg iframe')`))
      }
      report(`open a conversation (${pane})`, t.slice(1))
    }
    await toList() // with the pane off, the list (and its Layout button) is hidden
    await setLayout('Right of the list')
    await toList()
    const panes = []
    for (let i = 0; i < 6; i++) {
      const to = ['Below the list', 'Off', 'Right of the list'][i % 3]
      const cls = ['pane-below', 'pane-off', 'pane-right'][i % 3]
      await page.click('.mail-view [aria-label="Layout"]')
      await page.waitForSelector('.mail-view .menu')
      panes.push(await timed(`[...document.querySelectorAll('.mail-view .menu-item')].find((b) => b.textContent === ${JSON.stringify(to)}).click()`, `document.querySelector('.mail.${cls}')`))
      await page.waitForTimeout(200)
    }
    report('switch the reading pane', panes)
    await setLayout('Right of the list')
    const dens = []
    for (let i = 0; i < 6; i++) {
      const to = i % 2 ? 'Spacious' : 'Compact'
      await page.click('.mail-view [aria-label="Layout"]')
      await page.waitForSelector('.mail-view .menu')
      dens.push(await timed(`[...document.querySelectorAll('.mail-view .menu-item')].find((b) => b.textContent === ${JSON.stringify(to)}).click()`, `${i % 2 ? '!' : ''}document.querySelector('.mail.dense')`))
      await page.waitForTimeout(200)
    }
    report('toggle density', dens)
    await page.click('.mail-side .btn-primary')
    await page.waitForSelector('.compose .compose-body')
    const mins = []
    const restores = []
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(200)
      mins.push(await timed(`document.querySelector('.compose [aria-label="Minimise"]').click()`, `document.querySelector('.compose.compose-min')`))
      await page.waitForTimeout(200)
      restores.push(await timed(`document.querySelector('.compose [aria-label="Restore"]').click()`, `!document.querySelector('.compose.compose-min')`))
    }
    report('minimise compose', mins)
    report('restore compose', restores)
    await page.click('.compose [aria-label="Discard"]')

    // Put the layout back as it was.
    await page.evaluate((v) => (v ? localStorage.setItem('os:mail-view', JSON.stringify(v)) : localStorage.removeItem('os:mail-view')), before)
  }

  async function phone(page, size) {
    await page.goto(BASE + '/mail')
    await page.waitForSelector('.mrow')
    await page.waitForTimeout(1500)
    const overflow = () => page.evaluate(() => {
      const W = innerWidth
      const out = []
      if (document.scrollingElement.scrollWidth > W) out.push('page ' + document.scrollingElement.scrollWidth)
      for (const el of document.querySelectorAll('.compose, .compose *, .mail-search, .mail-search *, .rail')) {
        const r = el.getBoundingClientRect()
        if (r.width && (r.right > W + 1 || r.left < -1) && getComputedStyle(el).display !== 'none') out.push((el.className?.baseVal ?? el.className) + ' ' + Math.round(r.left) + '..' + Math.round(r.right))
      }
      return out
    })
    await page.click('.mail-narrow button:has-text("Compose")')
    await page.waitForSelector('.compose .compose-body')
    let o = await overflow()
    check(!o.length, `${size}: compose open, nothing past the edge`, o)
    const wideBtns = await page.evaluate(() => [...document.querySelectorAll('.compose header button')].filter((x) => getComputedStyle(x).display !== 'none').map((x) => x.getAttribute('aria-label')))
    check(wideBtns.join() === 'Minimise,Save and close', `${size}: no full screen or pop out on a phone`, wideBtns)
    await page.click('.compose [aria-label="Minimise"]')
    o = await overflow()
    const g = await page.evaluate(() => ({ c: document.querySelector('.compose').getBoundingClientRect().toJSON(), rail: document.querySelector('.rail').getBoundingClientRect().toJSON() }))
    check(!o.length, `${size}: compose minimised, nothing past the edge`, o)
    check(g.c.bottom <= g.rail.top + 1 && g.rail.top - g.c.bottom < 12 && g.c.height < 60, `${size}: minimised compose sits just above the bottom bar`, g)
    // The list is still usable under it.
    await page.click('.mrow')
    await page.waitForSelector('.mail.reading .read-scroll h1')
    await page.goBack({ waitUntil: 'commit' }).catch(() => {})
    await page.waitForSelector('.mail:not(.reading)', { timeout: 5000 }).catch(() => {})
    check(!!(await page.$('.mail:not(.reading)')) && !!(await page.$('.compose.compose-min')), `${size}: Back closes the conversation; the minimised compose stays`)
    await page.click('.mail-view [aria-label="Layout"]')
    await page.waitForSelector('.mail-view .menu')
    const items = await page.evaluate(() => [...document.querySelectorAll('.mail-view .menu > *')].map((x) => x.textContent))
    o = await overflow()
    check(items.join() === 'Density,Spacious,Compact', `${size}: the layout menu offers density only`, items)
    check(!o.length, `${size}: the layout menu fits`, o)
    await page.click('.mail-view .menu-item:has-text("Compact")')
    o = await overflow()
    const one = await page.evaluate(() => [...document.querySelectorAll('.mrow')].some((r) => r.scrollWidth > r.clientWidth + 1))
    check(!o.length && !one, `${size}: compact rows fit`, o)
    await page.click('.mail-view [aria-label="Layout"]')
    await page.click('.mail-view .menu-item:has-text("Spacious")')
    await page.click('.compose [aria-label="Restore"]')
    await page.click('.compose [aria-label="Discard"]')
  }
})()

function pathOf(u) {
  return new URL(u).pathname
}
