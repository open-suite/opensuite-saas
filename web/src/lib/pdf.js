// PDFs open in the app's own viewer (apps/pdf-view.jsx), with the first page
// on screen within 100 ms of the click. What makes that possible lives here,
// in the shell: the viewer's code and its worker load while the app is idle,
// and a PDF's bytes are fetched as soon as it is likely to be opened (a
// conversation with one is read, a file is pointed at) and kept on the
// device, so a PDF opened once opens offline too.
import { signal } from '@preact/signals'
import { kvGet, kvSet, kvDel } from './idb.js'
import { fetchBlob } from './progress.js'
import { idle } from './util.js'

export const viewer = signal(null) // the viewer module, once loaded
// The attachment overlay (files.jsx AttachmentPreview) while it shows:
// { list: [{ item: { name, mime, size }, src, download, onSave }], at, from }.
// It shows PDFs, images and, for the rest, a way to download them.
export const pdfOpen = signal(null)

let loading = null
export function loadViewer() {
  loading ??= import('../apps/pdf-view.jsx').then((m) => (viewer.value = m))
  loading.catch(() => (loading = null)) // asked for again next time
  return loading
}

// warmPdf loads the viewer and has it rehearse on a tiny document, so the
// first real one meets a running worker and compiled code.
export function warmPdf() {
  readDisk()
  return loadViewer().then((m) => m.warm()).catch(() => {})
}

// pdfKey names a PDF's bytes: where they come from and, for a file that can
// change, its version.
export const pdfKey = (src, version = '') => src + '#' + version

export const isPdf = (a) => a?.type === 'application/pdf' || a?.mime === 'application/pdf' || /\.pdf$/i.test(a?.name || '')

// --- the bytes ----------------------------------------------------------------

const MEM_MAX = 64 << 20 // in memory, most recent first out last
const DISK_MAX = 200 << 20 // on the device
const DISK_FILES = 80
const PREFETCH_MAX = 30 << 20 // larger files are fetched when opened
const KEEP_MAX = 8 << 20 // larger ones are not fetched for conversations not yet opened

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
      onDisk?.delete(old.key)
      kvDel('pdf:' + old.key)
    }
    await kvSet('pdf:index', index)
  })
  return indexQueue
}

// cachedPdf returns the bytes if they are in memory, without waiting.
export const cachedPdf = (key) => mem.get(key)

// Which PDFs the device holds, read once. Every other device copy shares one
// IndexedDB store, and a read queues behind any write in progress there (the
// mail copy is several megabytes), so the network is never kept waiting on a
// lookup for a PDF that is not on the device.
let onDisk = null
let diskRead = null
const readDisk = () => (diskRead ??= kvGet('pdf:index').then((index) => (onDisk = new Set((index || []).map((e) => e.key)))))
const after = (ms) => new Promise((r) => setTimeout(r, ms))

async function fromDevice(key) {
  if (!onDisk) await Promise.race([readDisk(), after(40)])
  if (onDisk && !onDisk.has(key)) return undefined
  // On the device (or not known yet): the network starts if the store is slow.
  const saved = await Promise.race([kvGet('pdf:' + key), after(onDisk ? 250 : 40)])
  return saved instanceof Uint8Array ? saved : undefined
}

