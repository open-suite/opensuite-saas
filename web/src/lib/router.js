// The address bar and the history: one model for Back and Escape everywhere
// (AGENTS.md, "Back and Escape"). Three kinds of step:
//
// - A page is an address (/mail, /d/<id>). navigate() adds one.
// - A layer is a step within a page that has no address of its own (a mail
//   conversation over the list). Its data lives in the history entry, so
//   coming back to the page from elsewhere reopens it.
// - An overlay (dialog, menu, viewer, compose, panel) is a step too while it
//   is open, so the phone's Back closes it, but it is never restored: it is
//   closed when anything leaves it, and its entry is taken off the history
//   when it closes by itself.
//
// Escape is Back for the desktop: it closes the top overlay, else leaves a
// layer or a document for where it was opened from.
import { signal, computed } from '@preact/signals'
import { useLayoutEffect, useRef } from 'preact/hooks'

export const path = signal(location.pathname)
export const query = signal(location.search)
export const parts = computed(() => path.value.split('/').filter(Boolean))

// Every entry the app writes carries:
//   n      a number of its own (overlays and kept scroll positions use it)
//   pg     the n of the page's own entry, shared by its layers and overlays
//   d      how many of the app's entries are behind it (0: none, Back leaves)
//   from, prev   the address and the n of the one behind it
//   layer  the open layer and its data, ov: an overlay's entry
let seq = Math.floor(Math.random() * 1e9)
const here = () => location.pathname + location.search
const depth = () => history.state?.d || 0
// entry is the current history state, for screens that draw from it.
export const entry = signal(history.state)
// written: every entry this page has written, by n, with its address, so the
// app's own Back can show the step behind before the browser gets there.
const written = new Map()
function write(kind, state, url) {
  history[kind](state, '', url)
  entry.value = state
  written.set(state.n, { state, url })
}
// adopt gives an entry the app did not write (the first one, or one pushed by
// other code) a number of its own, so every entry the app is on has one.
function adopt() {
  if (!history.state?.n) write('replaceState', { ...history.state, n: ++seq, pg: seq, d: depth() }, here())
}
adopt()

// --- traversals ---------------------------------------------------------------
// A step the app takes itself (an overlay closing, a pushed layer closed by its
// own button) goes back with history.go and waits for its popstate. Entries
// written meanwhile wait too, or the traversal would land relative to them.
let pending = 0
const queue = []
const later = (fn) => (pending ? queue.push(fn) : fn())
function stepBack(n = 1) {
  pending++
  history.go(-n)
}

function follow() {
  path.value = location.pathname
  query.value = location.search
  adopt()
  // The entry as written, when it is unchanged, so a screen already showing
  // it (goBack) does not draw again.
  const s = history.state
  const w = s && written.get(s.n)
  entry.value = w && JSON.stringify(w.state) === JSON.stringify(s) ? w.state : s
}

let carry = null // { pg, url }: an address the page's own step still has to get
export function navigate(to, { replace = false } = {}) {
  const url = new URL(to, location.origin)
  const next = url.pathname + url.search
  const same = next === path.value + query.value
  if (replace) {
    // A tidier address for the same step: the step and its data stay.
    // Changed from a menu, the step on top is the menu's own and about to
    // go: the address is written to the page's step as well, on landing there.
    if (!same) later(() => {
      if (history.state?.ov) carry = { pg: history.state.pg, url: next }
      write('replaceState', history.state, next)
    })
  } else {
    // Leaving closes every overlay; their entries go first, so Back from the
    // new page returns to the page itself, not to a closed dialog.
    const ups = dropAll()
    if (ups) stepBack(ups)
    if (same) return
    const from = path.value + query.value
    later(() => {
      const n = ++seq
      write('pushState', { n, pg: n, d: depth() + 1, from, prev: history.state?.n }, next)
    })
  }
  path.value = url.pathname
  query.value = url.search
}

