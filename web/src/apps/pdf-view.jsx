// The PDF viewer: pages drawn by pdf.js in a worker of our own, first page
// first, the rest as they are scrolled towards. This chunk is fetched while
// the app is idle (lib/pdf.js warmPdf) and rehearses once on a tiny document,
// so opening a real one meets warm code; documents likely to be opened are
// parsed ahead (preopen). Nothing here talks to the network except to read
// the font, colour and image-decoder data pdf.js asks for, from our origin.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { ChevronUp, ChevronDown, ZoomIn, ZoomOut, Maximize2, Printer, FileWarning, Download } from 'lucide-preact'
import * as pdfjs from 'pdfjs-dist'
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker'
import './pdf.css'
import { cachedPdf, pdfBytes } from '../lib/pdf.js'
import { DownloadLink, IconButton, Empty, Failed, Loading, keepFocus } from '../ui.jsx'

const UNIT = 96 / 72 // CSS pixels per PDF point: zoom 1 is the page at its printed size
const AUTO_MAX = 1.25 // "fit" never enlarges a page past this
const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]
const MAX_ZOOM = ZOOMS[ZOOMS.length - 1]
const MAX_PIXELS = 16e6 // per canvas; a deep zoom draws at a lower resolution

const options = {
  cMapUrl: __PDFJS__ + '/cmaps/',
  standardFontDataUrl: __PDFJS__ + '/standard_fonts/',
  wasmUrl: __PDFJS__ + '/wasm/',
  iccUrl: __PDFJS__ + '/iccs/',
  isEvalSupported: false, // the app's policy forbids eval; pdf.js has a fallback
  enableXfa: false,
}

// One worker for every document, handed to each getDocument: a task given its
// worker never destroys it, so freeing one document cannot break the opening
// of another ("the worker is being destroyed").
let worker = null
function start() {
  worker ??= new pdfjs.PDFWorker({ port: new PdfWorker({ name: 'pdf' }) })
  return worker
}
const open = (data) => pdfjs.getDocument({ ...options, worker: start(), data })

// --- open documents -------------------------------------------------------------
//
// A few parsed documents are kept, keyed like the byte cache, so reopening one
// or opening one parsed ahead skips straight to drawing.

const docs = new Map() // key -> { p: Promise<PDFDocumentProxy>, users }

function entry(key, bytes) {
  let e = docs.get(key)
  if (e) docs.delete(key)
  else {
    // pdf.js takes ownership of the buffer it is given; the cache keeps its own.
    const task = open(bytes.slice())
    e = { key, p: task.promise.then(async (doc) => { await doc.getPage(1); return doc }), users: 0 }
    e.p.catch(() => docs.get(e.key) === e && docs.delete(e.key))
  }
  docs.set(key, e)
  for (const [k, old] of docs) {
    if (docs.size <= 4) break
    if (old.users === 0 && k !== key) {
      docs.delete(k)
      ahead.delete(k)
      // pdf.js frees a document through the task that loaded it.
      old.p.then((d) => d.loadingTask.destroy(), () => {})
    }
  }
  return e
}

// fitZoom is the zoom at which a page fills a view this wide, never past
// AUTO_MAX: what a document opens at.
const fitZoom = (base, width) => Math.max(0.25, Math.min(AUTO_MAX, (width - 48) / (base.width * UNIT)))