// pdfBytes resolves to a PDF's bytes: from memory, from the device, or from
// the server (then kept in both). priority is the fetch's: 'high' for one
// being opened or read now, 'low' for one fetched in the background. size is
// what is known of it, for how far the download is.
export function pdfBytes(key, url, priority = 'high', size = 0) {
  const hit = mem.get(key)
  if (hit) {
    keep(key, hit)
    return Promise.resolve(hit)
  }
  if (inflight.has(key)) return inflight.get(key)
  const p = (async () => {
    const saved = await fromDevice(key)
    if (saved) {
      keep(key, saved)
      touchIndex(key, saved.byteLength)
      return saved
    }
    // Filed under its key, so a viewer opened meanwhile shows how far it is.
    const { blob } = await fetchBlob(url, { key, size, priority })
    const bytes = new Uint8Array(await blob.arrayBuffer())
    keep(key, bytes)
    store(key, bytes)
    return bytes
  })().finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

// store writes a PDF to the device once the page is drawn: copying the bytes
// into IndexedDB is main-thread work the first page should not wait behind.
function store(key, bytes) {
  idle(() => kvSet('pdf:' + key, bytes).then(() => {
    onDisk?.add(key)
    return touchIndex(key, bytes.byteLength)
  }))
}

// holdPdf takes a PDF this device is uploading: its bytes are already here, so
// the viewer parses it and draws its first page while it uploads, under a key
// of its own. as(key) files it under the key the file has once the server
// has it (pdfKey of its content URL), so a click the moment the upload ends
// shows the page at once; as(null) lets it go (the upload failed).
let held = 0
export function holdPdf(file) {
  const local = 'local:' + ++held
  let key = local
  let bytes = null
  let reading = null
  if (file.size <= PREFETCH_MAX) {
    reading = file.arrayBuffer().then((b) => {
      bytes = new Uint8Array(b)
      if (!key) return bytes
      keep(key, bytes)
      if (key !== local) store(key, bytes)
      loadViewer().then((m) => key && mem.get(key) === bytes && m.preopen(key, bytes))
      return bytes
    })
    reading.catch(() => {})
  }
  return {
    as(to) {
      const from = key
      key = to
      if (!bytes) {
        // Still being read: filed under `to` when it is. A small upload can
        // end first; a click then waits for the read, not for the server.
        if (to && reading) {
          const read = reading.finally(() => inflight.delete(to))
          read.catch(() => {})
          inflight.set(to, read)
        }
        return
      }
      if (mem.get(from) === bytes) {
        mem.delete(from)
        memSize -= bytes.byteLength
      }
      viewer.value?.rename(from, to)
      if (to) {
        keep(to, bytes)
        store(to, bytes)
      }
    },
  }
}

// prefetchPdf fetches a PDF that is likely to be opened next and has the
// viewer parse it and draw its first page ahead of the click. One that may
// be opened (a file in the folder on screen) is fetched at low priority, and
// with draw false only fetched.
export function prefetchPdf(key, url, size = 0, { draw = true, priority = 'high' } = {}) {
  if (size > PREFETCH_MAX) return
  const bytes = pdfBytes(key, url, priority, size)
  // A background one is drawn when the browser is idle, never in the way of a click.
  const now = (f) => (priority === 'low' ? idle(f) : f())
  if (draw) Promise.all([bytes, loadViewer()]).then(([b, m]) => now(() => m.preopen(key, b)), () => {})
  else bytes.catch(() => {})
}

// keepPdf puts a PDF on the device in the background, for the conversations
// at the top of the inbox: opened later, it needs no network at all.
// The newest two also have their first page drawn ahead, as an opened
// conversation's are: the first PDF opened after the app starts is usually one
// of them, and drawing a first page for the first time costs a few hundred
// milliseconds (fonts, the canvas, the page's layout).
let drawnAhead = 0
export function keepPdf(key, url, size = 0) {
  if (size > KEEP_MAX) return
  const draw = drawnAhead++ < 2
  pdfBytes(key, url, 'low', size).then((bytes) => draw && loadViewer().then((m) => m.preopen(key, bytes)), () => {})
}

// openPreview shows list[at] in the overlay; the arrows step through list.
export function openPreview(spec) {
  performance.mark('os:pdf-open')
  loadViewer()
  pdfOpen.value = spec
}

// --- first-page thumbnails ------------------------------------------------------

// pdfThumb resolves to a picture of a PDF's first page (an object URL), for an
// attachment card. Drawn once per document and kept for the session.
const thumbs = new Map() // key -> Promise<string | null>
const thumbsDone = new Map() // key -> string, oldest first
export const pdfThumbNow = (key) => thumbsDone.get(key)
export function pdfThumb(key, url, size = 0) {
  if (size > PREFETCH_MAX) return Promise.resolve(null)
  if (!thumbs.has(key)) {
    const p = Promise.all([pdfBytes(key, url, 'high', size), loadViewer()])
      .then(([bytes, m]) => m.thumbnail(key, bytes))
      .then((u) => {
        thumbsDone.set(key, u)
        for (const [k, old] of thumbsDone) {
          if (thumbsDone.size <= 200) break
          thumbsDone.delete(k)
          thumbs.delete(k)
          URL.revokeObjectURL(old)
        }
        return u
      }, () => {
        thumbs.delete(key)
        return null
      })
    thumbs.set(key, p)
  }
  return thumbs.get(key)
}
export const closePdf = () => (pdfOpen.value = null)
