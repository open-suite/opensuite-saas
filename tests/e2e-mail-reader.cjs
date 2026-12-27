// Mail made for a wide window is readable on a phone, and has a reader view.
// A bill laid out in percentages (its text ended in a 30 px sliver, words cut
// anywhere) is laid out wide and shown smaller; one that already fits is left
// at full size; a wide table is shrunk no further than 40% and then scrolls;
// a long link breaks rather than widen the message; a table of figures stays
// one. Reader view shows a message's text, links and figures in the app's own
// type, without its hidden lines, pictures from the web or columns, and
// switches back. Puts messages in the inbox and removes them.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-mail-reader.cjs
//
// OS_E2E_SHOTS=<dir> saves screenshots.
const path = require('path')
const { connect, login, BASE } = require('./browser.cjs')

const LONG = 'https://example.com/' + 'statement'.repeat(12)
const para = 'Your statement will arrive in your inbox within minutes of being sent, whereas the postal service is a much longer process.'
const MAIL = {
  Bill: `<div style="display:none;max-height:0">PREHEADER</div><table width="100%" bgcolor="#d3d3d3"><tr><td align="center"><img src="https://example.com/logo.png" alt="POWER CO"></td></tr><tr><td>
    <div style="width:60%;margin:0 auto;background:#fff"><div style="padding:20px 20% 20px 40%"><b>Your Electricity Account: <font color="#002266">9348280512_934449257404</font></b><br><br><br><br><b>Dear Customer</b><p><b>${para}</b></p><ul><li>${para}</li><li>${para}</li></ul>
    <table><tr><td>Amount due</td><td>R 1 234.50</td></tr></table><a href="https://example.com/pay"><img src="https://example.com/pay.png" alt="Pay now"></a></div></div></td></tr></table><img src="https://example.com/open.gif" width="1" height="1" alt="COUNTER">`,
  Fits: `<p>Hello, ${para}</p><table><tr><td>${LONG}</td></tr></table>`,
  Fixed: `<table width="600" style="width:600px;min-width:600px"><tr><td style="width:300px">${para}</td><td style="width:300px">${para}</td></tr></table>`,
  Wide: `<table>${Array.from({ length: 3 }, (_, r) => '<tr>' + Array.from({ length: 24 }, (_, c) => `<td>Column${r}x${c}</td>`).join('') + '</tr>').join('')}</table>`,
  Invoice: `<table><tr><th>Item</th><th>Qty</th><th>Price</th></tr><tr><td>Rice</td><td>4</td><td>R 80</td></tr><tr><td>Noodles</td><td>12</td><td>R 240</td></tr></table><p>${para}</p>`,
}

