// The Android app (android/ in this repository) shows this web app in a web
// view and does for it what a page there can't: notifications over its own
// connection, files shared from other apps, saving and printing. It gives
// the page one object, OpenSuiteApp; each request gets one answer.

const port = globalThis.OpenSuiteApp
export const inApp = !!port

const waiting = new Map()
let last = 0

export function ask(what, body = {}) {
  return new Promise((resolve) => {
    const id = ++last
    waiting.set(id, resolve)
    port.postMessage(JSON.stringify({ ...body, do: what, id }))
  })
}

// A web view has no downloads for what the page made itself, and the page's
// policy lets nobody fetch an object URL, so what is behind each is kept as
// long as the URL is.
const blobs = new Map()

// blobOf is the file behind an object URL; only in the app.
export const blobOf = (url) => blobs.get(url)

if (inApp) {
  port.onmessage = (e) => {
    const m = JSON.parse(e.data)
    waiting.get(m.id)?.(m)
    waiting.delete(m.id)
  }
  window.print = () => ask('print')
  // A download link to what the page made or holds; the app itself takes
  // those to the server.
  addEventListener('click', (e) => {
    const a = e.target.closest?.('a[download]')
    if (!a?.href.startsWith('blob:')) return
    e.preventDefault()
    saveInApp(a.href, a.download)
  })
  const make = URL.createObjectURL.bind(URL)
  const drop = URL.revokeObjectURL.bind(URL)
  URL.createObjectURL = (b) => {
    const url = make(b)
    if (b instanceof Blob) blobs.set(url, b)
    return url
  }
  URL.revokeObjectURL = (url) => {
    blobs.delete(url)
    drop(url)
  }
}

const PART = 768 * 1024 // a multiple of 3, so the parts' base64 joins up

// saveInApp puts what an object URL holds in the phone's Downloads.
export async function saveInApp(url, name) {
  const blob = blobs.get(url)
  if (!blob) return false
  const key = name + ':' + ++last
  for (let at = 0; at === 0 || at < blob.size; at += PART) {
    const part = await new Promise((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(r.result.slice(r.result.indexOf(',') + 1))
      r.onerror = () => reject(r.error)
      r.readAsDataURL(blob.slice(at, at + PART))
    })
    if (!(await ask('save', { key, name, type: blob.type, part, last: at + PART >= blob.size })).ok) return false
  }
  return true
}
