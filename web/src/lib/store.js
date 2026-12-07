// One store for the whole suite. Everything a view needs to paint is already
// here when it mounts: inlined by the server on a cold visit, restored from
// the device on a return visit, then refreshed in the background.
import { signal, computed } from '@preact/signals'

const KEY = 'os:boot'

function saved() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || null
  } catch {
    return null
  }
}

function initial() {
  const b = window.__BOOT__
  if (!b) return saved()
  // The server cannot know why this device was signed out; the device can.
  const first = b.user ? b : signedOut(b, saved()?.ended)
  persist(first)
  return first
}

// A signed-out device keeps only what the sign-in screen needs, so after
// signing out (or a reload) that screen paints at once instead of waiting
// for the server. ended is the address of a session the server ended (a
// password reset, a suspension), for the sign-in screen to explain and fill in.
export const signedOut = (b, ended) => ({ domain: b?.domain, mailDomain: b?.mailDomain, signup: b?.signup, orgDomainSuffix: b?.orgDomainSuffix, demo: b?.demo, user: null, ...(ended && { ended }) })

function persist(b) {
  try {
    if (b) localStorage.setItem(KEY, JSON.stringify(b.user ? b : signedOut(b, b.ended)))
    else localStorage.removeItem(KEY)
  } catch {}
}

export const boot = signal(initial())
// True once the server has confirmed who we are in this page load.
export const confirmed = signal(!!window.__BOOT__)

export const user = computed(() => boot.value?.user || null)
export const org = computed(() => boot.value?.org || null)
export const people = computed(() => boot.value?.people || [])
export const docs = computed(() => boot.value?.docs || [])
export const meetings = computed(() => boot.value?.meetings || [])
export const isAdmin = computed(() => ['owner', 'admin'].includes(user.value?.role))

// demoOutside: in the public demo, whether any of these addresses is on a
// domain not hosted here, as far as the device can tell, so a note can say
// before sending that such mail is not sent. The server decides
// (server/demo.go); another organisation's own domain looks outside.
export function demoOutside(emails) {
  const b = boot.value
  if (!b?.org?.demo) return false
  const hosted = [b.mailDomain, ...(b.org.mailDomains || [])]
  return emails.some((a) => {
    const d = (a.split('@')[1] || '').toLowerCase()
    return /\.[a-z]{2,}$/.test(d) && !hosted.includes(d) && !(b.orgDomainSuffix && d.endsWith('.' + b.orgDomainSuffix))
  })
}

export const peopleById = computed(() => Object.fromEntries(people.value.map((p) => [p.id, p])))
// The organisation's groups (shared inboxes), with their members.
export const groups = computed(() => boot.value?.groups || [])
export const groupsById = computed(() => Object.fromEntries(groups.value.map((g) => [g.id, g])))
export const peopleByMx = computed(() => Object.fromEntries(people.value.map((p) => [p.mx, p])))
export const peopleByEmail = computed(() => Object.fromEntries(people.value.map((p) => [p.email.toLowerCase(), p])))

const photoURL = (p) => `/api/v1/people/${p.id}/photo?v=${p.photo}`

// A colleague's profile picture, by id, address or chat id, once it is in
// memory and decoded (warmPhotos); null until then, and for none. The
// version in the address lets the browser keep a picture for good.
export const photosReady = signal(0)
export function photoFor(key) {
  if (!key) return null
  const p = peopleById.value[key] || peopleByEmail.value[String(key).toLowerCase()] || peopleByMx.value[key]
  photosReady.value // redraw when a picture becomes ready
  if (p?.photo && chosen.has(p.id)) return chosen.get(p.id)
  return p?.photo && warm.get(photoURL(p))?.ready ? photoURL(p) : null
}

// setOwnPhoto shows a picture the person just chose (a blob) on every avatar
// of theirs at once, from the device, while it uploads; it stands for their
// picture for the rest of this page's life. Without a blob it goes back to
// the stored picture of version photo (0 for none: a removal).
const chosen = new Map()
export function setOwnPhoto(id, blob, photo = blob ? Date.now() : 0) {
  if (chosen.has(id)) URL.revokeObjectURL(chosen.get(id))
  chosen.delete(id)
  if (blob) chosen.set(id, URL.createObjectURL(blob))
  patchBoot({ people: people.value.map((p) => (p.id === id ? { ...p, photo } : p)) })
}

// warmPhotos fetches and decodes every colleague's picture while the app is
// idle, and keeps them; avatars show a picture only once it is ready, so
// drawing one never waits on the network or a decode (tests/perf.cjs found
// opening a document with comments 30 ms slower without this).
const warm = new Map()
export function warmPhotos() {
  for (const p of people.value) {
    // A picture just chosen on this device is shown from it, not fetched.
    const url = p.photo && !chosen.has(p.id) && photoURL(p)
    if (!url || warm.has(url)) continue
    const entry = { ready: false }
    warm.set(url, entry)
    const img = new Image()
    img.src = url
    img.decode().then(() => { entry.ready = true; entry.img = img; photosReady.value++ }, () => {})
  }
}

// stored is a signal kept on the device under key (an os: key, so signing
// out removes it), for a view to paint what it showed last time at once
// while it asks the server again.
export function stored(key) {
  let saved = null
  try {
    saved = JSON.parse(localStorage.getItem(key))
  } catch {}
  const s = signal(saved)
  s.subscribe((v) => {
    try {
      if (v == null) localStorage.removeItem(key)
      else localStorage.setItem(key, JSON.stringify(v))
    } catch {}
  })
  return s
}

export function setBoot(b) {
  boot.value = b
  confirmed.value = true
  persist(b)
}

export function patchBoot(patch) {
  if (!boot.value) return
  boot.value = { ...boot.value, ...patch }
  persist(boot.value)
}

export function upsertDoc(doc) {
  const rest = docs.value.filter((d) => d.id !== doc.id)
  patchBoot({ docs: [doc, ...rest].sort((a, b) => b.updated - a.updated) })
}

export function removeDoc(id) {
  patchBoot({ docs: docs.value.filter((d) => d.id !== id) })
}

// Badges on the navigation rail, fed by the mail and chat engines.
export const unread = signal({ mail: 0, chat: 0 })

// Transient messages.
export const toasts = signal([])
let toastId = 0
// toast shows a short message; action ({ label, run }) adds a button to it.
// A success says the last thing went through, so it takes away the error
// messages still showing (a stale "not valid" reads as if it had failed).
// It returns set(text, kind, action), which turns the same toast into the
// outcome ("Saving…" then "Saved") with a fresh time on screen.
export function toast(text, kind = 'info', action = null) {
  const id = ++toastId
  let timer
  const close = () => (toasts.value = toasts.value.filter((t) => t.id !== id))
  const show = (text, kind, action) => {
    if (kind !== 'error') clearErrors()
    const t = { id, text, kind, action: action && { label: action.label, run: () => (close(), action.run()) } }
    const at = toasts.value.findIndex((x) => x.id === id)
    toasts.value = at < 0 ? [...toasts.value, t] : toasts.value.map((x) => (x.id === id ? t : x))
    clearTimeout(timer)
    timer = setTimeout(close, action ? 12000 : kind === 'error' ? 6000 : 3200)
  }
  show(text, kind, action)
  return { set: (text, kind = 'info', action = null) => show(text, kind, action) }
}

// clearErrors takes away error messages that are not waiting on a choice
// (those with a button stay): after a success, or on moving to another view.
export function clearErrors() {
  if (toasts.value.some((t) => t.kind === 'error' && !t.action)) toasts.value = toasts.value.filter((t) => t.kind !== 'error' || t.action)
}
