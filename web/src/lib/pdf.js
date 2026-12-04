// PDFs open in the app's own viewer (apps/pdf-view.jsx), with the first page
// on screen within 100 ms of the click. What makes that possible lives here,
// in the shell: the viewer's code and its worker load while the app is idle,
// and a PDF's bytes are fetched as soon as it is likely to be opened (a
// conversation with one is read, a file is pointed at) and kept on the
// device, so a PDF opened once opens offline too.
import { signal } from '@preact/signals'
import { kvGet, kvSet, kvDel } from './idb.js'
import { ApiError } from './api.js'

export const viewer = signal(null) // the viewer module, once loaded
export const pdfOpen = signal(null) // { item: { name, mime, size }, src, download, onSave } while the overlay shows one

let loading = null
export function loadViewer() {
  loading ??= import('../apps/pdf-view.jsx').then((m) => (viewer.value = m))
  return loading
}

// warmPdf loads the viewer and has it rehearse on a tiny document, so the
// first real one meets a running worker and compiled code.
export const warmPdf = () => loadViewer().then((m) => m.warm()).catch(() => {})

// pdfKey names a PDF's bytes: where they come from and, for a file that can
// change, its version.
export const pdfKey = (src, version = '') => src + '#' + version

export const isPdf = (a) => a?.type === 'application/pdf' || a?.mime === 'application/pdf' || /\.pdf$/i.test(a?.name || '')

// --- the bytes ----------------------------------------------------------------

const MEM_MAX = 64 << 20 // in memory, most recent first out last
const DISK_MAX = 200 << 20 // on the device
const DISK_FILES = 80
const PREFETCH_MAX = 30 << 20 // larger files are fetched when opened

const mem = new Map() // key -> Uint8Array, oldest first
let memSize = 0
const inflight = new Map()

function keep(key, bytes) {
  if (mem.has(key)) memSize -= mem.get(key).byteLength
  mem.delete(key)
  mem.set(key, bytes)
  memSize += bytes.byteLength
  for (const [k, b] of mem) {
    if (memSize <= MEM_MAX || k === key) break
    mem.delete(k)
    memSize -= b.byteLength
  }
}

// The device copy: one entry per PDF, and an index for evicting the least
// recently opened. Index writes are queued so two at once never lose one.
let indexQueue = Promise.resolve()
function touchIndex(key, size) {
  indexQueue = indexQueue.then(async () => {
    const index = ((await kvGet('pdf:index')) || []).filter((e) => e.key !== key)
    if (size) index.push({ key, size, at: Date.now() })
    let total = index.reduce((s, e) => s + e.size, 0)
    while (index.length && (total > DISK_MAX || index.length > DISK_FILES)) {
      const old = index.shift()
      total -= old.size
      kvDel('pdf:' + old.key)
    }
    await kvSet('pdf:index', index)
  })
  return indexQueue
}

// cachedPdf returns the bytes if they are in memory, without waiting.
export const cachedPdf = (key) => mem.get(key)

// pdfBytes resolves to a PDF's bytes: from memory, from the device, or from
// the server (then kept in both).
export function pdfBytes(key, url) {
  const hit = mem.get(key)
  if (hit) {
    keep(key, hit)
    return Promise.resolve(hit)
  }
  if (inflight.has(key)) return inflight.get(key)
  const p = (async () => {
    const saved = await kvGet('pdf:' + key)
    if (saved instanceof Uint8Array) {
      keep(key, saved)
      touchIndex(key, saved.byteLength)
      return saved
    }
    const res = await fetch(url, { credentials: 'same-origin' })
    if (!res.ok) throw new ApiError(res.status, res.status === 404 ? 'That file is no longer available.' : "That file couldn't be opened.")
    const bytes = new Uint8Array(await res.arrayBuffer())
    keep(key, bytes)
    kvSet('pdf:' + key, bytes).then(() => touchIndex(key, bytes.byteLength))
    return bytes
  })().finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

// prefetchPdf fetches a PDF that is likely to be opened next and has the
// viewer parse it and draw its first page ahead of the click.
export function prefetchPdf(key, url, size = 0) {
  if (size > PREFETCH_MAX) return
  Promise.all([pdfBytes(key, url), loadViewer()]).then(([bytes, m]) => m.preopen(key, bytes), () => {})
}

// openPdf shows a PDF in the overlay.
export function openPdf(spec) {
  performance.mark('os:pdf-open')
  loadViewer()
  pdfOpen.value = spec
}
export const closePdf = () => (pdfOpen.value = null)
