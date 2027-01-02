// A flick over a message scrolls the page, never the message's own frame. A
// frame a fraction of a pixel shorter than its message could scroll by that
// much: it took the whole flick, showed a second scroll bar, and the page
// stood still. Flicks with real touch input on a phone screen, in messages of
// many heights, wide ones shown smaller, quotes, one with content past its
// page's end, one whose picture comes late, a conversation, and after
// turning the phone. Puts messages in the inbox and removes them.
//
// The browser's real pixel ratio must be above 1, as a phone's is (a Mac's
// screen is 2; headless, --force-device-scale-factor=2.625). An emulated
// ratio does not do: fractions of a pixel then never scroll.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-mail-scroll.cjs
const { connect, login, BASE } = require('./browser.cjs')

const line = 'The quarterly plan is ready to read, and each part of it has an owner, a date and a note on what is still open. '
const text = (n, style = '') => Array.from({ length: n }, (_, i) => `<p style="${style}">${i + 1}. ${line.repeat(1 + (i % 3))}</p>`).join('')
// A picture 300 x 900, made small in bytes: it has no size until it is read.
const late = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="900.4"><rect width="300" height="900" fill="#9bc"/></svg>')}`
const MAIL = {
  // Different line heights, so that the heights end in different fractions.
  ...Object.fromEntries([1.37, 1.41, 1.43, 1.47, 1.55].map((h, i) => [`Long${i + 1}`, text(24 + i, `font-size:${13 + i * 0.3}px;line-height:${h}`)])),
  Fixed: `<table width="600" style="width:600px;min-width:600px"><tr><td>${text(40)}</td></tr></table>`,
  Wide: `<table>${Array.from({ length: 110 }, (_, r) => '<tr>' + Array.from({ length: 24 }, (_, c) => `<td>Column${r}x${c}</td>`).join('') + '</tr>').join('')}</table>`,
  Quoted: text(8) + `<blockquote>${text(8)}<blockquote>${text(8)}</blockquote></blockquote>`,
  Past: `<div style="height:600px">${text(24, 'line-height:1.43')}</div>`,
  Picture: `${text(8)}<img src="${late}" alt="">${text(8)}`,
}

;(async () => {
  const b = await connect()
  let page, ids = []
  const wrong = []
  const ok = (msg) => console.log('  ok  ' + msg)
  const jmap = (calls) => page.evaluate((calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses), calls)
  try {
    page = await b.open({ width: 412, height: 915 })
    page.setDefaultTimeout(10000)
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    const me = await page.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.mail?.address || x.user.email))
    const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
    const inbox = boxes.list.find((m) => m.role === 'inbox').id
    const run = Date.now().toString(36)
    const mail = (subject, html, extra) => ({
      mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Ada', email: me }], to: [{ email: me }],
      subject, receivedAt: new Date().toISOString(), bodyValues: { h: { value: html } }, htmlBody: [{ partId: 'h', type: 'text/html' }], ...extra,
    })
    const create = Object.fromEntries(Object.entries(MAIL).map(([name, html]) => [name, mail(`${name} ${run}`, html)]))
    const first = `talk-${run}@example.com`
    create.talk1 = mail(`Talk ${run}`, text(9, 'line-height:1.43'), { messageId: [first] })
    create.talk2 = mail(`Re: Talk ${run}`, text(9, 'line-height:1.47'), { messageId: [`re-${first}`], inReplyTo: [first], references: [first] })
    const [[, set]] = await jmap([['Email/set', { create }, '0']])
    ids = Object.values(set.created || {}).map((e) => e.id)
    if (ids.length !== Object.keys(create).length) throw new Error('the messages could not be made: ' + JSON.stringify(set.notCreated))

    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
    // deviceScaleFactor 0: the browser's own pixels.
    const turn = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: true })
    await turn(412, 915)
    const ratio = await page.evaluate(() => devicePixelRatio)
    if (ratio === 1) throw new Error('this browser has one pixel to a CSS pixel, where the fault does not show: start it with --force-device-scale-factor=2.625')
    ok(`${ratio} pixels to a CSS pixel`)
    const touch = (type, ...at) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y]) => ({ x, y })) })
    const open = async (name) => {
      if (await page.$('.mail.reading')) await page.click('.read-back')
      else await page.goto(BASE + '/mail')
      await page.waitForSelector('.mail:not(.reading)')
      await page.click(`.mrow:has-text("${name} ${run}")`)
      await page.waitForFunction((s) => document.querySelector('.read-scroll h1')?.textContent.endsWith(s) && document.querySelector('.msg iframe')?.contentDocument?.body?.textContent.trim(), `${name} ${run}`)
    }
    // The first flick over a message, from the top: how far the page and the
    // frames went.
    const flick = async (what) => {
      const { height, x } = await page.evaluate(() => {
        document.querySelector('.read-scroll').scrollTop = 0
        const r = document.querySelector('.msg iframe').getBoundingClientRect()
        return { height: innerHeight, x: r.left + r.width / 2 }
      })
      const [from, to] = [height * 0.8, height * 0.3]
      await touch('touchStart', [x, from])
      for (let i = 1; i <= 4; i++) await touch('touchMove', [x, from + ((to - from) * i) / 4])
      await touch('touchEnd')
      await page.waitForTimeout(250)
      const went = await page.evaluate(() => ({
        page: Math.round(document.querySelector('.read-scroll').scrollTop),
        frames: [...document.querySelectorAll('.msg iframe')].map((f) => f.contentWindow.scrollY),
        // Empty space under the message would be the fix gone too far.
        spare: [...document.querySelectorAll('.msg iframe')].map((f) => {
          const r = f.contentDocument.createRange()
          r.selectNodeContents(f.contentDocument.body)
          return Math.round(f.offsetHeight - r.getBoundingClientRect().bottom)
        }),
      }))
      const good = went.page > height * 0.2 && went.frames.every((y) => y === 0) && went.spare.every((n) => n < 40)
      if (good) ok(`${what}: a flick moves the page (${went.page} px)`)
      else wrong.push(`${what}: ${JSON.stringify(went)}`)
    }

    for (const name of Object.keys(MAIL)) {
      await open(name)
      if (name === 'Picture') await page.waitForFunction(() => document.querySelector('.msg iframe').contentDocument.querySelector('img').getBoundingClientRect().height > 800)
      await flick(name)
    }
    await open('Long2')
    const fills = (wide) => page.waitForFunction((wide) => {
      const f = document.querySelector('.msg iframe')
      return innerWidth === wide && Math.abs(f.offsetWidth - (f.parentElement.clientWidth - 32)) < 2
    }, wide)
    await turn(915, 412)
    await fills(915)
    await flick('turned on its side')
    await turn(412, 915)
    await fills(412)
    await flick('and back')
    await open('Talk')
    await page.evaluate(() => document.querySelectorAll('.msg-head.fold').forEach((h) => h.closest('.msg').querySelector('iframe') || h.click()))
    await page.waitForFunction(() => document.querySelectorAll('.msg iframe').length === 2)
    await flick('a conversation')
    if (wrong.length) throw new Error(`${wrong.length} flicks did not scroll the page alone:\n${wrong.join('\n')}`)
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 20).join('\n'))
    process.exitCode = 1
  } finally {
    if (ids.length) await jmap([['Email/set', { destroy: ids }, '0']]).catch(() => {})
    await b.close()
  }
})()
