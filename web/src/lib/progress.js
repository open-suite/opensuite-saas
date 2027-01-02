// Waits that can't be removed, and how far each has got: a file that is not
// on the device yet, an upload on a slow line. What a person clicked shows
// its own wait (ui.jsx Wait, Bar, DownloadLink) from the click on; the styles
// hold it back for the first 50 ms, so what is quick never flashes a bar.
//
// - during() runs work someone asked for under a key. A component draws the
//   wait of its key; one with place: 'toast' has no component of its own
//   (an import chosen from a menu) and shows at the bottom of the window.
// - fetchBlob() and sendBlob() are a download and an upload that say how far
//   they are, and give up when the connection goes or nothing has moved for a
//   minute: on a bad line a request can hang for ever.
import { signal } from '@preact/signals'
import { boot, setBoot, signedOut, toast } from './store.js'
import { ApiError } from './api.js'
import { inApp } from './android.js'
import { bytes, download } from './util.js'

const IDLE = 60e3
const TELL = 80 // ms between two updates of one bar
const LOST = 'The connection was lost.'

// --- bytes on their way ------------------------------------------------------

// key -> { loaded, total } (total 0: not known) of downloads under way,
// whoever started them: a preview opened while its file is being fetched
// ahead shows how far that is.
export const transfers = signal({})

function setIn(store, key, value) {
  const { [key]: _, ...rest } = store.peek()
  store.value = value ? { ...rest, [key]: value } : rest
}

// setTransfer says how far something under key is, for what does not go
// through fetchBlob (a draft's uploads); null once it is over.
export const setTransfer = (key, value) => setIn(transfers, key, value)

// steady passes on the first report, the last, and at most one each TELL ms.
function steady(tell) {
  let at = -Infinity
  return (loaded, total) => {
    const now = performance.now()
    if (loaded !== total && now - at < TELL) return
    at = now
    tell(loaded, total)
  }
}

// watch calls stop when the connection goes or nothing moved for IDLE ms.
function watch(stop) {
  let timer = 0
  const moved = () => {
    clearTimeout(timer)
    timer = setTimeout(stop, IDLE)
  }
  addEventListener('offline', stop)
  moved()
  return { moved, over: () => (clearTimeout(timer), removeEventListener('offline', stop)) }
}

// The name the server gives a download (it adds a missing extension).
function nameIn(header) {
  try {
    return decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(header || '')?.[1] || '')
  } catch {
    return ''
  }
}

// fetchBlob downloads url. size is what the caller knows of it; key files its
// progress in transfers. It resolves to { blob, name, type }.
export async function fetchBlob(url, { size = 0, key, priority, headers, onProgress } = {}) {
  const abort = new AbortController()
  const line = watch(() => abort.abort())
  let total = size
  const tell = steady((loaded) => {
    if (key) setIn(transfers, key, { loaded, total })
    onProgress?.(loaded, total)
  })
  tell(0, total)
  try {
    const res = await fetch(url, { credentials: 'same-origin', priority, headers, signal: abort.signal })
    line.moved()
    // Chat's own sign-in is renewed by lib/matrix.js.
    if (res.status === 401 && url.startsWith('/api/') && boot.value?.user) setBoot(signedOut(boot.value, boot.value.user.email))
    if (!res.ok) throw new ApiError(res.status, res.status === 404 ? 'That file is no longer available.' : "That file couldn't be opened.")
    // A compressed answer's length is not the file's.
    if (!total && !res.headers.get('Content-Encoding')) total = Number(res.headers.get('Content-Length')) || 0
    const parts = []
    let loaded = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
      loaded += value.byteLength
      line.moved()
      tell(loaded, total)
    }
    const type = res.headers.get('Content-Type') || ''
    return { blob: new Blob(parts, { type }), name: nameIn(res.headers.get('Content-Disposition')), type }
  } catch (e) {
    throw e instanceof ApiError ? e : new ApiError(0, LOST)
  } finally {
    line.over()
    if (key) setIn(transfers, key, null)
  }
}

