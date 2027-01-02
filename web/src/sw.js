// Open Suite service worker: keeps the app shell and every build asset on the
// device, so a return visit starts from local disk with no network on the
// critical path. Data is never cached here; the app keeps its own local copy.
//
// Updates (see lib/update.js). Every build writes a different sw.js, so the
// browser's update check finds a new build. The new worker fetches the whole
// build and asks to take over at once. Open pages offer to switch as soon as
// it is installed, and any page opened or reloaded after that starts on the
// new build, even while the browser still holds the old worker in charge
// (Chrome waits until the old one has no work in flight, which with an open
// PDF viewer or event stream was minutes). A page still running the build
// before keeps working: the previous build's files stay on the device until
// the next one arrives (the server deletes them on deploy), so it can still
// load a chunk it has not used yet.
const VERSION = '__VERSION__'
const REQUIRED = '__REQUIRED__' === 'true' // the operator built it with OS_UPDATE_REQUIRED=1
const CACHE = 'opensuite-' + VERSION
const ASSETS = "__ASSETS__"
const SHELL = '/?shell'
// Which build was in charge before this one, so its files are kept, and
// which one is installed and waiting.
const META = 'opensuite-meta'
const ACTIVE = '/active'
const WAITING = '/waiting'

// The whole build is fetched at low priority: on a slow line its megabytes
// must not hold up the mail, documents and attachments being opened meanwhile.
// Files that did not change come from the browser's HTTP cache (they are
// served as immutable), so an update downloads only what changed.
async function keepAll(c) {
  await Promise.all([SHELL, ...ASSETS].map(async (url) => {
    const res = await fetch(new Request(url, { priority: 'low', credentials: 'same-origin' }))
    if (!res.ok) throw new Error(url + ': ' + res.status)
    await c.put(url, res)
  }))
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(keepAll)
      // A half-fetched build is never left behind to be mistaken for one.
      .catch((err) => caches.delete(CACHE).then(() => { throw err }))
      .then(() => caches.open(META))
      .then((meta) => meta.put(WAITING, new Response(CACHE)))
      .then(() => self.skipWaiting()),
  )
})

async function activate() {
  const meta = await caches.open(META)
  const prev = await (await meta.match(ACTIVE))?.text()
  const keys = await caches.keys()
  await Promise.all(keys.filter((k) => k.startsWith('opensuite-') && k !== META && k !== CACHE && k !== prev).map((k) => caches.delete(k)))
  if (prev !== CACHE) await meta.put(ACTIVE, new Response(CACHE))
  await self.clients.claim()
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage(hello())
}

self.addEventListener('activate', (e) => e.waitUntil(activate()))

const hello = () => ({ type: 'os-version', version: VERSION, required: REQUIRED })

// A page asks which build is in charge when it starts and when it comes back
// to the front (a message sent while it was frozen may never have arrived).
self.addEventListener('message', (e) => {
  if (e.data === 'os-version') e.source?.postMessage(hello())
})

// shell is the page every navigation gets: this build's, or, while a newer
// build is installed but not yet in charge, that one's (its files are found
// by the fallback below), so a page opened or reloaded then starts on it.
async function shell() {
  if (self.registration.waiting) {
    const next = await (await (await caches.open(META)).match(WAITING))?.text()
    const hit = next && next !== CACHE && await caches.match(SHELL, { cacheName: next })
    if (hit) return hit
  }
  return caches.match(SHELL, { cacheName: CACHE })
}

// Push notifications (server/push.go). Each message is one of chat, call or
// mail, and carries a tag: one notification per conversation, room or call,
// so a second message replaces the first (its lines gathered underneath).
// Nothing shows while the app is on screen and in use: the person is
// already looking at it. Safari takes a subscription away after a few
// messages that show nothing, so there every message shows.
const webkit = /Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Android/.test(navigator.userAgent)

async function inUse() {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return wins.some((c) => c.focused && c.visibilityState === 'visible')
}