// paint draws a page into a new canvas, sharp on high-density screens.
function paint(page, scale) {
  const vp = page.getViewport({ scale })
  let ratio = Math.min(devicePixelRatio || 1, 2)
  if (vp.width * vp.height * ratio * ratio > MAX_PIXELS) ratio = Math.sqrt(MAX_PIXELS / (vp.width * vp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.floor(vp.width * ratio)
  canvas.height = Math.floor(vp.height * ratio)
  const task = page.render({ canvas, viewport: vp, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] })
  return { canvas, task, vp }
}

// First pages drawn ahead, at the size a full-window view will show them;
// used once, by the next opening of that document. One still being drawn is
// there too: a click soon after a hover waits for it rather than drawing the
// same page a second time beside it.
const ahead = new Map() // key -> { scale, canvas: Promise<canvas | null> }

// preopen parses a document likely to be opened next and draws its first page.
// The entry's key is read after each wait: a held upload is renamed meanwhile.
export function preopen(key, bytes) {
  const e = entry(key, bytes)
  e.p.then(async (doc) => {
    // Already open on screen (clicked before the bytes came): it draws its own.
    if (ahead.has(e.key) || e.users) return
    const page = await doc.getPage(1)
    if (e.users) return
    if (ahead.has(e.key) || e.users) return
    const scale = fitZoom(page.getViewport({ scale: 1 }), innerWidth) * UNIT
    const { canvas, task } = paint(page, scale)
    const pre = { scale, canvas: task.promise.then(() => canvas, () => null) }
    keepAhead(e.key, pre)
    if (!(await pre.canvas) && ahead.get(e.key) === pre) ahead.delete(e.key)
  }).catch(() => {})
}

function keepAhead(key, pre) {
  ahead.set(key, pre)
  for (const k of ahead.keys()) if (ahead.size > 3) ahead.delete(k)
}

// rename moves a parsed document, and its page drawn ahead, to another key
// (lib/pdf.js holdPdf); to null lets it go.
export function rename(from, to) {
  const e = docs.get(from)
  const pre = ahead.get(from)
  docs.delete(from)
  ahead.delete(from)
  if (!to) {
    if (e && !e.users) e.p.then((d) => d.loadingTask.destroy(), () => {})
    return
  }
  if (e) {
    e.key = to
    docs.set(to, e)
  }
  if (pre) ahead.set(to, pre)
}

// thumbnail draws a document's first page `width` CSS pixels wide and returns
// it as an image URL, for an attachment card.
export async function thumbnail(key, bytes, width = 240) {
  const doc = await entry(key, bytes).p
  const page = await doc.getPage(1)
  const { canvas, task } = paint(page, width / page.getViewport({ scale: 1 }).width)
  await task.promise
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'))
  if (!blob) throw new Error('no thumbnail')
  return URL.createObjectURL(blob)
}

// --- warming up -------------------------------------------------------------------

function tinyPdf() {
  const text = 'BT /F1 18 Tf 20 40 Td (Open Suite) Tj ET 0.1 0.4 0.9 rg 10 10 60 18 re f'
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const at = objs.map((o, i) => {
    const off = out.length
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
    return off
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

let warmed = null
// warm starts the worker and draws a tiny document once, off screen.
export function warm() {
  warmed ??= (async () => {
    const task = open(tinyPdf())
    const page = await (await task.promise).getPage(1)
    const viewport = page.getViewport({ scale: 2 })
    const canvas = document.createElement('canvas')
    canvas.width = viewport.width
    canvas.height = viewport.height
    await page.render({ canvas, viewport }).promise
    await task.destroy()
  })().catch(() => {})
  return warmed
}

// --- drawing pages ------------------------------------------------------------------

// Pages draws a document into a host element: a sized box per page, canvases
// only for the pages near the view.
class Pages {
  constructor(doc, host, scroller, onChange) {
    Object.assign(this, { doc, host, scroller, onChange, zoom: null, at: 0, near: new Set(), els: [] })
    this.count = doc.numPages
  }

  async start(first, key) {
    this.base = first.getViewport({ scale: 1 })
    this.pages = [first]
    const frag = document.createDocumentFragment()
    for (let i = 0; i < this.count; i++) {
      const el = document.createElement('div')
      el.className = 'pdf-page'
      el.dataset.n = i + 1
      this.els.push(el)
      frag.append(el)
    }
    this.host.replaceChildren(frag)
    this.scale = this.scaleFor()
    this.size()
    const pre = ahead.get(key)
    ahead.delete(key)
    const canvas = pre && Math.abs(pre.scale - this.scale) < 1e-6 && (await pre.canvas)
    if (this.stopped) return
    if (canvas) {
      this.els[0].append(canvas)
      this.els[0].drawn = this.scale
    } else await this.draw(0)
    // The pages around it are drawn once the first is on screen, so the frame
    // that shows it does not wait for them.
    requestAnimationFrame(() => setTimeout(() => this.stopped || this.watch()))
  }

  fit() {
    return fitZoom(this.base, this.scroller.clientWidth)
  }

  scaleFor() {
    return (this.zoom ?? this.fit()) * UNIT
  }

  // size gives every page box its size at the current scale; pages not yet
  // read are assumed to be like the first.
  size() {
    this.els.forEach((el, i) => {
      const vp = (this.pages[i] || this.pages[0]).getViewport({ scale: this.scale })
      el.style.width = Math.floor(vp.width) + 'px'
      el.style.height = Math.floor(vp.height) + 'px'
    })
  }

  async draw(i) {
    const el = this.els[i]
    const scale = this.scale
    if (!el || el.drawn === scale || el.task?.scale === scale) return
    el.task?.cancel()
    const page = (this.pages[i] ??= await this.doc.getPage(i + 1))
    if (scale !== this.scale) return
    const { canvas, task, vp } = paint(page, scale)
    el.style.width = Math.floor(vp.width) + 'px'
    el.style.height = Math.floor(vp.height) + 'px'
    task.scale = scale
    el.task = task
    try {
      await task.promise
    } catch (e) {
      if (e?.name === 'RenderingCancelledException') return
      throw e
    } finally {
      if (el.task === task) el.task = null
    }
    // Drawn off screen and swapped in whole, so a zoom never flashes blank.
    el.replaceChildren(canvas)
    el.drawn = scale
  }

  free(i) {
    const el = this.els[i]
    el.task?.cancel()
    el.drawn = 0
    el.replaceChildren()
  }

  watch() {
    this.io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const i = e.target.dataset.n - 1
        if (e.isIntersecting) {
          this.near.add(i)
          this.draw(i).catch(() => {})
        } else {
          this.near.delete(i)
          this.free(i)
        }
      }
    }, { root: this.scroller, rootMargin: '150% 0px' })
    this.els.forEach((el) => this.io.observe(el))
    this.onScroll = () => {
      if (this.ticking) return
      this.ticking = requestAnimationFrame(() => {
        this.ticking = 0
        this.track()
      })
    }
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true })
    this.ro = new ResizeObserver(() => {
      if (this.zoom === null && !this.pinch && Math.abs(this.scaleFor() - this.scale) > 0.01) this.rescale()
    })
    this.ro.observe(this.scroller)
    this.touch()
  }

  // touch zooms with two fingers and with a double tap. The browser's own
  // pinch is off here (pdf.css): it enlarges the whole app, tools included,
  // and dragging then scrolls the document instead of moving the view.
  // While the fingers move, the drawn pages are only stretched; they are laid
  // out and drawn sharp once, when the fingers lift. One finger scrolls
  // natively in both directions.
  touch() {
    this.touching = new AbortController()
    const on = (type, fn) => this.scroller.addEventListener(type, fn, { passive: false, signal: this.touching.signal })
    const point = (t) => {
      const r = this.scroller.getBoundingClientRect()
      return { x: t.clientX - r.left, y: t.clientY - r.top }
    }
    const fingers = (e) => {
      const a = point(e.touches[0])
      const b = point(e.touches[1])
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) }
    }
    const stop = (e) => e.cancelable && e.preventDefault()
    let drag = null // the finger still down after a pinch: it goes on moving the page
    let press = null // one finger down, perhaps a tap
    let tapped = null // the last tap

    on('touchstart', (e) => {
      press = e.touches.length === 1 ? { ...point(e.touches[0]), t: e.timeStamp } : null
      if (e.touches.length < 2) return
      stop(e)
      tapped = null
      if (!this.pinch) this.startPinch(fingers(e))
    })
    on('touchmove', (e) => {
      if (this.pinch && e.touches.length > 1) {
        stop(e)
        this.movePinch(fingers(e))
        return
      }
      const p = point(e.touches[0])
      if (press && Math.hypot(p.x - press.x, p.y - press.y) > 10) press = null
      if (drag && e.cancelable) {
        e.preventDefault()
        this.scroller.scrollBy(drag.x - p.x, drag.y - p.y)
        drag = p
      }
    })
    on('touchend', (e) => {
      if (this.pinch) {
        if (e.touches.length < 2) this.endPinch()
        drag = e.touches.length === 1 ? point(e.touches[0]) : null
        return
      }
      drag = null
      const tap = press && e.timeStamp - press.t < 250 ? press : null
      press = null
      if (tap && tapped && tap.t - tapped.t < 350 && Math.hypot(tap.x - tapped.x, tap.y - tapped.y) < 30) {
        stop(e)
        tapped = null
        const fit = this.fit()
        this.zoom = this.scale / UNIT > fit * 1.04 ? null : Math.min(MAX_ZOOM, fit * 2.5)
        this.rescale(tap)
      } else tapped = tap
    })
    on('touchcancel', () => {
      if (this.pinch) this.endPinch()
      drag = press = tapped = null
    })
  }

  startPinch(f) {
    const { scrollLeft, scrollTop } = this.scroller
    this.pinch = {
      from: f, at: f, by: 1, zoom: this.scale / UNIT,
      held: this.hold(f), // what is under the fingers stays under them
      x: f.x + scrollLeft, y: f.y + scrollTop,
    }
    this.host.style.transformOrigin = '0 0'
  }

  movePinch(f) {
    const p = this.pinch
    const zoom = Math.max(Math.min(this.fit(), ZOOMS[0]), Math.min(MAX_ZOOM, p.zoom * f.apart / p.from.apart))
    p.by = zoom / p.zoom
    p.at = f
    const { scrollLeft, scrollTop } = this.scroller
    this.host.style.transform = `translate(${f.x + scrollLeft - p.x * p.by}px, ${f.y + scrollTop - p.y * p.by}px) scale(${p.by})`
  }

  endPinch() {
    const p = this.pinch
    this.pinch = null
    this.host.style.transform = this.host.style.transformOrigin = ''
    const zoom = p.zoom * p.by
    this.zoom = Math.abs(zoom / this.fit() - 1) < 0.04 ? null : zoom
    this.rescale(p.at, p.held)
  }

  // track works out which page is being read: the one across the upper third.
  track() {
    const line = this.scroller.scrollTop + this.scroller.clientHeight / 3
    let at = 0
    for (let i = 0; i < this.els.length; i++) {
      if (this.els[i].offsetTop > line) break
      at = i
    }
    if (at !== this.at) {
      this.at = at
      this.onChange()
    }
  }

  // hold names the spot of the document at a point of the view: a page and
  // how far across and down it, which survives a change of scale.
  hold({ x, y }) {
    const left = this.scroller.scrollLeft + x
    const top = this.scroller.scrollTop + y
    const el = this.els.findLast((p) => p.offsetTop <= top) || this.els[0]
    return { el, x: (left - el.offsetLeft) / el.offsetWidth, y: (top - el.offsetTop) / el.offsetHeight }
  }

  // rescale lays the pages out at the current zoom with the spot `held` at
  // the point `at` of the view: unless told otherwise, the top middle stays.
  rescale(at = { x: this.scroller.clientWidth / 2, y: 0 }, held = this.hold(at)) {
    this.scale = this.scaleFor()
    this.size()
    const { el } = held
    this.scroller.scrollLeft = el.offsetLeft + held.x * el.offsetWidth - at.x
    this.scroller.scrollTop = el.offsetTop + held.y * el.offsetHeight - at.y
    for (const i of this.near) this.draw(i).catch(() => {})
    this.onChange()
  }

  setZoom(z) {
    this.zoom = z
    this.rescale()
  }

  stepZoom(dir) {
    const now = this.scale / UNIT
    const next = dir > 0 ? ZOOMS.find((z) => z > now + 0.001) : [...ZOOMS].reverse().find((z) => z < now - 0.001)
    if (next) this.setZoom(next)
  }

  go(i) {
    i = Math.max(0, Math.min(this.count - 1, i))
    this.scroller.scrollTop = this.els[i].offsetTop - 12
    this.at = i
    this.onChange()
  }

  // print draws every page at print resolution into images the print
  // stylesheet shows on their own.
  async print() {
    const box = document.createElement('div')
    box.className = 'pdf-print'
    for (let i = 0; i < this.count; i++) {
      const page = (this.pages[i] ??= await this.doc.getPage(i + 1))
      const vp = page.getViewport({ scale: 150 / 72 })
      const canvas = document.createElement('canvas')
      canvas.width = Math.floor(vp.width)
      canvas.height = Math.floor(vp.height)
      await page.render({ canvas, viewport: vp, intent: 'print' }).promise
      const img = new Image()
      img.src = URL.createObjectURL(await new Promise((r) => canvas.toBlob(r)))
      await img.decode().catch(() => {})
      box.append(img)
    }
    document.body.append(box)
    document.documentElement.classList.add('pdf-printing')
    const done = () => {
      removeEventListener('afterprint', done)
      document.documentElement.classList.remove('pdf-printing')
      box.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src))
      box.remove()
    }
    addEventListener('afterprint', done)
    window.print()
  }

  stop(key) {
    this.stopped = true
    // The first page is kept for the next opening, which is often soon.
    const first = this.els[0]
    const canvas = first?.drawn === this.scale && first.querySelector('canvas')
    if (canvas && this.zoom === null) keepAhead(key, { scale: this.scale, canvas: Promise.resolve(canvas) })
    this.io?.disconnect()
    this.ro?.disconnect()
    this.touching?.abort()
    this.scroller.removeEventListener('scroll', this.onScroll)
    cancelAnimationFrame(this.ticking)
    this.els.forEach((el) => el.task?.cancel())
  }
}