// back is a screen's own Back button: one step back when the app has one,
// otherwise to the fallback in place of this page.
export const canGoBack = () => depth() > 0
export function back(fallback = '/') {
  if (canGoBack()) goBack()
  else navigate(fallback, { replace: true })
}
// goBack is the app's own step back. The browser takes tens of milliseconds
// to get there, so when the entry behind is known the screen shows it at once
// (the same state the popstate then confirms).
function goBack() {
  const s = history.state
  const behind = !pending && s && !s.ov && s.n === entry.value?.n && written.get(s.prev)
  if (behind) {
    const url = new URL(behind.url, location.origin)
    path.value = url.pathname
    query.value = url.search
    entry.value = behind.state
  }
  later(() => stepBack())
}
// backLabel names where back() goes, for a Back button's label.
const appNames = { '': 'Home', mail: 'Mail', calendar: 'Calendar', chat: 'Chat', meet: 'Meet', files: 'Files', docs: 'Files', contacts: 'Contacts', search: 'Search', admin: 'Admin', d: 'the document', s: 'the spreadsheet', p: 'the presentation' }
export function backLabel(fallback) {
  const from = canGoBack() ? entry.value?.from : null
  const name = from != null ? appNames[from.split(/[/?]/)[1] || ''] : fallback
  return name ? 'Back to ' + name : 'Back'
}
// up goes to a page's parent (a conversation's list): Back when that is
// where the person came from, otherwise the parent in place of this page,
// so the next Back does not return here.
export function up(to) {
  if (canGoBack() && history.state?.from === to) goBack()
  else navigate(to, { replace: true })
}

// --- layers -------------------------------------------------------------------
export const layer = (name) => (entry.value?.layer === name ? entry.value : null)
const own = ['n', 'pg', 'd', 'from', 'prev']
const bare = (s) => Object.fromEntries(Object.entries(s || {}).filter(([k]) => own.includes(k)))
// under: the page's entry beneath each pushed layer, shown at once when the
// layer closes (its popstate lands a moment later).
const under = new Map()
// openLayer makes the layer a step of its own, so Back closes it. With
// push: false (a link that arrives with ?open=) it goes into the page's own
// entry instead, so Back returns to where the link was followed. A layer
// open already is replaced (the next conversation), not stacked.
// The screen follows entry at once; the history is written behind (after
// any step back still on its way, such as a closing overlay's).
export function openLayer(name, data, { push = true } = {}) {
  const now = { ...data, layer: name }
  entry.value = { ...bare(entry.value), ...now }
  later(() => {
    const cur = history.state || {}
    if (!push || cur.layer === name) {
      write('replaceState', { ...bare(cur), ...now, pushed: cur.layer === name ? cur.pushed : undefined }, here())
    } else {
      const n = ++seq
      under.set(n, cur)
      write('pushState', { ...now, n, pg: cur.pg, d: (cur.d || 0) + 1, from: here(), prev: cur.n, pushed: true }, here())
    }
  })
}
// closeLayer leaves the layer at once: a pushed one by going back to the
// page's entry, one that was put into the page's entry by taking it out.
export function closeLayer(name) {
  const cur = entry.value
  if (cur?.layer !== name) return
  entry.value = (cur.pushed && under.get(cur.n)) || bare(cur)
  later(() => {
    const s = history.state || {}
    if (s.layer !== name) return
    if (s.pushed) stepBack()
    else write('replaceState', bare(s), here())
  })
}

// --- overlays -----------------------------------------------------------------
// stack: the overlays open now, bottom first. Each { close, n, d } once its
// entry is written (a microtask after it opens, so a screen drawn and dropped
// at once, as the idle-time rehearsals do, writes nothing).
const stack = []

// pushBack registers an open overlay: Back and Escape call close(). Call the
// returned release() when it closes by itself (a button, a choice, a click
// outside): its entry is then taken off the history.
export function pushBack(close) {
  const o = { close, n: 0, d: 0 }
  stack.push(o)
  queueMicrotask(() => later(() => {
    if (!stack.includes(o)) return
    o.d = depth() + 1
    o.n = ++seq
    // The entry keeps the page's own data (its layer), so landing on it
    // after a reload shows the same page.
    write('pushState', { ...history.state, n: o.n, d: o.d, ov: 1 }, here())
  }))
  return () => release(o)
}
function release(o) {
  const i = stack.indexOf(o)
  if (i < 0) return
  stack.splice(i, 1)
  // Its entry is the current one: step off it. One below another overlay
  // is skipped when Back reaches it (see popstate).
  if (o.n) later(() => history.state?.n === o.n && stepBack())
}
// dismiss closes the top overlay as Back would (Escape).
function dismiss() {
  const o = stack.at(-1)
  if (!o) return false
  release(o)
  o.close()
  return true
}
// dropAll forgets every overlay before a navigation and closes them; it
// returns how many entries they hold above the page.
function dropAll() {
  const ups = stack.filter((o) => o.n).length
  for (const o of stack.splice(0).reverse()) o.close()
  return ups
}
export const overlayOpen = () => stack.length > 0

