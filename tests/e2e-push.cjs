// End-to-end check of push notifications (AGENTS.md, "Push notifications").
// Two people: the receiver (OS_E2E_USER) turns notifications on in Account →
// Notifications, and the sender (OS_E2E_SENDER) writes to them and calls
// them. The receiver's app is closed (its tab elsewhere) or in use, as each
// step needs.
//
//   OS_BASE=http://push.localhost:8620 OS_E2E_USER=... OS_E2E_PASS=... \
//   OS_E2E_SENDER=... OS_E2E_SENDER_PASS=... \
//   OS_E2E_PUSH_SERVICE=http://127.0.0.1:9911 node tests/e2e-push.cjs
//
// The push service. A browser subscribes with its maker's push service
// (Chrome: Google's), which only reaches a server on a public address, and
// the test browser's connection to it comes and goes (chrome://gcm-internals,
// "Connection Client Created": it was false for a whole afternoon on
// 2026-12-10). Against a real installation (the demo) the real service is
// used; the checks of what the server sent then only wait. With
// OS_E2E_PUSH_SERVICE (local runs) the check plays the push service: the
// receiver's page is given a subscription whose endpoint is this process
// (the server accepts it when started with the same OS_PUSH_TEST_SERVICE),
// every message the server sends is checked (VAPID signature by the
// server's key) and decrypted here (RFC 8291, written apart from the
// server's code), then handed to the receiver's service worker as the
// browser's push service would (DevTools' ServiceWorker.deliverPushMessage).
// Everything else is the real thing: the chat engine's push rules and its
// calls to the gateway, the mail engine's change feed, the encryption, the
// service worker's decisions and the app's routing.
//
// Push needs the browser's own profile (a throwaway one cannot subscribe),
// so the receiver signs in there, in a background tab; the sender uses a
// throwaway one. Permission is granted through DevTools, so no prompt is
// shown; the check makes sure the page asks for nothing on load. DevTools
// cannot click a notification, so a click is the service worker being
// handed the event the browser would give it.
//
// Steps (OS_E2E_STEPS, default all):
//   subscribe  the three switches subscribe this device; the server lists it.
//   mail       app closed: a mail shows (sender, subject, a tag per
//              conversation); a click opens that conversation in the app.
//   chat       app closed: a message shows (sender, text); a second one in
//              the conversation joins it under the same tag; a click opens
//              the conversation.
//   group      app closed: the sender starts a new group with the receiver
//              (an invitation nobody has accepted); its first message shows,
//              titled with the group.
//   mute      a muted conversation sends nothing; unmuted, it does again.
//   call       the sender's Meet button rings ("<sender> is calling", Join
//              and Decline, kept until acted on); a click opens the call,
//              and joining stops the ringing; Decline stops it too.
//   focus      app in use: nothing shows.
// Turns the switches off again at the end.
const crypto = require('crypto')
const http = require('http')
const { connect, login, collect, BASE, fakeMedia } = require('./browser.cjs')

const USER = process.env.OS_E2E_USER
const PASS = process.env.OS_E2E_PASS
const SENDER = process.env.OS_E2E_SENDER
const SENDER_PASS = process.env.OS_E2E_SENDER_PASS
if (!USER || !PASS || !SENDER || !SENDER_PASS) throw new Error('set OS_E2E_USER, OS_E2E_PASS, OS_E2E_SENDER and OS_E2E_SENDER_PASS')
const SERVICE = (process.env.OS_E2E_PUSH_SERVICE || '').replace(/\/$/, '')
const STEPS = (process.env.OS_E2E_STEPS || 'subscribe mail chat group mute call focus').split(/[\s,]+/)
const RUN = Date.now().toString(36)
const WAIT = 30000

let failed = 0
let passed = 0
const ok = (msg) => { passed++; console.log('  ok  ' + msg) }
const fail = (msg) => { failed++; console.log('FAIL  ' + msg) }
const check = (cond, msg, detail) => (cond ? ok(msg) : fail(msg + (detail === undefined ? '' : ' (' + JSON.stringify(detail) + ')')))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const b64u = (buf) => Buffer.from(buf).toString('base64url')