async function showPush(m) {
  const reg = self.registration
  const open = await reg.getNotifications({ tag: m.tag })
  if (m.close) {
    // A call answered or declined, here or on another device. Closed if it
    // is showing; told quietly otherwise, as a push must show something.
    for (const n of open) n.close()
    if (webkit || (open.length && !(await inUse()))) {
      await reg.showNotification(m.title || 'Call', { tag: m.tag, body: m.body || '', silent: true, icon: '/icon-192.png', badge: '/badge.png', data: { url: m.url || '/chat' } })
    }
    return
  }
  // A call rings even over the app: a chat message about it is easy to miss.
  if (m.kind !== 'call' && !webkit && (await inUse())) return
  const data = { url: m.url || '/', kind: m.kind, lines: [] }
  let body = m.body || ''
  if (m.kind === 'chat') {
    // The conversation's last few messages, newest last.
    data.lines = [...(open[0]?.data?.lines || []), body].slice(-4)
    body = data.lines.join('\n')
  }
  const opts = { tag: m.tag, body, data, icon: '/icon-192.png', badge: '/badge.png', timestamp: m.ts || Date.now(), renotify: true }
  if (m.ring) {
    Object.assign(opts, { requireInteraction: true, vibrate: [400, 200, 400, 200, 400, 200, 400], actions: [{ action: 'join', title: 'Join' }, { action: 'decline', title: 'Decline' }] })
  }
  await reg.showNotification(m.title, opts)
}

self.addEventListener('push', (e) => {
  let m
  try {
    m = e.data.json()
  } catch {
    return
  }
  e.waitUntil(showPush(m))
})

// A click (or Join) opens the app where the notification points: an open
// window is brought forward and moves there itself, without a reload.
async function openApp(url) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const win = wins.find((c) => c.focused) || wins.find((c) => c.visibilityState === 'visible') || wins[0]
  if (win) {
    await win.focus().catch(() => {})
    win.postMessage({ type: 'os-open', url })
    return
  }
  await self.clients.openWindow(url)
}

self.addEventListener('notificationclick', (e) => {
  const n = e.notification
  const url = n.data?.url || '/'
  n.close()
  if (e.action === 'decline') {
    const code = url.split('/meet/')[1]
    e.waitUntil(code ? fetch(`/api/push/calls/${encodeURIComponent(code)}/decline`, { method: 'POST', credentials: 'same-origin' }).catch(() => {}) : Promise.resolve())
    return
  }
  e.waitUntil(openApp(url))
})

// The browser renewed the subscription: the server moves the device's
// choices to the new one.
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    const old = e.oldSubscription
    const sub = e.newSubscription || (old && await self.registration.pushManager.subscribe(old.options))
    if (!sub) return
    await fetch('/api/push/subscribe', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), replaces: old?.endpoint || '' }),
    })
  })().catch(() => {}))
})

// Another app shared something with the installed web app: kept until the
// share page (lib/share.js) has asked where it goes.
async function keepShared(req) {
  const form = await req.formData()
  const files = form.getAll('files').filter((f) => f instanceof File)
  await caches.delete('os-shared')
  const c = await caches.open('os-shared')
  await Promise.all(files.map((f, i) => c.put('/file/' + i, new Response(f))))
  const field = (k) => form.get(k) || ''
  await c.put('/meta', new Response(JSON.stringify({ title: field('title'), text: field('text'), url: field('url'), files: files.map((f) => ({ name: f.name, type: f.type })) })))
}

const passthrough =/^\/(api|_matrix|lk|\.well-known)\//

self.addEventListener('fetch', (e) => {
  const req = e.request
  const url = new URL(req.url)
  if (req.method === 'POST' && req.mode === 'navigate' && url.origin === location.origin && url.pathname === '/share') {
    e.respondWith(keepShared(req).then(() => Response.redirect('/share', 303)))
    return
  }
  if (req.method !== 'GET') return
  if (url.origin !== location.origin || passthrough.test(url.pathname)) return
  if (req.mode === 'navigate') {
    e.respondWith(shell().then((hit) => hit || fetch(req)))
    return
  }
  if (url.pathname.startsWith('/assets/') || url.pathname === '/icon.svg') {
    // A page of the previous build finds its files in that build's cache.
    e.respondWith(caches.match(req, { cacheName: CACHE }).then((hit) => hit || caches.match(req)).then((hit) => hit || fetch(req)))
  }
})
