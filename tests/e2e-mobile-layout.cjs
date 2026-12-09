// Phone layout check against a live Open Suite: nothing on any screen is
// wider than the phone, at every common phone width, and the bottom bar's
// More sheet works.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-mobile-layout.cjs
//
// For every width (320 to 430 CSS px, portrait, and two in landscape) it
// visits Home, Mail (list, an open conversation, Compose), Calendar (and a
// new event), Chat, Meet, Files, Contacts (a card and the new-contact form),
// Account, Admin, Search (page and palette), a document, a spreadsheet and a
// presentation, and checks: the page is no wider than the window, no element
// on screen runs past its right edge, and nothing scrolls sideways except
// the places meant to (the spreadsheet grid, the editors' pages, a slide).
// It puts one message with a long subject and an unbroken link in the inbox
// (removed at the end) and makes a document, a spreadsheet and a presentation
// once per deployment (remembered in tests/.state.json).
//
// Then, at 412 x 915 (a Pixel 10 Pro): the bottom bar has four sections and
// More, each at least 48 px square; More opens a sheet with every other
// section, which closes on Escape, a tap outside, a downward swipe and Back;
// a badge on a hidden section shows as a dot on More; and it times opening
// More and switching sections from the bar (median, in the page, click to
// painted frame).
//
// OS_SHOTS=<dir> saves a screenshot of every screen at 412 x 915.
// OS_WIDTHS=360,412,844x390 chooses the sizes.
const fs = require('fs')
const path = require('path')
const { connect, login, collect, remember, BASE } = require('./browser.cjs')

const USER = process.env.OS_E2E_USER
const PASS = process.env.OS_E2E_PASS
if (!USER || !PASS) throw new Error('set OS_E2E_USER and OS_E2E_PASS')
const SHOTS = process.env.OS_SHOTS
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true })
const SIZES = (process.env.OS_WIDTHS || '320,360,375,390,393,412,430,844x390,915x412').split(',').map((s) => {
  const [w, h] = s.split('x').map(Number)
  return { width: w, height: h || (w === 412 ? 915 : Math.round(w * 2.2)) }
})
const RUN = Date.now().toString(36)
const SUBJECT = `Phone layout check ${RUN}: quarterly settlement report for the Department of Finance and Economic Development`
const LINK = 'https://example.org/reports/2026/settlement/' + 'averyveryverylongunbrokenpathsegment'.repeat(3) + '?ref=phone-layout-check'

// Places allowed to scroll sideways, or to reach past the window inside one.
// Tab strips and wide tables (in their card) scroll sideways on purpose.
const SCROLLERS = ['.grid-wrap', '.sheet-grid', '.sl-stage', '.sl-canvas', '.sl-strip', '.doc-scroll', '.paper-wrap', '.cal-scroll', '.sheet-tabs', '.drive-places-narrow', '.tabs', '.card:has(> table.table)']

const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]