// PdfPages shows the PDF at src. cacheKey names its bytes in lib/pdf.js.
// turnPages: the left and right arrows turn pages (where they do not already
// move between files).
export function PdfPages({ src, cacheKey, name, size = 0, download, turnPages = true }) {
  const scroller = useRef()
  const host = useRef()
  const view = useRef(null)
  const [, setTick] = useState(0)
  const [failed, setFailed] = useState(null) // { why, again: worth another try }
  const [attempt, setAttempt] = useState(0)
  const [drawn, setDrawn] = useState(false)
  const [printing, setPrinting] = useState(false)

  // The first page is wanted in the very next frame: no state round trip
  // before the work starts.
  useLayoutEffect(() => {
    let live = true
    let held = null
    setDrawn(false)
    ;(async () => {
      const bytes = cachedPdf(cacheKey) || (await pdfBytes(cacheKey, src, 'high', size))
      if (!live) return
      held = entry(cacheKey, bytes)
      held.users++
      const doc = await held.p
      const first = await doc.getPage(1)
      if (!live) return
      const v = new Pages(doc, host.current, scroller.current, () => setTick((t) => t + 1))
      view.current = v
      await v.start(first, cacheKey)
      if (!live) return
      host.current.dataset.ready = '1'
      performance.mark('os:pdf-painted')
      setDrawn(true)
    })().catch((e) => {
      if (!live) return
      if (e?.status !== undefined) setFailed({ why: e.message, again: true })
      else setFailed({ why: e?.name === 'PasswordException' ? 'This PDF is protected with a password. Download it to open it.' : "This PDF couldn't be shown. Download it to open it on your device." })
    })
    return () => {
      live = false
      view.current?.stop(cacheKey)
      view.current = null
      if (held) held.users--
    }
  }, [cacheKey, src, attempt])

  useEffect(() => {
    const onKey = (e) => {
      const v = view.current
      if (!v || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input, textarea, select, [contenteditable], .modal')) return
      const k = e.key
      if (k === 'PageDown' || (turnPages && k === 'ArrowRight')) v.go(v.at + 1)
      else if (k === 'PageUp' || (turnPages && k === 'ArrowLeft')) v.go(v.at - 1)
      else if (k === 'ArrowDown') scroller.current.scrollBy(0, 60)
      else if (k === 'ArrowUp') scroller.current.scrollBy(0, -60)
      else if (k === 'Home') v.go(0)
      else if (k === 'End') v.go(v.count - 1)
      else if (k === '+' || k === '=') v.stepZoom(1)
      else if (k === '-') v.stepZoom(-1)
      else if (k === '0') v.setZoom(null)
      else return
      e.preventDefault()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [turnPages])

  const v = view.current
  const doPrint = async () => {
    setPrinting(true)
    try {
      await v.print()
    } finally {
      setPrinting(false)
    }
  }
  if (failed?.again) {
    return <div class="preview-stage"><Failed why={failed.why} onRetry={() => { setFailed(null); setAttempt((n) => n + 1) }} /></div>
  }
  if (failed) {
    return (
      <div class="preview-stage">
        <Empty icon={FileWarning} title={failed.why} text={name}>
          {download && <DownloadLink class="btn btn-primary" href={download} name={name} size={size}><Download size={16} /> Download</DownloadLink>}
        </Empty>
      </div>
    )
  }
  return (
    <div class="pdf-view">
      <div class="pdf-scroll" ref={scroller}>
        <div class="pdf-sheet"><div class="pdf-pages" ref={host} aria-label={name} /></div>
      </div>
      {!drawn && <Loading from={cacheKey} name={name} class="loading-over" />}
      {v && (
        <div class="pdf-tools" onMouseDown={keepFocus}>
          <IconButton icon={ChevronUp} label="Previous page (Page Up)" disabled={v.at === 0} onClick={() => v.go(v.at - 1)} />
          <span class="pdf-at" aria-live="polite">{v.at + 1} / {v.count}</span>
          <IconButton icon={ChevronDown} label="Next page (Page Down)" disabled={v.at >= v.count - 1} onClick={() => v.go(v.at + 1)} />
          <span class="pdf-sep" />
          <IconButton icon={ZoomOut} label="Zoom out (−)" onClick={() => v.stepZoom(-1)} />
          <button class="pdf-zoom" title="Fit to the window (0)" onClick={() => v.setZoom(null)}>{Math.round((v.scale / UNIT) * 100)}%</button>
          <IconButton icon={ZoomIn} label="Zoom in (+)" onClick={() => v.stepZoom(1)} />
          <IconButton icon={Maximize2} label="Fit to the window (0)" active={v.zoom === null} onClick={() => v.setZoom(null)} />
          <span class="pdf-sep" />
          <IconButton icon={Printer} label="Print" disabled={printing} onClick={doPrint} />
        </div>
      )}
    </div>
  )
}