// sendBlob uploads a file (XMLHttpRequest: fetch does not say how far an
// upload is). It resolves to the answer, read as JSON or, with as: 'blob',
// as a file. hold is given what cancels it.
export function sendBlob(url, body, { method = 'POST', type = body.type || 'application/octet-stream', as = 'json', headers = {}, onProgress, hold } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const line = watch(() => xhr.abort())
    const tell = steady(onProgress || (() => {}))
    xhr.open(method, url)
    xhr.setRequestHeader('Content-Type', type)
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
    if (as === 'blob') xhr.responseType = 'blob'
    xhr.upload.onprogress = (e) => {
      line.moved()
      if (e.lengthComputable) tell(e.loaded, e.total)
    }
    xhr.onprogress = line.moved
    xhr.onload = async () => {
      const text = as === 'blob' ? (xhr.status === 200 ? '' : await xhr.response.text()) : xhr.responseText
      let answer = {}
      try {
        answer = JSON.parse(text)
      } catch {}
      if (xhr.status !== 200) reject(new ApiError(xhr.status, answer.error || 'The upload failed.'))
      else resolve(as === 'blob' ? xhr.response : answer)
    }
    xhr.onerror = xhr.onabort = () => reject(new ApiError(0, LOST))
    xhr.onloadend = line.over
    hold?.(() => xhr.abort())
    xhr.send(body)
  })
}

// --- work someone is waiting for -----------------------------------------------

// key -> { doing: 'Downloading', name, loaded, total, from (a key of
// transfers that says how far it is), place, late, failed (why), retry }
export const waits = signal({})
// What a screen reader is told (ui.jsx Toasts): a wait that lasts, its end,
// and a failure.
export const spoken = signal('')
const SPEAK = 600

const running = new Map()
export const forgetWait = (key) => running.has(key) || setIn(waits, key, null)

// during runs fn(onProgress) and shows it as the wait of key until it is done.
// It never throws: it resolves to true, or to false after a failure, which
// stays in the component with why and a retry that runs fn again. So what
// follows the work belongs in fn. A second call while it runs waits for the
// first. what: { doing, name, from, place, late } (late: nothing is held up
// by it, so it shows only when it takes a second).
export function during(key, what, fn) {
  if (running.has(key)) return running.get(key)
  const set = (change) => setIn(waits, key, { ...what, ...change })
  set({ loaded: 0, total: 0 })
  let said = false
  const speak = setTimeout(() => {
    said = true
    spoken.value = `${what.doing} ${what.name || ''}`.trim()
  }, SPEAK)
  const p = (async () => {
    try {
      await fn(steady((loaded, total) => set({ loaded, total })))
      if (said) spoken.value = `${what.name || what.doing}: done`
      setIn(waits, key, null)
      return true
    } catch (e) {
      console.warn(e)
      set({ failed: e?.message || 'Something went wrong.', retry: () => during(key, what, fn) })
      spoken.value = `${what.name ? what.name + ': ' : ''}${e?.message || 'Something went wrong.'}`
      return false
    } finally {
      clearTimeout(speak)
      running.delete(key)
    }
  })()
  running.set(key, p)
  return p
}

// underWay shows work whose outcome the caller tells at the bottom of the
// window. late: what was clicked has shown its result already (a message
// being sent has left its window), so this shows only after a second. It
// returns the promise it was given.
let works = 0
export function underWay(promise, doing, late = false) {
  const key = 'work:' + ++works
  setIn(waits, key, { doing, place: 'toast', late })
  const over = () => setIn(waits, key, null)
  promise.then(over, over)
  return promise
}

// doingOf names what a wait is at: its download first, then the work itself.
export const doingOf = (w) => (w.from && transfers.value[w.from] ? 'Downloading' : w.doing)

// progressOf is how far a wait is, 0 to 1, or null when that isn't known:
// no size, or all of it sent and the server at work on it.
export function progressOf(w) {
  const { loaded = 0, total = 0 } = (w?.from && transfers.value[w.from]) || w || {}
  return total && loaded < total ? loaded / total : null
}

// loadedOf is how much has come so far of something whose size isn't known.
export function loadedOf(w) {
  const { loaded = 0, total = 0 } = (w?.from && transfers.value[w.from]) || w || {}
  return loaded && !total ? bytes(loaded) : ''
}

// --- downloading to the person's own files -----------------------------------------

// Larger files are not held in memory on the way: the browser saves those
// itself, and shows how far it is.
const BIG = 200 << 20
export const downloadKey = (href) => 'dl:' + href

// downloadFile saves what href serves, showing the wait under downloadKey.
// The Android app downloads in the background, with the phone's own notice.
export function downloadFile(href, name, size = 0) {
  if (inApp || size > BIG) {
    const a = document.createElement('a')
    a.href = href
    a.download = name
    document.body.append(a)
    a.click()
    a.remove()
    toast(`Downloading ${name}. ${inApp ? 'Your phone' : 'Your browser'} shows how far it is.`)
    return Promise.resolve(true)
  }
  return during(downloadKey(href), { doing: 'Downloading', name }, async (on) => {
    const got = await fetchBlob(href, { size, onProgress: on })
    await download(got.blob, got.name || name)
  })
}