// --- the stand-in push service ---------------------------------------------

const device = crypto.createECDH('prime256v1')
device.generateKeys()
const auth = crypto.randomBytes(16)
const received = [] // every message the server sent, decrypted
let deliver = async () => {}
let serverKey = ''

function vapidOK(header) {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(header || '')
  if (!m || m[2] !== serverKey) return false
  const [head, body, sig] = m[1].split('.')
  const raw = Buffer.from(serverKey, 'base64url')
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' })
  const claims = JSON.parse(Buffer.from(body, 'base64url'))
  return claims.exp > Date.now() / 1000 && crypto.verify('sha256', Buffer.from(head + '.' + body), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))
}

function decrypt(body) {
  const salt = body.subarray(0, 16)
  const idlen = body[20]
  const asPublic = body.subarray(21, 21 + idlen)
  const shared = device.computeSecret(asPublic)
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), device.getPublicKey(), asPublic]), 32))
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const data = body.subarray(21 + idlen)
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce)
  d.setAuthTag(data.subarray(data.length - 16))
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()])
  if (plain[plain.length - 1] !== 2) throw new Error('no last-record delimiter')
  return plain.subarray(0, plain.length - 1).toString()
}

function startService() {
  const { port, hostname } = new URL(SERVICE)
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      try {
        if (!vapidOK(req.headers.authorization)) throw new Error('bad VAPID header')
        if (req.headers['content-encoding'] !== 'aes128gcm' || !req.headers.ttl) throw new Error('bad headers')
        const text = decrypt(Buffer.concat(chunks))
        received.push({ at: Date.now(), msg: JSON.parse(text), topic: req.headers.topic, urgency: req.headers.urgency })
        res.writeHead(201).end()
        await deliver(text)
      } catch (e) {
        fail('push service: ' + e.message)
        res.writeHead(400).end()
      }
    })
  })
  return new Promise((r) => srv.listen(Number(port), hostname, () => r(srv)))
}

// In the receiver's page: the subscription is the stand-in's.
function fakeSubscription({ endpoint, p256dh, auth }) {
  const sub = {
    endpoint, options: { userVisibleOnly: true },
    toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
    unsubscribe: async () => { localStorage.removeItem('e2e-push-sub'); return true },
  }
  PushManager.prototype.subscribe = async () => { localStorage.setItem('e2e-push-sub', '1'); return sub }
  PushManager.prototype.getSubscription = async () => (localStorage.getItem('e2e-push-sub') ? sub : null)
}

// --- the check -------------------------------------------------------------

