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

const passthrough =/^\/(api|_matrix|lk|\.well-known)\//

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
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
