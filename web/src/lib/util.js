import { inApp, saveInApp } from './android.js'
export const cx = (...a) => a.filter(Boolean).join(' ')

// Words that start with punctuation, like "(FOH)" or "-", are not part of
// anyone's initials.
export function initials(name = '') {
  const p = name.trim().split(/\s+/).filter((w) => /^[\p{L}\p{N}]/u.test(w))
  if (!p.length) return '?'
  return ((p[0][0] || '') + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase()
}

const palette = ['#1269e8', '#0e9f6e', '#c2410c', '#7c3aed', '#be185d', '#0891b2', '#a16207', '#4f46e5', '#dc2626', '#15803d']

export function colorFor(key = '') {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return palette[h % palette.length]
}

const dayMs = 86400000
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const yearFmt = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
const fullFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
// Made once: toLocaleDateString with options builds a new formatter on every
// call (about a millisecond each), and a mail list or a document's comments
// call this for every row on every render.
const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short' })
const longDayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' })

// when formats a timestamp (ms) the way a mail list does: time today, date
// this year, full date before that.
export function when(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d)
  if (now - d < 6 * dayMs && now > d) return weekdayFmt.format(d)
  if (d.getFullYear() === now.getFullYear()) return dayFmt.format(d)
  return yearFmt.format(d)
}

export const whenFull = (ms) => (ms ? fullFmt.format(new Date(ms)) : '')
export const clock = (ms) => timeFmt.format(new Date(ms))

export function dayLabel(ms) {
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return 'Today'
  if (new Date(now - dayMs).toDateString() === d.toDateString()) return 'Yesterday'
  return longDayFmt.format(d)
}

export function bytes(n) {
  if (n < 1024) return n + ' B'
  if (n < 1 << 20) return (n / 1024).toFixed(0) + ' KB'
  if (n < 1 << 30) return (n / (1 << 20)).toFixed(1) + ' MB'
  return (n / (1 << 30)).toFixed(1) + ' GB'
}

export function debounce(fn, ms) {
  let t
  const d = (...a) => {
    clearTimeout(t)
    t = setTimeout(() => fn(...a), ms)
  }
  d.flush = (...a) => {
    clearTimeout(t)
    return fn(...a)
  }
  return d
}

export function download(blob, name) {
  const url = URL.createObjectURL(blob)
  saveUrl(url, name)
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

// saveUrl downloads what an object URL already holds, with no fetch (the
// page's connect-src does not allow blob:).
export function saveUrl(url, name) {
  if (inApp) return saveInApp(url, name).then((saved) => { if (!saved) throw new Error("The file couldn't be saved.") })
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
}

export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.onchange = () => resolve(input.files[0] || null)
    input.click()
  })
}

const idAlphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
export function newId(n = 14) {
  const b = crypto.getRandomValues(new Uint8Array(n))
  return Array.from(b, (x) => idAlphabet[x % idAlphabet.length]).join('')
}

export function newMeetCode() {
  const letters = 'abcdefghijkmnopqrstuvwxyz'
  const b = crypto.getRandomValues(new Uint8Array(10))
  const s = Array.from(b, (x) => letters[x % letters.length]).join('')
  return `${s.slice(0, 3)}-${s.slice(3, 7)}-${s.slice(7)}`
}

export const escapeHtml = (s = '') => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

// idle runs low-priority work without competing with input. A browser idle
// callback can still land between a click and the frame that shows its
// result (one past its timeout runs as an ordinary task), so work that comes
// due within QUIET ms of a click or a key waits until that much time has
// passed without one: the screen the input asked for is painted first.
const QUIET = 300
let lastInput = -Infinity
if (globalThis.addEventListener) {
  for (const type of ['pointerdown', 'keydown', 'click']) addEventListener(type, () => (lastInput = performance.now()), { capture: true, passive: true })
}
const whenIdle = (f) => (globalThis.requestIdleCallback ? requestIdleCallback(f, { timeout: 2500 }) : setTimeout(f, 400))
const unIdle = (id) => (globalThis.cancelIdleCallback ? cancelIdleCallback(id) : clearTimeout(id))

// It returns a function that cancels the work if it has not run yet.
export function idle(fn) {
  let id = 0
  let timer = 0
  let over = false
  const run = (deadline) => {
    if (over) return
    const since = performance.now() - lastInput
    if (since < QUIET) {
      timer = setTimeout(() => (id = whenIdle(run)), QUIET - since)
      return
    }
    over = true
    fn(deadline)
  }
  id = whenIdle(run)
  return () => {
    over = true
    unIdle(id)
    clearTimeout(timer)
  }
}