;(async () => {
  const b = await connect()
  let page, ids = []
  const check = (cond, msg) => { if (!cond) throw new Error(msg) }
  const ok = (msg) => console.log('  ok  ' + msg)
  const jmap = (calls) => page.evaluate((calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses), calls)
  const shot = (name) => process.env.OS_E2E_SHOTS && page.screenshot({ path: path.join(process.env.OS_E2E_SHOTS, name + '.png') })
  try {
    page = await b.open({ width: 390, height: 844 })
    page.setDefaultTimeout(10000)
    const outside = []
    page.on('request', (r) => r.url().startsWith('https://example.com/') && outside.push(r.url()))
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    const me = await page.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.mail?.address || x.user.email))
    const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
    const inbox = boxes.list.find((m) => m.role === 'inbox').id
    const run = Date.now().toString(36)
    const create = Object.fromEntries(Object.entries(MAIL).map(([name, html]) => [name, {
      mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Power Co', email: me }], to: [{ email: me }],
      subject: `${name} ${run}`, receivedAt: new Date().toISOString(), bodyValues: { h: { value: html } }, htmlBody: [{ partId: 'h', type: 'text/html' }],
    }]))
    const [[, set]] = await jmap([['Email/set', { create }, '0']])
    ids = Object.values(set.created || {}).map((e) => e.id)
    check(ids.length === Object.keys(MAIL).length, 'the messages could not be made: ' + JSON.stringify(set.notCreated))

    const open = async (name) => {
      if (await page.$('.mail.reading')) await page.keyboard.press('Escape')
      else await page.goto(BASE + '/mail')
      await page.waitForSelector('.mail:not(.reading)')
      await page.click(`.mrow:has-text("${name} ${run}")`)
      await page.waitForFunction((s) => document.querySelector('.read-scroll h1')?.textContent === s && document.querySelector('.msg iframe')?.contentDocument?.body?.textContent.trim(), `${name} ${run}`)
    }
    // How the message shows: its scale, whether it scrolls sideways, the gap
    // between what it takes and what its card gives it, and its narrowest
    // paragraph on screen.
    const look = () => page.evaluate(() => {
      const f = document.querySelector('.msg iframe')
      const d = f.contentDocument
      const r = f.getBoundingClientRect()
      const box = f.parentElement.getBoundingClientRect()
      const scale = r.width / f.offsetWidth
      const long = [...d.querySelectorAll('p,li')].filter((e) => e.textContent.length > 60)
      return {
        scale, width: Math.round(r.width), over: d.documentElement.scrollWidth - d.documentElement.clientWidth, spare: Math.round(box.height - r.height),
        narrowest: Math.round(Math.min(...long.map((e) => e.getBoundingClientRect().width))), text: d.body.innerText, page: document.documentElement.scrollWidth,
      }
    })

    await open('Bill')
    let v = await look()
    await shot('bill-phone')
    check(v.scale < 0.65 && v.scale >= 0.45 && v.narrowest > 100 && v.over <= 0 && v.spare < 30 && v.page <= 390, 'the bill is not shown smaller and whole: ' + JSON.stringify({ ...v, text: '' }))
    ok(`a bill made for a wide window is shown at ${Math.round(v.scale * 100)}%, its text ${v.narrowest} px across in the layout`)
    const fills = (wide) => page.waitForFunction((wide) => {
      if (innerWidth !== wide) return false
      const f = document.querySelector('.msg iframe')
      return Math.abs(f.getBoundingClientRect().width - (f.parentElement.clientWidth - 32)) < 1
    }, wide)
    await page.setViewportSize({ width: 740, height: 390 })
    await fills(740)
    const turned = await look()
    check(turned.scale > 0.95, 'turned, with nearly the room it wants, it is still shown small: ' + JSON.stringify({ ...turned, text: '' }))
    await page.setViewportSize({ width: 390, height: 844 })
    await fills(390)
    check((await look()).scale === v.scale, 'turned back, it is not as before')
    ok('turning the phone fits it again')

    const reader = '.msg [aria-label="Reader view"]'
    const flip = (on) => page.evaluate(async ([sel, on]) => {
      const t = performance.now()
      document.querySelector(sel).click()
      while ((document.querySelector(sel).getAttribute('aria-pressed') === 'true') !== on) await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
      return performance.now() - t
    }, [reader, on])
    const times = []
    for (let i = 0; i < 5; i++) times.push(await flip(true), await flip(false))
    const slowest = Math.max(...times)
    check(slowest < 100, `switching took ${slowest.toFixed(0)} ms`)
    await flip(true)
    v = await look()
    await shot('bill-reader')
    check(v.scale === 1 && v.narrowest >= 260 && v.over <= 0, 'reader view does not use the width: ' + JSON.stringify({ ...v, text: '' }))
    for (const s of ['Your Electricity Account: 9348280512_934449257404', 'Dear Customer', para, 'Amount due R 1 234.50', 'Pay now', 'POWER CO']) check(v.text.includes(s), `reader view lost "${s}": ${v.text}`)
    check(!/PREHEADER|COUNTER/.test(v.text) && !/\n\s*\n\s*\n\s*\n/.test(v.text), 'reader view shows hidden lines or empty space: ' + v.text)
    check(await page.evaluate(() => {
      const d = document.querySelector('.msg iframe').contentDocument
      return d.querySelector('a[href="https://example.com/pay"]')?.textContent.trim() === 'Pay now' && !d.querySelector('table') && [...d.querySelectorAll('b')].every((e) => e.textContent.length < 80) && !document.querySelector('.msg-note')
    }), 'reader view kept the columns or a bold paragraph, or lost the link')
    ok(`reader view: the text at full size and width, links kept, hidden lines gone; switched in ${slowest.toFixed(0)} ms at most`)
    await flip(false)
    check((await look()).scale < 0.65 && (await page.$('.msg-note')), 'the message did not come back as it was')
    ok('and back to the message as it was sent')

    await open('Fits')
    v = await look()
    check(v.scale === 1 && v.over <= 0, 'a message that fits was changed: ' + JSON.stringify({ ...v, text: '' }))
    ok('a message that fits stays at full size, a long link in it broken')
    await open('Fixed')
    v = await look()
    check(v.scale < 0.6 && v.over <= 0 && v.spare < 30, 'a 600 px message is not shown whole: ' + JSON.stringify({ ...v, text: '' }))
    ok(`a message of a fixed 600 px is shown whole, at ${Math.round(v.scale * 100)}%`)
    await open('Wide')
    v = await look()
    check(Math.abs(v.scale - 0.4) < 0.01 && v.over > 0 && v.page <= 390, 'a very wide table: ' + JSON.stringify({ ...v, text: '' }))
    ok('a very wide table stops at 40% and scrolls')
    await open('Invoice')
    await flip(true)
    v = await look()
    await shot('invoice-reader')
    check(await page.evaluate(() => document.querySelector('.msg iframe').contentDocument.querySelectorAll('table tr').length === 3), 'reader view took a table of figures apart: ' + v.text)
    ok('reader view keeps a table of figures')

    await page.setViewportSize({ width: 1440, height: 900 })
    await open('Bill')
    v = await look()
    await shot('bill-desktop')
    check(v.scale === 1, 'the bill is changed on a wide screen')
    ok('on a wide screen the bill is as it was sent')
    check(!outside.length, 'pictures were fetched from the web: ' + outside[0])
    ok('nothing was fetched from the web')
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 12).join('\n'))
    try { await shot('failed') } catch {}
    process.exitCode = 1
  } finally {
    if (ids.length) await jmap([['Email/set', { destroy: ids }, '0']]).catch(() => {})
    await b.close()
  }
})()
