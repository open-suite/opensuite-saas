// Updates of the app itself. The service worker (sw.js) keeps one build on
// the device and serves it with no network on the way, so a page runs the
// build it was loaded with until it is reloaded. This module finds out that
// a newer build is on the server and, once the service worker has it on the
// device, offers to switch to it (`update`, shown by Toasts in ui.jsx).
// Nothing reloads under the person; a page opened or reloaded after that
// point simply starts on the new build.
//
// Checking is the browser's own service-worker update check: one request for
// sw.js (a few KB, the build's whole file list, so any change to the build
// changes it). It runs when the page loads, when it comes back to the front
// (an installed app being resumed), when the network comes back, and every
// 30 minutes while it is on screen.
import { signal } from '@preact/signals'

// The build this page runs, written into index.html by vite.config.js (absent
// on the development server, which then never offers an update).
const mine = globalThis.document?.querySelector('meta[name=os-version]')?.content

// null, or { required, saving, stuck } once a newer build is on the device.
export const update = signal(null)

const CHECK_EVERY = 30 * 60e3
const CHECK_AFTER = 60e3 // at most one check a minute from coming back to the front
const SAVE_WAIT = 10e3

let reg = null
let checked = 0

function check() {
  if (!reg || Date.now() - checked < CHECK_AFTER) return
  checked = Date.now()
  reg.update().catch(() => {})
}

// The newest build on the device is the waiting worker's, else the active
// one's. A page asks it which build it has; the answer is an os-version
// message (a worker also sends one to every page when it takes over).
const newest = () => reg && (reg.waiting || reg.active)
function ask() {
  newest()?.postMessage('os-version')
}

// What a worker's os-version answer means to a page running the build
// `mine`. Only the newest worker speaks for what is on the device: a page
// that was started on a waiting build hears the older one in charge too.
// The newest build being the page's own is an answer as well: there is
// nothing to switch to. That happens when a deploy is rolled back
// (deploy/release.sh): the server offers the earlier build again, the browser
// takes it like any update, and a page still on that build must stop
// offering the one that was taken back.
export function verdict(mine, version, fromNewest) {
  if (!mine || !version || !fromNewest) return 'ignore'
  return version === mine ? 'current' : 'newer'
}

function heard(e) {
  const { version, required } = e.data
  const what = verdict(mine, version, e.source === newest())
  if (what === 'current' && update.value && !applying) update.value = null
  if (what !== 'newer') return
  update.value = { required: !!required, saving: update.value?.saving || false }
  // An update the operator marked as required is applied as soon as nobody
  // is looking (the tab hidden, the app in the background).
  if (required && document.visibilityState === 'hidden') applyUpdate()
}

export function startUpdates() {
  if (!('serviceWorker' in navigator) || !isSecureContext) return
  const sw = navigator.serviceWorker
  sw.addEventListener('message', (e) => e.data?.type === 'os-version' && heard(e))
  sw.addEventListener('controllerchange', ask)
  addEventListener('load', () => {
    sw.register('/sw.js').then((r) => {
      reg = r
      // A new build installed: ask it as soon as it is complete.
      r.addEventListener('updatefound', () => {
        const w = r.installing
        w?.addEventListener('statechange', () => (w.state === 'installed' || w.state === 'activated') && ask())
      })
      ask()
      // register() checks only for a page with no worker yet, and the
      // browser's own check after a navigation is not guaranteed.
      if (sw.controller) check()
    }, () => {})
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      check()
      ask() // a message sent while the page was frozen may never have arrived
    } else if (update.value?.required) applyUpdate()
  })
  addEventListener('online', check)
  setInterval(() => document.visibilityState === 'visible' && check(), CHECK_EVERY)
}

// Work that must reach the server (or the device) before the page goes:
// each function flushes what it holds and returns a promise that settles
// once it is saved. Returns a function that takes it off the list.
const savers = new Set()
export function beforeUpdate(fn) {
  savers.add(fn)
  return () => savers.delete(fn)
}

let applying = false
// applyUpdate saves what is in flight (half-typed cells, unsent document
// edits, the message being written) and then reloads into the new build.
// If something cannot be saved (offline), it stays put and says so.
export async function applyUpdate() {
  if (applying) return
  applying = true
  update.value = { ...update.value, saving: true }
  const saved = Promise.all([...savers].map((fn) => Promise.resolve().then(fn).then((r) => r !== false, () => false))).then((all) => all.every(Boolean))
  const ok = await Promise.race([saved, new Promise((r) => setTimeout(() => r(false), SAVE_WAIT))])
  if (ok) {
    location.reload()
    return
  }
  applying = false
  update.value = { ...update.value, saving: false, stuck: true }
}
