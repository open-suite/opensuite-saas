// A long exchange stays readable on a phone: a message quoting twenty earlier
// ones, each inside the last with the indent Gmail, Apple Mail or Outlook on
// the web writes, is shown and quoted in a reply with its deepest text nearly as
// wide as the first, the outer quotes still indented, and nothing sideways.
// Puts three messages in the inbox and removes them.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-deep-quotes.cjs
//
// OS_E2E_SHOTS=<dir> saves screenshots.
const path = require('path')
const { connect, login, BASE } = require('./browser.cjs')

const DEPTH = 20
const LOOKS = {
  Gmail: 'class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"',
  Apple: 'type="cite" style="margin:0 0 0 40px"',
  Outlook: 'style="margin-top:0;margin-bottom:0;padding-left:5px;border-left:3px solid #000;margin-left:5px;margin-right:5px"',
}
const nested = (attrs) => {
  let html = ''
  for (let i = DEPTH; i > 0; i--) html = `<div>On day ${DEPTH - i}, someone wrote:</div><blockquote ${attrs}><p class="t">Reply ${i}: the delivery arrives on Thursday morning, please have somebody at the gate to sign.</p>${html}</blockquote>`
  return `<div><p>Thanks, that works for us.</p>${html}</div>`
}

;(async () => {
  const b = await connect()
  let page, ids = []
  const jmap = (calls) => page.evaluate((calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses), calls)
  try {
    page = await b.open({ width: 390, height: 844 })
    page.setDefaultTimeout(10000)
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    const me = await page.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.mail?.address || x.user.email))
    const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
    const inbox = boxes.list.find((m) => m.role === 'inbox').id
    const run = Date.now().toString(36)
    const create = Object.fromEntries(Object.entries(LOOKS).map(([name, attrs]) => [name, {
      mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'Long Thread', email: me }], to: [{ email: me }],
      subject: `${name} quotes ${run}`, receivedAt: new Date().toISOString(),
      bodyValues: { h: { value: nested(attrs) } }, htmlBody: [{ partId: 'h', type: 'text/html' }],
    }]))
    const [[, set]] = await jmap([['Email/set', { create }, '0']])
    ids = Object.values(set.created || {}).map((e) => e.id)
    if (ids.length !== 3) throw new Error('the messages could not be put in the inbox: ' + JSON.stringify(set.notCreated))

    // The widths of the quoted paragraphs, outermost first, in the message
    // being read or in the reply being written.
    const measure = (reply) => page.evaluate((reply) => {
      const root = reply ? document.querySelector('.compose-body') : document.querySelector('.msg iframe').contentDocument.body
      const quoted = [...root.querySelectorAll('blockquote p')].filter((p) => p.textContent.startsWith('Reply '))
      const box = reply ? root : root.ownerDocument.documentElement
      return { widths: quoted.map((p) => Math.round(p.getBoundingClientRect().width)), over: box.scrollWidth - box.clientWidth }
    }, reply)
    const judge = (what, { widths, over }) => {
      const first = widths[0], last = widths.at(-1)
      if (widths.length !== DEPTH) throw new Error(`${what}: ${widths.length} of ${DEPTH} quotes are there`)
      if (last < 200) throw new Error(`${what}: the deepest text is ${last} px wide, the first ${first} px`)
      if (!(widths[1] < first)) throw new Error(`${what}: the outer quotes are no longer indented`)
      if (over > 0) throw new Error(`${what}: ${over} px wider than its box`)
      console.log(`  ok  ${what}: the first quote is ${first} px wide, the twentieth ${last} px`)
    }
    const shot = (name) => process.env.OS_E2E_SHOTS && page.screenshot({ path: path.join(process.env.OS_E2E_SHOTS, name + '.png') })

    for (const name of Object.keys(LOOKS)) {
      const subject = `${name} quotes ${run}`
      if (await page.$('.mail.reading')) await page.keyboard.press('Escape')
      else await page.goto(BASE + '/mail')
      await page.waitForSelector('.mail:not(.reading)')
      await page.click(`.mrow:has-text("${subject}")`)
      await page.waitForFunction((s) => document.querySelector('.read-scroll h1')?.textContent === s && document.querySelector('.msg iframe')?.contentDocument?.querySelector('blockquote'), subject)
      judge(name + ', read', await measure(false))
      await shot('quotes-' + name)
      await page.click('.read-bar [aria-label="Reply (r)"]')
      await page.waitForSelector('.compose .compose-body blockquote')
      judge(name + ', in a reply', await measure(true))
      await page.click('.compose [aria-label="Discard"]')
      await page.waitForSelector('.compose', { state: 'detached' })
    }
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 8).join('\n'))
    process.exitCode = 1
  } finally {
    if (ids.length) await jmap([['Email/set', { destroy: ids }, '0']]).catch(() => {})
    await b.close()
  }
})()