;(async () => {
  const b = await connect()
  const problems = []
  const failures = []
  const ok = (msg) => console.log('  ok  ' + msg)
  const fail = (msg) => { failures.push(msg); console.error('FAIL  ' + msg) }
  let page
  let email = null
  try {
    page = await b.open({ width: 412, height: 915 })
    collect(page, 'phone', problems)
    page.setDefaultTimeout(8000)
    await page.addInitScript(() => {
      window.__until = (cond) => new Promise((res) => {
        if (cond()) return res()
        const mo = new MutationObserver(() => { if (cond()) { mo.disconnect(); res() } })
        mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true })
      })
      window.__painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
    })
    await login(page, USER, PASS)
    await page.waitForTimeout(1500)

    // The message with a long subject and an unbroken link.
    email = await page.evaluate(async ({ subject, link }) => {
      const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
      const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
      const inbox = boxes.list.find((m) => m.role === 'inbox').id
      const boot = await fetch('/api/boot').then((r) => r.json())
      const me = boot.mail?.address || boot.user.email
      const [[, set]] = await jmap([['Email/set', { create: { m: {
        mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Department of Finance and Economic Development', email: me }], to: [{ email: me }],
        subject, receivedAt: new Date().toISOString(),
        bodyValues: { t: { value: `The report is at ${link}\n\nRegards,\nFinance` } }, textBody: [{ partId: 't', type: 'text/plain' }],
      } } }, '0']])
      return set.created?.m?.id || null
    }, { subject: SUBJECT, link: LINK })

    // A document, a spreadsheet and a presentation, made once.
    const { state, save } = remember()
    state.phoneDocs ??= {}
    // A page that stops answering fails the check instead of hanging it.
    const within = (p, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(what + ': the page did not answer in 10 s')), 10000))])
    const go = (to) => within(page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')) }, to), 'going to ' + to)
    const known = await page.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((b) => b.docs.filter((d) => !d.trashed).map((d) => d.id)))
    for (const [kind, label] of [['d', 'New document'], ['s', 'New spreadsheet'], ['p', 'New presentation']]) {
      if (known.includes(state.phoneDocs[kind])) continue
      await go('/')
      await page.waitForSelector('.quick')
      await page.evaluate((label) => [...document.querySelectorAll('.quick-btn')].find((x) => x.textContent.includes(label)).click(), label)
      await page.waitForURL(new RegExp(`/${kind}/`))
      state.phoneDocs[kind] = page.url().split('/').pop()
      await page.waitForTimeout(1500)
    }
    save()
    const docs = state.phoneDocs

    // overflow lists what reaches past the window's right edge, outside the
    // places meant to scroll sideways.
    const overflow = () => within(page.evaluate((scrollers) => {
      const W = innerWidth
      const out = []
      const se = document.scrollingElement
      if (se.scrollWidth > W) out.push(`the page is ${se.scrollWidth} px wide`)
      // On its side a phone gets the side rail: all of it must be reachable.
      const rail = document.querySelector('.rail')
      if (rail && rail.scrollHeight > rail.clientHeight + 1 && !/auto|scroll/.test(getComputedStyle(rail).overflowY)) out.push(`the rail is ${rail.scrollHeight} px tall in ${rail.clientHeight} and does not scroll`)
      const allowed = (el) => scrollers.some((s) => el.closest(s))
      const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + [...el.classList].join('.') : '')
      const where = (el) => {
        const chain = []
        for (let x = el; x && x !== document.body && chain.length < 4; x = x.parentElement) chain.unshift(name(x))
        return chain.join(' > ')
      }
      // A box clipped by an ancestor that ends inside the window is fine
      // (an ellipsis, a strip that hides what is off it); the body and the
      // app's own frame do not count, since they hide the bug itself.
      const frame = new Set([document.documentElement, document.body, document.getElementById('app'), document.querySelector('.shell'), document.querySelector('.main')])
      const clippedInside = (el) => {
        for (let x = el.parentElement; x; x = x.parentElement) {
          if (frame.has(x)) continue
          const s = getComputedStyle(x)
          if (s.overflowX !== 'visible' && x.getBoundingClientRect().right <= W + 1) return true
          if (s.position === 'fixed') break
        }
        return false
      }
      for (const el of document.querySelectorAll('body *')) {
        if (allowed(el)) continue
        if (!el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })) continue
        const r = el.getBoundingClientRect()
        if (!r.width || !r.height || r.left >= W || r.bottom <= 0 || r.top >= innerHeight) continue
        const s = getComputedStyle(el)
        if ((s.overflowX === 'auto' || s.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1) {
          out.push(`${where(el)} scrolls sideways (${el.scrollWidth} in ${el.clientWidth})`)
        }
        if (r.right > W + 1 && !clippedInside(el)) out.push(`${where(el)} ends at ${Math.round(r.right)}`)
        // A message's frame: its text wraps inside it.
        if (el.tagName === 'IFRAME' && el.contentDocument?.scrollingElement) {
          const sw = el.contentDocument.scrollingElement.scrollWidth
          if (sw > el.clientWidth + 1) out.push(`${where(el)} holds a page ${sw} px wide in ${el.clientWidth}`)
        }
      }
      // Report the outermost offenders only.
      return [...new Set(out)].filter((m, i, a) => !a.some((o, j) => j !== i && m.startsWith(o.split(' ends at')[0].split(' scrolls')[0] + ' > ')))
    }, SCROLLERS), 'measuring')

    const screens = [
      { name: 'home', to: '/', ready: '.quick' },
      { name: 'mail', to: '/mail', ready: '.mrow' },
      { name: 'mail-message', to: '/mail', ready: '.mrow', then: async () => {
        // The list can redraw under the first click as it settles: one more try.
        const row = `.mrow:has-text("Phone layout check ${RUN}")`
        await page.click(row)
        if (!(await page.waitForSelector('.read-scroll .msg', { timeout: 4000 }).catch(() => null))) {
          await page.click(row)
          await page.waitForSelector('.read-scroll .msg')
        }
        await page.waitForTimeout(500)
      } },
      { name: 'compose', to: '/mail', ready: '.mrow', then: async () => {
        const back = await page.$('.read-bar .read-back:visible')
        if (back) await back.click()
        await page.click('.mail-narrow button:has-text("Compose"):visible, .mail-side button:visible')
        await page.waitForSelector('.compose')
        await page.waitForTimeout(300)
      } },
      { name: 'calendar', to: '/calendar', ready: '.cal-bar' },
      { name: 'calendar-new', to: '/calendar', ready: '.cal-bar', then: async () => {
        await page.evaluate(() => [...document.querySelectorAll('.cal-add, .btn-primary')].find((x) => x.offsetParent && (x.classList.contains('cal-add') || x.textContent.includes('New event'))).click())
        await page.waitForSelector('.cal-float, .modal, .ev-editor')
        await page.waitForTimeout(300)
      } },
      { name: 'chat', to: '/chat', ready: '.main' },
      { name: 'meet', to: '/meet', ready: '.meet-hero' },
      { name: 'files', to: '/files', ready: '.page-head' },
      { name: 'contacts', to: '/contacts', ready: '.ct-list' },
      { name: 'contact', to: '/contacts', ready: '.ct-list', then: async () => { const row = await page.$('.ct-list .list-row, .ct-list a, .ct-list button.ct-row'); if (row) { await row.click(); await page.waitForTimeout(300) } } },
      { name: 'contact-new', to: '/contacts', ready: '.ct-list', then: async () => { await page.click('.ct-list button:has-text("New")'); await page.waitForSelector('.ct-form') } },
      { name: 'account', to: '/account', ready: '.page' },
      { name: 'admin', to: '/admin', ready: '.page-head, .tabs' },
      { name: 'search', to: '/search', ready: '.page, .search-page' },
      { name: 'search-palette', to: '/', ready: '.quick', then: async () => { await page.keyboard.press('/'); await page.waitForSelector('.palette, .search-box, [role=dialog]').catch(() => {}); await page.keyboard.type('report'); await page.waitForTimeout(500) } },
      { name: 'document', to: '/d/' + docs.d, ready: '.doc-bar .menubar' },
      { name: 'spreadsheet', to: '/s/' + docs.s, ready: '.doc-bar .menubar' },
      { name: 'presentation', to: '/p/' + docs.p, ready: '.doc-bar' },
    ]
    const reset = async () => {
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      const close = await page.$('.compose header [aria-label="Save and close"]')
      if (close) await close.click()
    }

    for (const size of SIZES) {
      await page.setViewportSize(size)
      let bad = 0
      for (const s of screens) {
        try {
          await reset()
          await go('/account') // leave, so the screen is drawn afresh
          await go(s.to)
          await page.waitForSelector(s.ready, { timeout: 8000 })
          await page.waitForTimeout(350)
          if (s.then) await s.then()
        } catch (e) {
          fail(`${size.width}x${size.height} ${s.name}: did not open (${e.message.split('\n')[0]}) at ${page.url()}`)
          if (SHOTS) await within(page.screenshot({ path: path.join(SHOTS, `failed-${size.width}-${s.name}.png`) }), 'screenshot').catch(() => {})
          bad++
          continue
        }
        const over = await overflow()
        if (over.length) {
          bad++
          fail(`${size.width}x${size.height} ${s.name}: ${over.slice(0, 6).join('; ')}`)
        }
        if (SHOTS && size.width === 412 && size.height > size.width) {
          await page.screenshot({ path: path.join(SHOTS, `${s.name}.png`) })
        }
      }
      await reset()
      if (!bad) ok(`${size.width}x${size.height}: ${screens.length} screens fit`)
    }

    // The bottom bar and More, on a Pixel 10 Pro.
    await page.setViewportSize({ width: 412, height: 915 })
    await go('/')
    await page.waitForSelector('.quick')
    await page.waitForTimeout(400)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'bottom-nav.png'), clip: { x: 0, y: 915 - 140, width: 412, height: 140 } })
    const more = await page.$('.rail-more')
    if (!more) {
      fail('the bottom bar has no More button')
    } else {
      const bar = await page.$$eval('.rail > a.rail-link:not([hidden]), .rail > .rail-link', (els) => els.filter((el) => el.offsetParent).map((el) => { const r = el.getBoundingClientRect(); return { label: el.textContent.trim(), w: r.width, h: r.height, href: el.getAttribute('href') } }))
      const labels = bar.map((x) => x.label.replace(/\d+$/, ''))
      if (bar.length !== 5) fail(`the bottom bar has ${bar.length} items: ${labels.join(', ')}`)
      const small = bar.filter((x) => x.w < 48 || x.h < 48)
      if (small.length) fail('bottom bar targets under 48 px: ' + small.map((x) => `${x.label} ${Math.round(x.w)}x${Math.round(x.h)}`).join(', '))
      const icon = await page.$eval('.rail > a.rail-link svg', (s) => s.getBoundingClientRect().width)
      if (icon < 24) fail(`bottom bar icons are ${icon} px`)
      const font = await page.$eval('.rail > a.rail-link', (a) => parseFloat(getComputedStyle(a).fontSize))
      if (font < 12) fail(`bottom bar labels are ${font} px`)
      ok(`bottom bar: ${labels.join(', ')}; icons ${icon} px, labels ${font} px, smallest target ${Math.round(Math.min(...bar.map((x) => Math.min(x.w, x.h))))} px`)

      const open = async () => {
        await page.click('.rail-more')
        await page.waitForSelector('.more-sheet')
      }
      const closed = () => page.waitForSelector('.more-sheet', { state: 'detached', timeout: 3000 })
      await open()
      await page.waitForTimeout(250)
      const sheet = await page.evaluate(() => {
        const s = document.querySelector('.more-sheet').getBoundingClientRect()
        const items = [...document.querySelectorAll('.more-sheet .more-item')].map((a) => { const r = a.getBoundingClientRect(); return { label: a.textContent.trim(), h: r.height, right: r.right } })
        return { right: s.right, left: s.left, bottom: s.bottom, items }
      })
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'more-sheet.png') })
      const all = labels.concat(sheet.items.map((x) => x.label))
      for (const want of ['Home', 'Mail', 'Calendar', 'Chat', 'Meet', 'Files', 'Contacts', 'Search']) {
        if (!all.some((l) => l.startsWith(want))) fail(`${want} is in neither the bar nor More`)
      }
      if (sheet.left < 0 || sheet.right > 412) fail(`the More sheet runs off the screen: ${sheet.left}-${sheet.right}`)
      if (sheet.items.some((x) => x.h < 48)) fail('a More item is under 48 px tall')
      const over = await overflow()
      if (over.length) fail('More sheet: ' + over.join('; '))
      ok(`More lists ${sheet.items.map((x) => x.label).join(', ')}`)

      await page.keyboard.press('Escape')
      await closed()
      ok('Escape closes More')
      await open()
      await page.mouse.click(206, 60)
      await closed()
      ok('a tap outside closes More')
      await open()
      const box = await page.$eval('.more-sheet', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 12 } })
      await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y)
        const t = (yy) => new Touch({ identifier: 1, target: el, clientX: x, clientY: yy })
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [t(y)], changedTouches: [t(y)] }))
        el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [t(y + 60)], changedTouches: [t(y + 60)] }))
        el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [t(y + 140)], changedTouches: [t(y + 140)] }))
        el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [t(y + 140)] }))
      }, box)
      await closed()
      ok('a swipe down closes More')
      const before = page.url()
      await open()
      await page.goBack()
      await closed()
      if (page.url() !== before) fail(`Back with More open left ${before} for ${page.url()}`)
      else ok('Back closes More and stays on the screen')
      await open()
      await page.click('.more-sheet .more-item[href="/meet"]')
      await page.waitForSelector('.meet-hero')
      await closed()
      await page.goBack()
      await page.waitForSelector('.quick')
      if (await page.$('.more-sheet')) fail('Back after choosing from More reopened it')
      else ok('choosing from More goes there; Back returns to Home, More shut')

      // A badge on a section in More shows as a dot on More.
      const hidden = sheet.items.map((x) => x.label)
      const dot = await page.evaluate(() => !!document.querySelector('.rail-more .rail-dot'))
      ok(`More dot ${dot ? 'shown' : 'not shown'} (sections in More: ${hidden.join(', ')})`)

      // Speed: open More, and switch sections from the bar.
      const time = (selector, ready) => page.evaluate(async ({ selector, ready }) => {
        const t = performance.now()
        document.querySelector(selector).click()
        // eslint-disable-next-line no-new-func
        await window.__until(new Function('return ' + ready))
        await window.__painted()
        return performance.now() - t
      }, { selector, ready })
      const opens = []
      for (let i = 0; i < 9; i++) {
        opens.push(await time('.rail-more', `document.querySelector('.more-sheet')`))
        await page.keyboard.press('Escape')
        await closed()
        await page.waitForTimeout(150)
      }
      console.log(`time  open More: median ${med(opens).toFixed(0)} ms (min ${Math.min(...opens).toFixed(0)}, max ${Math.max(...opens).toFixed(0)})`)
      if (med(opens) > 100) fail('opening More is over 100 ms')
    }
    const hops = []
    const time = (selector, ready) => page.evaluate(async ({ selector, ready }) => {
      const t = performance.now()
      document.querySelector(selector).click()
      // eslint-disable-next-line no-new-func
      await window.__until(new Function('return ' + ready))
      await window.__painted()
      return performance.now() - t
    }, { selector, ready })
    await go('/')
    await page.waitForTimeout(1500)
    for (let i = 0; i < 5; i++) {
      for (const [href, sel] of [['/mail', '.mail-list'], ['/calendar', '.cal-bar'], ['/files', '.page-head'], ['/', '.quick']]) {
        hops.push(await time(`.rail a[href^="${href}"]`, `document.querySelector('${sel}')`))
        await page.waitForTimeout(100)
      }
    }
    console.log(`time  switch sections from the bottom bar: median ${med(hops).toFixed(0)} ms (min ${Math.min(...hops).toFixed(0)}, max ${Math.max(...hops).toFixed(0)}, n=${hops.length})`)
    if (med(hops) > 100) fail('switching sections is over 100 ms')
  } catch (e) {
    fail(e.message.split('\n').slice(0, 4).join('\n'))
  } finally {
    if (email && page) await page.evaluate((id) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: [['Email/set', { destroy: [id] }, '0']] }) }), email).catch(() => {})
    await b.close()
  }
  if (problems.length) console.error('problems:\n' + problems.join('\n'))
  process.exit(failures.length || problems.length ? 1 : 0)
})()
