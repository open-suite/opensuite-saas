// End-to-end check of delivery status in Mail: a message that arrives says
// so, one the receiving side refuses raises a notice at once, is marked in
// Sent, explains why in the conversation (with the server's own reply one
// click away) and leaves a non-delivery message in the Inbox; one that is
// deferred says it is being retried.
//
//   OS_BASE=https://office.example OS_E2E_USER=ada OS_E2E_PASS=... \
//   OS_E2E_BOUNCE_TO=<address the relay refuses> [OS_E2E_DELAY_TO=<address it defers>] node tests/e2e-delivery.cjs
//
// On a development machine, run tests/fake-relay.cjs and start the app with
// OS_MAIL_RELAY=127.0.0.1:2525:relay:relay; it refuses reject@example.com
// and defers later@example.com. The signed-in organisation must be on a plan
// that mails other providers.
const { connect, login, collect, BASE } = require('./browser.cjs')

const USER = process.env.OS_E2E_USER
const PASS = process.env.OS_E2E_PASS
const BOUNCE = process.env.OS_E2E_BOUNCE_TO
const DELAY = process.env.OS_E2E_DELAY_TO
if (!USER || !PASS || !BOUNCE) throw new Error('set OS_E2E_USER, OS_E2E_PASS and OS_E2E_BOUNCE_TO')
const stamp = Date.now().toString(36)
const ok = (msg) => console.log('  ok  ' + msg)

async function send(page, to, subject) {
  await page.click('.mail-side >> text=Compose')
  await page.fill('#c-to', to)
  await page.fill('#c-subj', subject)
  await page.click('.compose-body')
  await page.keyboard.type('Checking delivery, ' + stamp + '.')
  await page.click('.compose >> text=Send')
  await page.waitForSelector('.compose', { state: 'detached', timeout: 10000 })
}

const openSent = async (page, subject) => {
  await page.click('.mail-side .folder:has-text("Sent")')
  await page.click(`.mrow:has-text("${subject}")`, { timeout: 15000 })
}

;(async () => {
  const b = await connect()
  const problems = []
  let A
  const started = new Date(Date.now() - 5000).toISOString().slice(0, 19)
  try {
    A = await b.open()
    collect(A, 'sender', problems)
    await login(A, USER, PASS)
    await A.goto(BASE + '/mail')
    await A.waitForSelector('.mail-side .folder')
    const me = await A.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((b) => b.mail.address))

    const fine = 'Arrives ' + stamp
    await send(A, me, fine)
    await openSent(A, fine)
    // Sent to oneself: the conversation holds the copy that arrived too, and
    // opens that one; the sent copy is the first.
    await A.locator('.msg .msg-head').first().click()
    await A.waitForSelector('.msg .dl-ok:has-text("Delivered")', { timeout: 20000 })
    ok('a delivered message says so in the conversation')

    const refused = 'Refused ' + stamp
    const t0 = Date.now()
    await send(A, BOUNCE, refused)
    const toast = A.locator('.toast-act', { hasText: 'Not delivered' })
    await toast.waitFor({ timeout: 30000 })
    ok(`the sender is told at once (${Date.now() - t0} ms after sending): "${(await toast.innerText()).replace(/\s+/g, ' ')}"`)
    await toast.locator('button', { hasText: 'Open' }).click()
    const row = A.locator('.dl-r.dl-failed', { hasText: BOUNCE.toLowerCase() })
    await row.waitFor({ timeout: 15000 })
    const why = await row.locator('.dl-why').first().innerText()
    if (!why.trim()) throw new Error('no reason for the failure')
    await row.locator('.dl-more').click()
    const reply = await row.locator('.dl-raw').innerText()
    if (!/^5\d\d /.test(reply)) throw new Error('server reply missing: ' + reply)
    ok(`the conversation explains it: "${why}", and shows the server's reply "${reply}"`)
    await openSent(A, refused)
    await A.waitForSelector(`.mrow:has-text("${refused}") .dl-mark`, { timeout: 15000 })
    ok('it is marked in Sent')
    await A.click('.mail-side .folder:has-text("Inbox")')
    await A.waitForSelector(`.mrow:has-text("Not delivered: ${refused}"), .mrow:has-text("Failed to deliver message")`, { timeout: 30000 })
    ok('a non-delivery message is in the Inbox')

    if (DELAY) {
      const later = 'Deferred ' + stamp
      await send(A, DELAY, later)
      await openSent(A, later)
      const wait = A.locator('.dl-r.dl-delayed', { hasText: 'Not delivered yet, retrying' })
      await wait.waitFor({ timeout: 30000 })
      ok(`a deferred message says it is being retried: "${(await wait.innerText()).replace(/\s+/g, ' ')}"`)
    }

    // Remove what the run made: its messages and the notices about them.
    await A.evaluate(async ({ stamp, started }) => {
      const call = (methodCalls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls }) }).then((r) => r.json())
      const res = await call([
        ['Email/query', { filter: { text: stamp } }, 'a'],
        ['Email/query', { filter: { operator: 'AND', conditions: [{ from: 'mailer-daemon' }, { after: started + 'Z' }] } }, 'b'],
      ])
      const ids = [...res.methodResponses[0][1].ids, ...res.methodResponses[1][1].ids]
      if (ids.length) await call([['Email/set', { destroy: ids }, 'c']])
    }, { stamp, started })
    ok('cleaned up')
    if (problems.length) throw new Error('problems during the run:\n' + problems.join('\n'))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 12).join('\n'))
    if (A) await A.screenshot({ path: require('path').join(require('os').tmpdir(), 'e2e-delivery.png') }).catch(() => {})
    process.exitCode = 1
  } finally {
    await b.close()
  }
})()
