// Phone-width layout check against a live Open Suite, in a 390 x 844 tab.
// Nothing may be wider than the screen; Mail has Compose and a picker with
// every folder (Sent included); the compose sheet covers the width; More
// (with the account and Sign out) is on screen; in a document and a spreadsheet the title fills
// its line, Share does not cover the menu bar and every menu opens on
// screen; the calendar's title is
// not cut off. Makes one document and
// one spreadsheet and moves them to the trash at the end. Sends no mail.
//
//   OS_BASE=https://office.example OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-phone.cjs
const { connect, login, collect, BASE } = require('./browser.cjs')

const USER = process.env.OS_E2E_USER
const PASS = process.env.OS_E2E_PASS
if (!USER || !PASS) throw new Error('set OS_E2E_USER and OS_E2E_PASS')
const W = 390

;(async () => {
  const b = await connect()
  const problems = []
  const ok = (msg) => console.log('  ok  ' + msg)
  let failed = false
  try {
    const page = await b.open({ width: W, height: 844 })
    collect(page, 'phone', problems)
    await login(page, USER, PASS)
    const rect = (sel) => page.evaluate((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }, sel)
    const fits = async (what) => {
      const sw = await page.evaluate(() => document.documentElement.scrollWidth)
      if (sw > W) throw new Error(`${what}: the page is ${sw} px wide on a ${W} px screen`)
    }
    const onScreen = (r, what) => {
      if (r.left < 0 || r.right > W) throw new Error(`${what} runs off the screen: ${Math.round(r.left)}-${Math.round(r.right)}`)
    }

    await page.click('.rail a[href="/mail"]')
    await page.waitForSelector('.mail-picker-btn')
    await page.waitForTimeout(500)
    await fits('mail')
    onScreen(await rect('.mail-picker-btn'), 'the folder button')
    if (await page.$('.mrow')) onScreen(await rect('.mrow .date'), 'the date of a message')
    // The folders are in a sheet; choosing one closes it and shows that folder.
    const goTo = async (name) => {
      await page.click('.mail-picker-btn')
      await page.waitForSelector('.mail-sheet-folders .folder')
      onScreen(await rect('.mail-sheet'), 'the folder sheet')
      await fits('the folder sheet')
      const folders = await page.$$eval('.mail-sheet-folders .folder .label', (ls) => ls.map((l) => l.textContent))
      if (!folders.includes(name)) throw new Error(`the folder picker has no ${name}: ` + folders.join(', '))
      await page.click(`.mail-sheet-folders .folder:has(.label:text-is("${name}"))`)
      await page.waitForSelector('.mail-sheet', { state: 'detached' })
      await page.waitForSelector(`.mail-picker-btn:has-text("${name}")`)
      return folders
    }
    const folders = await goTo('Sent')
    await goTo('Inbox')
    ok('mail fits, and its picker opens ' + folders.join(', '))
    await page.click('.mail-narrow button:has-text("Compose")')
    await page.waitForSelector('.compose')
    const c = await rect('.compose')
    if (c.left !== 0 || c.right !== W) throw new Error(`compose is not full width: ${c.left}-${c.right}`)
    await page.click('.compose header [aria-label="Save and close"]')
    await page.waitForSelector('.compose', { state: 'detached' })
    ok('Compose opens across the screen')

    // The account, the other sections and Sign out are in More.
    await page.click('.rail-more')
    await page.waitForSelector('.more-sheet')
    onScreen(await rect('.more-sheet'), 'the More sheet')
    await fits('More sheet')
    if (!(await page.$('.more-sheet a.more-me[href="/account"]')) || !(await page.$('.more-sheet .more-row:has-text("Sign out")'))) throw new Error('More has no account or Sign out')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.more-sheet', { state: 'detached' })
    ok('More, with the account and Sign out, is on screen')

    const made = []
    for (const kind of ['New document', 'New spreadsheet']) {
      await page.click('.rail a.rail-link[href="/"]')
      await page.click(`text=${kind}`)
      await page.waitForSelector('.doc-bar .menubar')
      made.push(page.url().split('/').pop())
      await page.waitForTimeout(800)
      await fits(kind)
      const share = await rect('.doc-bar > .btn:last-child')
      const bar = await rect('.doc-bar .menubar')
      if (bar.top < share.bottom) throw new Error(`${kind}: Share covers the menu bar`)
      // The title takes the line's free space: no empty gap before the
      // presence avatars, comments and Share (a spacer once took half).
      const title = await rect('.doc-bar .doc-title')
      const next = await rect('.doc-bar > .presence')
      if (next.left - title.right > 12) throw new Error(`${kind}: the title is ${Math.round(title.right - title.left)} px wide with ${Math.round(next.left - title.right)} px empty beside it`)
      const menus = await page.$$eval('.mb-btn', (bs) => bs.map((x) => { const r = x.getBoundingClientRect(); return { label: x.textContent, left: r.left, right: r.right } }))
      for (const { label, ...r } of menus) {
        onScreen(r, `${kind}: the ${label} button`)
        await page.click(`.mb-btn:text-is("${label}")`)
        await page.waitForSelector('.mb-drop')
        onScreen(await rect('.mb-drop'), `${kind}: the ${label} menu`)
        await page.keyboard.press('Escape')
      }
      ok(`${kind}: title ${Math.round(title.right - title.left)} px, menus below it, all on screen`)
    }
    await page.click('.rail a[href="/calendar"]')
    await page.waitForSelector('.cal-bar h1')
    const title = await page.$eval('.cal-bar h1', (h) => ({ text: h.textContent, cut: h.scrollWidth > h.clientWidth }))
    if (title.cut) throw new Error(`the calendar title "${title.text}" is cut off`)
    ok(`calendar title "${title.text}" fits`)
    for (const id of made) await page.evaluate((id) => fetch('/api/docs/' + id, { method: 'DELETE' }), id)
  } catch (e) {
    failed = true
    console.error('FAIL', e.message)
  } finally {
    await b.close()
  }
  if (problems.length) {
    console.error('problems:\n' + problems.join('\n'))
    failed = true
  }
  process.exit(failed ? 1 : 0)
})()