;(async () => {
  const service = SERVICE ? await startService() : null
  const b = await connect()
  const problems = []
  let R, S
  try {
    R = await b.open({ persistent: true })
    collect(R, 'receiver', problems)
    await b.cdp.send('Browser.grantPermissions', { origin: BASE, permissions: ['notifications'] })
    await R.addInitScript(() => {
      window.__asked = 0
      if (window.Notification) {
        const real = Notification.requestPermission.bind(Notification)
        Notification.requestPermission = (...a) => { window.__asked++; return real(...a) }
      }
    })
    if (SERVICE) {
      await R.addInitScript(fakeSubscription, { endpoint: `${SERVICE}/e2e-${RUN}`, p256dh: b64u(device.getPublicKey()), auth: b64u(auth) })
      // Messages reach the service worker as from the browser's push service.
      const cdp = await R.context().newCDPSession(R)
      const regs = new Map()
      cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
        for (const r of registrations) if (!r.isDeleted) regs.set(r.scopeURL, r.registrationId)
      })
      await cdp.send('ServiceWorker.enable')
      deliver = async (data) => {
        const registrationId = regs.get(BASE + '/')
        if (!registrationId) throw new Error('no service worker registration to deliver to')
        await cdp.send('ServiceWorker.deliverPushMessage', { origin: BASE, registrationId, data })
      }
    }
    await login(R, USER, PASS)
    S = await b.open({})
    collect(S, 'sender', problems)
    await S.addInitScript(fakeMedia)
    await login(S, SENDER, SENDER_PASS)
    const boot = (p) => p.evaluate(() => fetch('/api/boot').then((r) => r.json()))
    const me = await boot(R)
    const them = await boot(S)
    serverKey = (await R.evaluate(() => fetch('/api/push').then((r) => r.json()))).key
    ok(`receiver ${me.user.email}, sender ${them.user.email}` + (SERVICE ? ', push service stand-in at ' + SERVICE : ''))

    // The receiver's notifications, read in the service worker itself, so
    // the app need not be open.
    const worker = () => R.context().serviceWorkers().find((w) => w.url().startsWith(BASE + '/sw.js'))
    const inWorker = async (fn, arg) => {
      for (let i = 0; i < 40; i++) {
        const w = worker()
        if (w) {
          try {
            return await w.evaluate(fn, arg)
          } catch (e) {
            if (!/closed|destroyed|Target/i.test(e.message)) throw e
          }
        }
        await sleep(250)
      }
      throw new Error('the service worker is not running')
    }
    const notes = () => inWorker(async () => (await self.registration.getNotifications()).map((n) => ({
      title: n.title, body: n.body, tag: n.tag, url: n.data?.url, actions: n.actions.map((a) => a.action), sticky: n.requireInteraction,
    })))
    const until = async (find, ms = WAIT) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) {
        const hit = (await notes().catch(() => [])).find(find)
        if (hit) return hit
      }
      return null
    }
    // What the server sent (from the `from`th message on). Only the stand-in
    // sees it; with a real push service this waits and answers `true`.
    const sentTo = async (find, from = 0, ms = WAIT) => {
      if (!SERVICE) {
        await sleep(10000)
        return true
      }
      for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
        const hit = received.slice(from).find((r) => find(r.msg))
        if (hit) return hit
      }
      return null
    }
    const clearNotes = () => inWorker(async () => (await self.registration.getNotifications()).forEach((n) => n.close()))
    // A click: the service worker gets the event the browser would give it.
    const click = (tag, action = '') => inWorker(async ({ tag, action }) => {
      const [n] = await self.registration.getNotifications({ tag })
      if (!n) return false
      try {
        self.dispatchEvent(new NotificationEvent('notificationclick', { notification: n, action }))
      } catch {} // waitUntil refuses a synthetic event; the handler has run
      return true
    }, { tag, action })
    const closed = () => R.goto('about:blank')
    const inApp = async (path = '/') => {
      await R.goto(BASE + path)
      await R.waitForSelector('.rail')
    }
    const sendMail = (subject) => S.evaluate(({ to, subject }) => fetch('/api/v1/mail/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: [to], subject, text: 'Sent by tests/e2e-push.cjs.' }),
    }).then((r) => r.status), { to: me.user.email, subject })
    const chatPath = '/chat/' + encodeURIComponent(me.chat.userId)
    const say = async (text) => {
      if (!S.url().includes('/chat/')) {
        await S.goto(BASE + chatPath)
        await S.waitForSelector('.composer textarea')
      }
      await S.fill('.composer textarea', text)
      await S.press('.composer textarea', 'Enter')
      await S.waitForFunction((t) => [...document.querySelectorAll('.bubble-row:not(.pending) .text')].some((e) => e.textContent === t), text)
    }

    if (STEPS.includes('subscribe')) {
      await inApp('/account')
      await R.waitForSelector('input[name=notify-chat]:not([disabled])')
      check(await R.evaluate(() => window.__asked) === 0, 'nothing asks for permission when the page loads')
      for (const k of ['chat', 'calls', 'mail']) {
        if (await R.isChecked(`input[name=notify-${k}]`)) continue
        await R.click(`input[name=notify-${k}]`)
        await R.waitForFunction((k) => { const i = document.querySelector(`input[name=notify-${k}]`); return i.checked && !i.disabled }, k, { timeout: 15000 })
      }
      const devs = (await R.evaluate(() => fetch('/api/push').then((r) => r.json()))).devices
      check(devs.some((d) => d.chat && d.calls && d.mail), 'the switches subscribed this device for chat, calls and mail', devs)
      await R.reload()
      await R.waitForSelector('input[name=notify-mail]:not([disabled])')
      check(await R.evaluate(() => ['chat', 'calls', 'mail'].every((k) => document.querySelector(`input[name=notify-${k}]`).checked)), 'the switches read back as on after a reload')
    }

    if (STEPS.includes('mail')) {
      await inApp('/account')
      await clearNotes()
      await closed()
      const subject = 'Push check ' + RUN
      check(await sendMail(subject) === 200, 'the sender sent a mail')
      const n = await until((n) => n.body === subject)
      check(n && n.title === them.user.name && n.tag.startsWith('mail:') && n.url?.startsWith('/mail?open='), 'app closed: the mail shows with its sender and subject', n)
      if (n) {
        await inApp('/')
        await click(n.tag)
        await R.waitForFunction((s) => location.pathname === '/mail' && document.querySelector('.reading, .read, main')?.textContent.includes(s), subject, { timeout: 10000 }).catch(() => {})
        check(await R.evaluate((s) => location.pathname === '/mail' && document.body.textContent.includes(s), subject), 'a click opens the conversation in the app')
      }
    }

    let room = null
    if (STEPS.includes('chat')) {
      await inApp('/')
      await clearNotes()
      await closed()
      const first = 'Lunch at one? ' + RUN
      await say(first)
      const n = await until((n) => n.tag.startsWith('chat:') && n.body.includes(first))
      check(n && n.title === them.user.name && n.body === first, 'app closed: the chat message shows with its sender and text', n)
      const second = 'Or two. ' + RUN
      await say(second)
      const n2 = await until((n) => n.body.includes(second))
      const all = await notes()
      check(n2 && n2.tag === n?.tag && n2.body === first + '\n' + second && all.filter((x) => x.tag === n2.tag).length === 1, 'a second message joins the first under the same tag', n2)
      check(!received.some((r) => r.msg.kind === 'chat' && r.msg.title === me.user.name), 'nothing was sent about anyone\'s own messages')
      if (n) {
        room = decodeURIComponent(n.tag.slice('chat:'.length))
        await inApp('/')
        await click(n.tag)
        await R.waitForFunction((p) => location.pathname === p, '/chat/' + encodeURIComponent(room), { timeout: 10000 }).catch(() => {})
        check(await R.evaluate(() => decodeURIComponent(location.pathname)) === '/chat/' + room, 'a click opens the conversation', await R.evaluate(() => location.pathname))
      }
    }

    if (STEPS.includes('group')) {
      // A new conversation arrives as an invitation, which nobody accepts
      // while the app is closed; the server accepts it, as the app would.
      await clearNotes()
      await closed()
      const name = 'Push group ' + RUN
      const text = 'Welcome to the group ' + RUN
      const sent = await S.evaluate(async ({ name, text, who }) => {
        const { token } = await fetch('/api/chat/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json())
        const mx = (method, path, body) => fetch('/_matrix/client/v3' + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.json())
        const { room_id: id } = await mx('POST', '/createRoom', { preset: 'private_chat', name, invite: [who] })
        await mx('PUT', `/rooms/${encodeURIComponent(id)}/send/m.room.message/e2e${Date.now()}`, { msgtype: 'm.text', body: text })
        return id
      }, { name, text, who: me.chat.userId })
      const n = await until((n) => n.body.includes(text))
      check(n && n.title === name && n.body === them.user.name + ': ' + text && n.tag === 'chat:' + sent, 'app closed: the first message of a new group shows, titled with the group', n)
    }

    if (STEPS.includes('mute') && room) {
      await inApp('/chat/' + encodeURIComponent(room))
      await R.click('.chat-head [aria-label=More]')
      await R.click('text=Mute notifications')
      await R.waitForSelector(`.conv[href="/chat/${encodeURIComponent(room)}"] [aria-label="Notifications off"]`)
      await sleep(1500) // the push rule reaches the engine
      await clearNotes()
      await closed()
      const quiet = 'Muted message ' + RUN
      await say(quiet)
      await sleep(8000)
      check(!received.some((r) => r.msg.body?.includes(quiet)) && !(await notes()).some((n) => n.body.includes(quiet)), 'a muted conversation sends nothing')
      await inApp('/chat/' + encodeURIComponent(room))
      await R.click('.chat-head [aria-label=More]')
      await R.click('text=Turn notifications on')
      await sleep(1500)
      await closed()
      const loud = 'Unmuted message ' + RUN
      await say(loud)
      check(!!(await until((n) => n.body.includes(loud))), 'unmuted, it shows again')
    }

    if (STEPS.includes('call')) {
      await inApp('/')
      await clearNotes()
      await closed()
      if (!S.url().includes('/chat/')) { await S.goto(BASE + chatPath); await S.waitForSelector('.composer textarea') }
      await S.click('.chat-head button:has-text("Meet")')
      await S.waitForURL(/\/meet\//)
      const code = S.url().split('/meet/')[1]
      const ring = await until((n) => n.tag.startsWith('call:'))
      check(ring && ring.title === them.user.name + ' is calling' && ring.sticky && ring.actions.join() === 'join,decline' && ring.url === '/meet/' + code, 'the Meet button rings: who is calling, Join and Decline, kept until acted on', ring)
      if (ring) {
        await inApp('/')
        await click(ring.tag)
        await R.waitForFunction((p) => location.pathname === p, '/meet/' + code, { timeout: 10000 }).catch(() => {})
        check(await R.evaluate(() => location.pathname) === '/meet/' + code, 'a click opens the call')
        const stop = await sentTo((m) => m.kind === 'call' && m.close)
        await sleep(1000)
        check(stop && !(await notes()).some((n) => n.tag === ring.tag && n.sticky), 'joining the call stops the ringing', stop?.msg)
      }
      // Calling again, and declining.
      await S.goto(BASE + chatPath)
      await S.waitForSelector('.composer textarea')
      await inApp('/')
      await closed()
      const before = received.length
      await S.click('.chat-head button:has-text("Meet")')
      const again = await until((n) => n.tag.startsWith('call:') && n.sticky)
      if (again) {
        await inApp('/')
        await click(again.tag, 'decline')
        const stop = await sentTo((m) => m.kind === 'call' && m.close, before)
        check(stop && (!SERVICE || stop.msg.body === 'Declined on another device') && !(await notes()).some((n) => n.sticky), 'Decline stops the ringing on every device', stop?.msg)
      } else fail('the second call did not ring')
    }

    if (STEPS.includes('focus')) {
      // The test tab counts as on screen and in use (DevTools emulates focus).
      await inApp('/')
      await clearNotes()
      const before = received.length
      const subject = 'While looking ' + RUN
      await sendMail(subject)
      const msg = await sentTo((m) => m.body === subject, before)
      await sleep(1500)
      check(msg && !(await notes()).some((n) => n.body === subject), 'with the app in use, nothing shows' + (SERVICE ? ' (the message was sent)' : ''), msg?.msg)
    }
  } catch (e) {
    fail(e.stack || String(e))
  } finally {
    // Leave the device as it was: notifications off.
    if (R && STEPS.includes('subscribe')) {
      try {
        await R.goto(BASE + '/account')
        await R.waitForSelector('input[name=notify-mail]:not([disabled])')
        for (const k of ['chat', 'calls', 'mail']) {
          if (!(await R.isChecked(`input[name=notify-${k}]`))) continue
          await R.click(`input[name=notify-${k}]`)
          await R.waitForFunction((k) => { const i = document.querySelector(`input[name=notify-${k}]`); return !i.checked && !i.disabled }, k)
        }
        const devs = (await R.evaluate(() => fetch('/api/push').then((r) => r.json()))).devices
        check(devs.length === 0, 'with every switch off the device is removed', devs)
      } catch (e) {
        fail('turning notifications off: ' + e.message)
      }
    }
    await b.close()
    service?.close()
  }
  // A call with no video engine (a local run) fails to connect; that is not this check's business.
  const shown = problems.filter((p) => !/\/lk\/|livekit|meeting|WebSocket/i.test(p))
  for (const p of shown) console.log('  problem: ' + p)
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