// useBack registers an overlay for as long as `open` is true (a component
// that is only mounted while open passes true). In a layout effect, so
// Escape pressed the moment it shows already closes it.
export function useBack(open, close) {
  const ref = useRef(close)
  ref.current = close
  useLayoutEffect(() => (open ? pushBack(() => ref.current?.()) : undefined), [!!open])
}

addEventListener('popstate', () => {
  if (carry && !history.state?.ov) {
    if (history.state?.pg === carry.pg) write('replaceState', history.state, carry.url)
    carry = null
  }
  if (pending) {
    // One of the app's own steps back has landed.
    pending--
    if (pending) return
    while (queue.length && !pending) queue.shift()()
    if (!pending) follow()
    return
  }
  // The person pressed Back (or Forward): close the overlays above where
  // they landed.
  const s = history.state || {}
  const d = s.d || 0
  for (let i = stack.length - 1; i >= 0; i--) {
    const o = stack[i]
    if (o.n && o.d > d) {
      stack.splice(i, 1)
      o.close()
    }
  }
  // An overlay's entry whose overlay is gone (closed out of order, or before
  // a reload) is passed over, so no Back press ever does nothing.
  if (s.ov && !stack.some((o) => o.n === s.n)) return stepBack()
  follow()
})
// A reload on an overlay's entry: nothing is open, so step off it.
if (history.state?.ov) stepBack()

// --- Escape -------------------------------------------------------------------
// Registered when this module loads, before any screen's own listener, so a
// screen sees e.defaultPrevented when Escape has closed an overlay here. A
// field or widget inside an overlay that uses Escape itself (an
// autocomplete) handles it on its element first and calls preventDefault or
// stopPropagation.
//
// With no overlay open, Escape leaves a layer, or a document, for where it
// was opened from, but only once every listener has had the key: a screen
// that steps out of something first (a slide's selection, a cell being
// edited) calls preventDefault, and the page stays. A MessageChannel task
// runs straight after the key's dispatch (a timer could wait a second in a
// background tab). Not from a form field, where Escape is the field's.
export const docPage = (p) => /^\/(d|s|p)\/|^\/files\/file\//.test(p)
// ProseMirror calls preventDefault on every Escape typed in it, used or not.
// An editor in which Escape does nothing hands the key back with
// escapeUnused(e), so Escape still leaves the document.
const unused = new WeakSet()
export const escapeUnused = (e) => unused.add(e)
const after = new MessageChannel()
let afterKey = null
after.port1.onmessage = () => {
  const e = afterKey
  afterKey = null
  if (!e || (e.defaultPrevented && !unused.has(e)) || stack.length) return
  if (entry.value?.layer) closeLayer(entry.value.layer)
  else if (docPage(path.value)) back('/files')
}
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.isComposing || (e.defaultPrevented && !unused.has(e))) return
  if (dismiss()) return e.preventDefault()
  if (e.target.closest?.('input, textarea, select')) return
  afterKey = e
  after.port2.postMessage(0)
})

// --- scroll positions -----------------------------------------------------------
// useKeepScroll remembers where a scrolling box was and puts it back when
// the same step is shown again (Back from a document to the conversation it
// was opened from). page: the box belongs to the page (a list under a
// conversation), not to the step. Memory only; the box's content must be
// drawn from memory in the same frame, which it is for every screen that
// uses this.
const scrolls = new Map()
export function useKeepScroll(ref, name, { page = false, deps = [] } = {}) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const s = entry.value || {}
    const key = (page ? s.pg : s.n) + ':' + name
    const at = scrolls.get(key)
    if (at) el.scrollTop = at
    const save = () => scrolls.set(key, el.scrollTop)
    el.addEventListener('scroll', save, { passive: true })
    return () => el.removeEventListener('scroll', save)
  }, deps)
}

// In-app links are plain <a href>; this turns them into instant navigations.
addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const a = e.target.closest?.('a[href]')
  if (!a || a.target || a.hasAttribute('download')) return
  const url = new URL(a.href, location.origin)
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return
  e.preventDefault()
  navigate(url.pathname + url.search)
})
