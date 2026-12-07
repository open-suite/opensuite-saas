// The presentation controller. A deck is a shared document held on the
// device: it opens from local storage, every edit applies at once, and the
// server relays and backs up. The view (slides.jsx) draws whatever this holds
// and calls its methods; nothing here renders. The document's shape is
// described in slides-doc.js.
import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-indexeddb'
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import * as decoding from 'lib0/decoding'
import { docs, upsertDoc, toast } from '../lib/store.js'
import { api } from '../lib/api.js'
import { DocSocket, fetchState } from '../lib/sync.js'
import { findDoc, whenCreated, isFresh } from '../lib/docs.js'
import { colorFor, newId } from '../lib/util.js'
import { W, H, themeOf, slideColors, slideVars, bounds, outer, union, shifted, between, round, isShape, frameCss, textCss, textPad, holdPicture } from './slides-model.js'
import { isBlank, forget, createTextEditor, formatAll, describeAll, rehearse as rehearseText, ySyncPluginKey, paragraphs } from './slides-text.js'
import {
  readEl, elJSON, slideJSON, writeEl, writeSlide, layoutEls, buildDeck, seedDeck, slideOrder, elsOf, deckText, deckJSON,
  placeSlides, removeSlides, relayout, retype,
} from './slides-doc.js'

const REMOTE = 'remote'
export const LOCAL = 'local'

// --- decks kept in memory ---------------------------------------------------

const warm = new Map() // deck id -> state
export function keepWarm(id, state) {
  warm.delete(id)
  warm.set(id, state)
  if (warm.size > 16) warm.delete(warm.keys().next().value)
}

let rehearsed = false
function rehearse() {
  if (rehearsed) return
  rehearsed = true
  rehearseText()
  const tmp = new Y.Doc()
  try {
    createTextEditor({ element: document.createElement('div'), fragment: tmp.getXmlFragment('t') }).destroy()
  } catch {}
  tmp.destroy()
}

// The pictures of recent decks, fetched and decoded ahead so they are in the
// first frame of an open instead of arriving after it. Held here so the
// browser keeps them decoded.
const pictures = new Map() // src -> Image
function keepPicture(src) {
  if (!src || pictures.has(src)) return
  const img = new Image()
  img.fetchPriority = 'low'
  img.src = src
  img.decode().catch(() => pictures.delete(src))
  pictures.set(src, img)
  if (pictures.size > 48) pictures.delete(pictures.keys().next().value)
}

// prewarm runs while the browser is idle: recent decks are read from the
// device into memory, and ones this device has never held are fetched, so the
// first open here is as fast as any other. Their pictures are fetched too.
export async function prewarm() {
  rehearse()
  const stored = await storedDocs()
  if (!stored) return
  for (const d of docs.value.filter((x) => x.kind === 'slides' && !x.trashed).slice(0, 6)) await warmOne(d.id, stored)
}

const storedDocs = () => indexedDB.databases().then((list) => new Set(list.map((d) => d.name)), () => null)

// warmOne holds one deck and its pictures in memory: a recent one at idle,
// or one a mail attachment was opened as before.
export async function warmOne(id, stored) {
  stored ??= await storedDocs()
  if (!stored || warm.has(id)) return
  const name = 'os-doc-' + id
  const tmp = new Y.Doc()
  const store = new IndexeddbPersistence(name, tmp)
  try {
    await store.whenSynced
    if (!stored.has(name)) {
      // One update, so it is stored as one: a deck opened meanwhile reads
      // this store too, and must not find the snapshot without its log
      // (an earlier version of the deck).
      const state = await fetchState(id)
      const all = [state.base, ...state.updates].filter((u) => u.length)
      if (all.length) Y.applyUpdate(tmp, Y.mergeUpdates(all))
    }
    if (!warm.has(id)) keepWarm(id, Y.encodeStateAsUpdate(tmp))
    tmp.getMap('slides').forEach((s) => s.get('els')?.forEach((e) => e.get('type') === 'image' && keepPicture(e.get('src'))))
  } catch {}
  await store.destroy()
  tmp.destroy()
}

function clientIds(update) {
  const dec = decoding.createDecoder(update)
  const n = decoding.readVarUint(dec)
  const ids = []
  for (let i = 0; i < n; i++) {
    ids.push(decoding.readVarUint(dec))
    decoding.readVarUint(dec)
    decoding.readVarString(dec)
  }
  return ids
}

export async function uploadImage(file) {
  const res = await api('POST', '/api/blobs?name=' + encodeURIComponent(file.name || 'image'), file, { type: file.type })
  return res.url
}

function imageSize(src) {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ w: img.naturalWidth || 640, h: img.naturalHeight || 360 })
    img.onerror = () => resolve({ w: 640, h: 360 })
    img.src = src
  })
}

// imageData reads a stored picture for a PowerPoint export (slides-pptx.js).
export async function imageData(src) {
  const blob = await (await fetch(src)).blob()
  const data = await new Promise((resolve) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result)
    r.readAsDataURL(blob)
  })
  const size = await new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight })
    img.onerror = () => resolve(null)
    img.src = data
  })
  return { data, size }
}

function base64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

// readDeck reads a .pptx file into a new presentation's first state without
// storing anything: its pictures get ids minted here (the server accepts
// them) and show from this device's copy until they are uploaded, which
// keep(id) starts as the new presentation opens. The reader loads only now.
export async function readDeck(file) {
  const { pptxToDeck } = await import('./slides-pptx.js')
  const pictures = []
  const data = await pptxToDeck(file, async (f) => {
    const id = newId(20)
    const src = '/api/blobs/' + id
    holdPicture(src, f)
    pictures.push({ id, file: f })
    return src
  })
  const tmp = new Y.Doc()
  buildDeck(tmp, data)
  const state = Y.encodeStateAsUpdate(tmp)
  tmp.destroy()
  return {
    snapshot: base64(state),
    keep: (id) => {
      keepWarm(id, state)
      for (const p of pictures) {
        api('POST', `/api/blobs?id=${p.id}&name=${encodeURIComponent(p.file.name || 'image')}`, p.file, { type: p.file.type }).catch((e) => e.status !== 409 && toast(e.message, 'error'))
      }
    },
  }
}

// --- the controller ---------------------------------------------------------

export class Deck {
  constructor(id, me, onChange) {
    const t0 = performance.now()
    this.id = id
    this.me = me
    this.onChange = onChange
    this.ydoc = new Y.Doc()
    this.local = new IndexeddbPersistence('os-doc-' + id, this.ydoc)
    // Applied before the store has opened, so it is on screen in this frame.
    if (warm.has(id)) Y.applyUpdate(this.ydoc, warm.get(id), REMOTE)
    this.slides = this.ydoc.getMap('slides')
    this.meta = this.ydoc.getMap('meta')
    this.awareness = new Awareness(this.ydoc)
    this.color = colorFor(me.id)
    this.awareness.setLocalStateField('user', { name: me.name, color: this.color, id: me.id })

    this.state = { offline: false, canEdit: true }
    this.cur = null // slide on the stage
    this.picked = new Set() // slides selected in the strip
    this.sel = new Set() // elements selected on the stage
    this.zone = 'stage' // where keys and the clipboard act: stage | strip
    this.editing = null // id of the box being typed in
    this.editor = null
    this.host = null // where the view lets the text editor live
    this.live = null // geometry of elements while they are dragged
    this.guides = null
    this.marquee = null
    this.scale = 1
    this.versions = new Map() // slide id -> counter, so thumbnails redraw only when needed
    this.cache = null
    this.pastes = 0

    this.undoer = new Y.UndoManager([this.slides, this.meta], { trackedOrigins: new Set([LOCAL, ySyncPluginKey]), captureTimeout: 400 })
    const remember = ({ stackItem }) => stackItem.meta.set('view', { cur: this.cur, sel: [...this.sel] })
    this.undoer.on('stack-item-added', remember)
    this.undoer.on('stack-item-updated', remember)
    this.undoer.on('stack-item-popped', ({ stackItem }) => {
      const v = stackItem.meta.get('view')
      if (!v || !this.slides.has(v.cur)) return
      if (this.editing && this.cur !== v.cur) this.stopEdit()
      this.cur = v.cur
      this.picked = new Set([v.cur])
      if (!this.editing) this.sel = new Set(v.sel)
      this.settle()
    })

    this.slides.observeDeep((events) => {
      this.cache = null
      for (const ev of events) {
        const p = ev.path
        if (!p.length) ev.keysChanged?.forEach((k) => this.touch(k))
        else this.touch(p[0])
        if (p[1] === 'els' && p[3] === 'text') {
          const frag = this.slides.get(p[0])?.get('els')?.get(p[2])?.get('text')
          if (frag) forget(frag)
        }
      }
      this.settle()
      this.changed()
    })
    this.meta.observe(() => this.changed())

    if (isFresh(id) && this.slides.size === 0) this.seed()
    this.settle()
    this.connect()
    this.onUnload = () => removeAwarenessStates(this.awareness, [this.ydoc.clientID], 'unload')
    addEventListener('pagehide', this.onUnload)
    // Where opening a deck spends its time, for tests/perf-slides.cjs.
    window.__slidesTiming = { t0, state: performance.now() - t0 }
  }

  touch(id) {
    this.versions.set(id, (this.versions.get(id) || 0) + 1)
  }

  changed() {
    this.onChange?.()
  }

  seed() {
    seedDeck(this.ydoc)
  }

  // --- sync -----------------------------------------------------------------

  connect() {
    const { ydoc, awareness, id } = this
    let history = []
    let first = true
    const peers = new Map()
    this.queue = []
    this.timer = null
    this.flush = () => {
      this.timer = null
      if (!this.queue.length) return
      this.sock.sendUpdate(this.queue.length === 1 ? this.queue[0] : Y.mergeUpdates(this.queue))
      this.queue = []
      this.changed()
    }
    ydoc.on('update', (update, origin) => {
      if (origin === REMOTE || origin === this.local) return
      this.queue.push(update)
      this.timer ??= setTimeout(this.flush, 50)
    })
    const announce = () => this.sock.sendAwareness(encodeAwarenessUpdate(awareness, [ydoc.clientID]))
    awareness.on('update', ({ added, updated, removed }, origin) => {
      if (origin !== REMOTE) this.sock.sendAwareness(encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed]))
      this.changed()
    })
    this.sock = new DocSocket(id, {
      hello: (peer, canEdit) => {
        this.state.canEdit = canEdit
        if (!canEdit) this.stopEdit()
        this.changed()
      },
      // The first replay is held and applied in one go when it ends: drawn
      // part by part, the deck showed its old snapshot (an earlier version)
      // before the edits since.
      base: (seq, bytes) => {
        if (!bytes.length) return
        if (first) history.push(bytes)
        else Y.applyUpdate(ydoc, bytes, REMOTE)
      },
      update: (seq, bytes) => {
        if (first) history.push(bytes)
        else Y.applyUpdate(ydoc, bytes, REMOTE)
      },
      ack: () => this.changed(),
      synced: async (seq) => {
        announce()
        if (!first) return
        first = false
        const got = history
        history = []
        if (got.length) ydoc.transact(() => got.forEach((u) => Y.applyUpdate(ydoc, u)), REMOTE)
        // Send whatever this device has that the server lacks: edits made
        // offline in an earlier session. The update always carries the
        // whole delete set, so it is sent only if it changes the server's copy.
        await this.local.whenSynced
        if (this.closed) return
        const server = new Y.Doc()
        for (const u of got) Y.applyUpdate(server, u)
        const missing = Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(server))
        const had = Y.snapshot(server)
        Y.applyUpdate(server, missing)
        const lacks = !Y.equalSnapshots(had, Y.snapshot(server))
        server.destroy()
        if (lacks) this.sock.sendUpdate(missing)
        // A long log is folded into one snapshot so the next open is quick.
        else if (got.length > 60) this.sock.sendSnapshot(seq, Y.encodeStateAsUpdate(ydoc))
        if (this.slides.size === 0 && this.state.canEdit) this.seed()
      },
      awareness: (peer, bytes) => {
        const known = peers.has(peer)
        try {
          peers.set(peer, clientIds(bytes))
          applyAwarenessUpdate(awareness, bytes, REMOTE)
        } catch {}
        if (!known) announce()
      },
      leave: (peer) => {
        removeAwarenessStates(awareness, peers.get(peer) || [], REMOTE)
        peers.delete(peer)
      },
      title: (title) => {
        const d = findDoc(id)
        if (d && d.title !== title) upsertDoc({ ...d, title })
      },
      offline: (off) => {
        this.state.offline = off
        this.changed()
      },
    }, 0, whenCreated(id))
    // Search indexes what the deck says; the server cannot read it itself.
    this.sock.text = () => this.plainText()
  }

  saved() {
    return this.sock.pending.size === 0 && this.queue.length === 0
  }

  close() {
    this.stopEdit()
    this.closed = true
    clearTimeout(this.timer)
    this.flush()
    keepWarm(this.id, Y.encodeStateAsUpdate(this.ydoc))
    removeEventListener('pagehide', this.onUnload)
    removeAwarenessStates(this.awareness, [this.ydoc.clientID], 'close')
    this.undoer.destroy()
    this.sock.close()
    this.local.destroy()
    this.ydoc.destroy()
  }

  // --- reading --------------------------------------------------------------

  order() {
    this.cache ||= slideOrder(this.slides)
    return this.cache
  }

  slide(id = this.cur) {
    return this.slides.get(id)
  }

  elMap(id, sid = this.cur) {
    return this.slides.get(sid)?.get('els')?.get(id)
  }

  el(id, sid = this.cur) {
    const m = this.elMap(id, sid)
    if (!m) return null
    const e = readEl(m)
    return this.live?.has(id) && sid === this.cur ? { ...e, ...this.live.get(id) } : e
  }

  els(sid = this.cur) {
    return elsOf(this.slides.get(sid))
  }

  selected() {
    return this.els().filter((e) => this.sel.has(e.id)).map((e) => (this.live?.has(e.id) ? { ...e, ...this.live.get(e.id) } : e))
  }

  themeId() {
    return this.meta.get('theme') || 'paper'
  }

  colors(sid = this.cur) {
    const m = this.slides.get(sid)
    return slideColors(themeOf(this.themeId()), m?.get('layout'), m?.get('bg'))
  }

  notes(sid = this.cur) {
    return this.slides.get(sid)?.get('notes')?.toString() || ''
  }

  // Everyone else looking at this deck.
  peers() {
    const out = []
    this.awareness.getStates().forEach((st, cid) => {
      if (cid !== this.awareness.clientID && st.user) out.push({ cid, user: st.user, at: st.sl || {} })
    })
    return out
  }

  // settle keeps the view state pointing at things that still exist.
  settle() {
    const order = this.order()
    if (!this.slides.has(this.cur)) {
      this.cur = order[Math.min(this.at || 0, order.length - 1)] || null
      this.sel = new Set()
    }
    this.at = Math.max(0, order.indexOf(this.cur))
    this.picked = new Set([...this.picked].filter((id) => this.slides.has(id)))
    if (this.cur) this.picked.add(this.cur)
    const els = this.slides.get(this.cur)?.get('els')
    for (const id of this.sel) if (!els?.has(id)) this.sel.delete(id)
    if (this.editing && !els?.has(this.editing)) this.stopEdit()
    this.publish()
  }

  publish() {
    const at = { slide: this.cur, sel: [...this.sel], edit: this.editing }
    const key = JSON.stringify(at)
    if (key === this.said) return
    this.said = key
    this.awareness.setLocalStateField('sl', at)
  }

  // --- moving around --------------------------------------------------------

  goto(id, mode) {
    if (!this.slides.has(id)) return
    this.stopEdit()
    const order = this.order()
    if (mode === 'range' && this.cur) {
      const [a, b] = [order.indexOf(this.cur), order.indexOf(id)].sort((x, y) => x - y)
      this.picked = new Set(order.slice(a, b + 1))
    } else if (mode === 'toggle') {
      if (this.picked.has(id) && this.picked.size > 1) {
        this.picked.delete(id)
        if (id === this.cur) id = [...this.picked][0]
      } else this.picked.add(id)
    } else if (mode !== 'keep' || !this.picked.has(id)) this.picked = new Set([id])
    if (id !== this.cur) this.sel = new Set()
    this.cur = id
    this.settle()
    this.changed()
  }

  step(n) {
    const order = this.order()
    const i = Math.max(0, Math.min(order.length - 1, order.indexOf(this.cur) + n))
    this.goto(order[i])
  }

  select(ids) {
    const next = new Set(ids)
    if (this.editing && !next.has(this.editing)) this.stopEdit()
    this.sel = next
    this.zone = 'stage'
    this.publish()
    this.changed()
  }

  pickedInOrder() {
    return this.order().filter((id) => this.picked.has(id))
  }

  // --- changing the deck ----------------------------------------------------

  // mutate makes one change to the deck. Each call is its own step for undo,
  // unless `merge` says it continues the step before (typing, nudging), or
  // is 'open': a new step that what follows at once may still join.
  mutate(fn, merge) {
    if (!this.state.canEdit) return
    if (merge !== true) this.undoer.stopCapturing()
    this.ydoc.transact(fn, LOCAL)
    if (!merge) this.undoer.stopCapturing()
  }

  // refit grows text boxes whose text no longer fits them, once the page has
  // drawn the change that made it so (a paste, a larger size, a list).
  refit(ids) {
    requestAnimationFrame(() => setTimeout(() => {
      if (this.closed || !this.host) return
      const changes = {}
      for (const id of ids) {
        const e = this.el(id)
        const dom = this.host.parentElement?.querySelector(`.sl-slide [data-el="${id}"]`)
        if (!e || !dom || e.type !== 'box' || isShape(e) || id === this.editing) continue
        const d = Math.ceil(dom.offsetHeight) - e.h
        if (d > 0.5) changes[id] = { h: e.h + d, y: e.valign === 'bottom' ? e.y - d : e.valign === 'middle' ? e.y - d / 2 : e.y }
      }
      if (Object.keys(changes).length) this.patch(changes, true)
    }, 0))
  }

  undo() {
    this.undoer.undo()
    this.changed()
  }

  redo() {
    this.undoer.redo()
    this.changed()
  }

  setTheme(id) {
    this.mutate(() => this.meta.set('theme', id))
  }

  setTransition(t) {
    this.mutate(() => this.meta.set('transition', t))
  }

  addSlide(layout = 'titleBody', after = this.cur, data) {
    const order = this.order()
    const i = order.indexOf(after)
    const a = this.slides.get(order[i])?.get('pos'), b = this.slides.get(order[i + 1])?.get('pos')
    const id = newId(10)
    this.stopEdit()
    this.mutate(() => writeSlide(this.slides, id, between(a ?? null, b ?? null), data || { layout, els: layoutEls(layout) }))
    if (this.slides.has(id)) this.goto(id)
    return id
  }

  duplicateSlides(ids = this.pickedInOrder()) {
    let last = null
    this.stopEdit()
    this.mutate(() => {
      for (const id of ids) {
        const order = this.order()
        const i = order.indexOf(id)
        const a = this.slides.get(id).get('pos'), b = this.slides.get(order[i + 1])?.get('pos')
        last = newId(10)
        writeSlide(this.slides, last, between(a, b ?? null), slideJSON(this.slides.get(id)))
        this.cache = null
      }
    })
    if (last) this.goto(last)
  }

  deleteSlides(ids = this.pickedInOrder()) {
    this.stopEdit()
    this.mutate(() => removeSlides(this.slides, ids))
  }

  // moveSlides puts the given slides, in order, before position `index`.
  moveSlides(ids, index) {
    const before = this.order().slice(0, index).filter((id) => !ids.includes(id)).length
    this.mutate(() => placeSlides(this.slides, ids, before))
  }

  setLayout(layout, sid = this.cur) {
    const slide = this.slides.get(sid)
    if (!slide) return
    this.stopEdit()
    this.mutate(() => relayout(slide, layout))
  }

  setBackground(color, sid = this.cur) {
    this.mutate(() => (color ? this.slides.get(sid).set('bg', color) : this.slides.get(sid).delete('bg')))
  }

  setNotes(text, sid = this.cur) {
    const y = this.slides.get(sid)?.get('notes')
    if (!y || y.toString() === text) return
    this.mutate(() => retype(y, text), true)
  }

  topZ() {
    return Math.max(0, ...this.els().map((e) => e.z || 0))
  }

  // free finds a spot for a new element that is not exactly on top of one
  // already there.
  free(x, y) {
    const taken = this.els().map((e) => bounds(e))
    while (taken.some((b) => Math.abs(b.x - x) < 4 && Math.abs(b.y - y) < 4) && x < W - 120 && y < H - 120) {
      x += 24
      y += 24
    }
    return [x, y]
  }

  add(data, merge) {
    const id = newId(8)
    this.stopEdit()
    this.mutate(() => writeEl(this.slide().get('els'), { ...data, id, z: this.topZ() + 1 }), merge)
    if (this.elMap(id)) this.select([id])
    return id
  }

  addText(text) {
    const [x, y] = this.free(W / 2 - 260, H / 2 - 40)
    const id = this.add({ type: 'box', shape: 'none', x, y, w: 520, h: 50, rot: 0, valign: 'top', text: text ? paragraphs(...text.split(/\r?\n/)) : undefined }, text ? 'open' : undefined)
    if (text) this.refit([id])
    else this.startEdit(id)
    return id
  }

  addShape(shape) {
    if (shape === 'line' || shape === 'arrow') {
      const [x, y] = this.free(W / 2 - 200, H / 2)
      return this.add({ type: 'line', x1: x, y1: y, x2: x + 400, y2: y, stroke: 'ink', sw: 4, head: shape === 'arrow' ? 'end' : 'none' })
    }
    const size = shape === 'ellipse' ? [240, 240] : [320, 200]
    const [x, y] = this.free(W / 2 - size[0] / 2, H / 2 - size[1] / 2)
    return this.add({ type: 'box', shape, x, y, w: size[0], h: size[1], rot: 0, valign: 'middle', fill: 'accent' })
  }

  // addImage uploads a picture. It fills the selected empty picture frame if
  // there is one, and otherwise lands in the middle of the slide.
  async addImage(file, into) {
    if (!this.state.canEdit) return
    try {
      const sid = this.cur
      const local = URL.createObjectURL(file)
      const [src, size] = await Promise.all([uploadImage(file), imageSize(local)])
      URL.revokeObjectURL(local)
      if (!this.slides.has(sid)) return
      if (sid !== this.cur) this.goto(sid)
      const target = into || this.selected().find((e) => e.type === 'image' && !e.src)?.id
      if (target && this.elMap(target)) {
        this.mutate(() => this.elMap(target).set('src', src))
        return this.select([target])
      }
      const k = Math.min(1, 720 / size.w, 480 / size.h)
      const w = Math.round(size.w * k), h = Math.round(size.h * k)
      const [x, y] = this.free(Math.round((W - w) / 2), Math.round((H - h) / 2))
      this.add({ type: 'image', src, alt: file.name || '', x, y, w, h, rot: 0 })
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  // patch applies { id: changes } to elements of the current slide.
  patch(changes, merge) {
    const entries = changes instanceof Map ? [...changes] : Object.entries(changes)
    this.mutate(() => {
      for (const [id, p] of entries) {
        const m = this.elMap(id)
        if (!m) continue
        for (const [k, v] of Object.entries(p)) {
          if (v === undefined || v === null) m.delete(k)
          else m.set(k, typeof v === 'number' ? round(v) : v)
        }
      }
    }, merge)
  }

  patchSelected(p) {
    this.patch(Object.fromEntries([...this.sel].map((id) => [id, p])))
  }

  remove(ids = [...this.sel]) {
    this.stopEdit()
    this.mutate(() => {
      const els = this.slide()?.get('els')
      for (const id of ids) els?.delete(id)
    })
  }

  duplicate(ids = [...this.sel], shift = 24) {
    const made = []
    this.stopEdit()
    this.mutate(() => {
      const els = this.slide().get('els')
      let z = this.topZ()
      for (const e of this.els().filter((x) => ids.includes(x.id))) {
        const id = newId(8)
        writeEl(els, { ...elJSON(els.get(e.id)), ...shifted(e, shift, shift), id, z: ++z })
        made.push(id)
      }
    })
    if (made.length) this.select(made)
    return made
  }

  // arrange changes what is in front of what: front | back | forward | backward.
  arrange(how) {
    const all = this.els()
    const chosen = all.filter((e) => this.sel.has(e.id))
    if (!chosen.length) return
    const changes = {}
    if (how === 'front') {
      let z = this.topZ()
      for (const e of chosen) changes[e.id] = { z: ++z }
    } else if (how === 'back') {
      let z = Math.min(...all.map((e) => e.z || 0)) - chosen.length
      for (const e of chosen) changes[e.id] = { z: z++ }
    } else {
      const list = how === 'forward' ? [...all].reverse() : all
      for (let i = 1; i < list.length; i++) {
        if (this.sel.has(list[i].id) && !this.sel.has(list[i - 1].id)) {
          const mine = changes[list[i].id]?.z ?? list[i].z, theirs = changes[list[i - 1].id]?.z ?? list[i - 1].z
          changes[list[i].id] = { z: theirs }
          changes[list[i - 1].id] = { z: mine }
          ;[list[i], list[i - 1]] = [list[i - 1], list[i]]
        }
      }
    }
    this.patch(changes)
  }

  // align lines elements up: with the slide when one is selected, with each
  // other when several are.
  align(how) {
    const chosen = this.selected()
    if (!chosen.length) return
    const frame = chosen.length > 1 ? union(chosen.map(outer)) : { x: 0, y: 0, w: W, h: H }
    const changes = {}
    for (const e of chosen) {
      const b = outer(e)
      const dx = how === 'left' ? frame.x - b.x : how === 'center' ? frame.x + frame.w / 2 - (b.x + b.w / 2) : how === 'right' ? frame.x + frame.w - (b.x + b.w) : 0
      const dy = how === 'top' ? frame.y - b.y : how === 'middle' ? frame.y + frame.h / 2 - (b.y + b.h / 2) : how === 'bottom' ? frame.y + frame.h - (b.y + b.h) : 0
      changes[e.id] = shifted(e, dx, dy)
    }
    this.patch(changes)
  }

  // distribute spaces three or more elements evenly along an axis.
  distribute(axis) {
    const chosen = this.selected().map((e) => ({ e, b: outer(e) }))
    if (chosen.length < 3) return
    const [at, size] = axis === 'x' ? ['x', 'w'] : ['y', 'h']
    chosen.sort((p, q) => p.b[at] - q.b[at])
    const first = chosen[0].b, last = chosen[chosen.length - 1].b
    const gap = (last[at] + last[size] - first[at] - chosen.reduce((s, c) => s + c.b[size], 0)) / (chosen.length - 1)
    let pos = first[at]
    const changes = {}
    for (const c of chosen) {
      const d = pos - c.b[at]
      changes[c.e.id] = axis === 'x' ? shifted(c.e, d, 0) : shifted(c.e, 0, d)
      pos += c.b[size] + gap
    }
    this.patch(changes)
  }

  nudge(dx, dy) {
    this.patch(Object.fromEntries(this.selected().map((e) => [e.id, shifted(e, dx, dy)])), true)
  }

  // --- clipboard ------------------------------------------------------------

  copy() {
    if (this.zone === 'strip') {
      const slides = this.pickedInOrder().map((id) => slideJSON(this.slides.get(id)))
      return { t: 'slides', slides, plain: slides.map((s) => s.els.map((e) => plainOf(e)).filter(Boolean).join('\n')).join('\n\n') }
    }
    if (!this.sel.size) return null
    const els = this.els().filter((e) => this.sel.has(e.id)).map((e) => elJSON(this.elMap(e.id)))
    this.pastes = 0
    return { t: 'els', from: this.id + '/' + this.cur, els, plain: els.map(plainOf).filter(Boolean).join('\n') }
  }

  paste(data) {
    if (!data || !this.state.canEdit) return
    if (data.t === 'slides') {
      let after = this.pickedInOrder().pop() || this.cur
      for (const s of data.slides) after = this.addSlide(s.layout, after, s)
      return
    }
    if (data.t !== 'els') return
    const shift = data.from === this.id + '/' + this.cur ? 24 * ++this.pastes : 0
    const made = []
    this.stopEdit()
    this.mutate(() => {
      const els = this.slide().get('els')
      let z = this.topZ()
      for (const e of data.els) {
        const id = newId(8)
        writeEl(els, { ...e, ...shifted(e, shift, shift), id, z: ++z })
        made.push(id)
      }
    }, 'open')
    if (made.length) this.select(made)
    this.refit(made)
  }

  // --- typing in a box ------------------------------------------------------

  // placeHost keeps the live editor exactly over the box it edits.
  placeHost() {
    if (!this.host || !this.inner) return
    const e = this.el(this.editing)
    if (!e) return
    const colors = this.colors()
    this.host.style.cssText = frameCss(e) + slideVars(themeOf(this.themeId()), colors)
    this.inner.style.cssText = textCss(e, this.slide().get('layout'), colors)
  }

  // startEdit puts the caret into a box, in the same task as the click or key
  // that asked for it. opts: { all, point: {left, top}, insert }
  startEdit(id, opts = {}) {
    if (this.editing === id) return this.editor
    this.stopEdit()
    const m = this.elMap(id)
    if (!m || m.get('type') !== 'box' || !this.state.canEdit || !this.host) return null
    this.sel = new Set([id])
    this.zone = 'stage'
    this.editing = id
    this.inner = document.createElement('div')
    this.inner.className = 'sl-box-text'
    this.host.append(this.inner)
    this.host.hidden = false
    this.placeHost()
    this.editor = createTextEditor({
      element: this.inner, fragment: m.get('text'), awareness: this.awareness,
      keys: { undo: () => this.undo(), redo: () => this.redo(), exit: () => this.stopEdit(true) },
      onChange: () => {
        this.fit()
        this.changed()
      },
    })
    const view = this.editor.view
    view.focus()
    const at = opts.point && view.posAtCoords(opts.point)
    if (opts.all) this.editor.commands.selectAll()
    else if (at) this.editor.commands.setTextSelection(at.pos)
    else this.editor.commands.focus('end')
    if (opts.insert) this.editor.commands.insertContent(opts.insert)
    this.publish()
    this.changed()
    return this.editor
  }

  // fit lets a text box grow with what is typed into it.
  fit() {
    if (!this.editor || !this.inner) return
    const e = this.el(this.editing)
    if (!e || isShape(e)) return
    const need = Math.ceil(this.editor.view.dom.offsetHeight + textPad(e)[0] * 2)
    if (need <= e.h + 0.5) return
    const d = need - e.h
    const y = e.valign === 'bottom' ? e.y - d : e.valign === 'middle' ? e.y - d / 2 : e.y
    this.patch({ [e.id]: { h: need, y } }, true)
    this.placeHost()
  }

  stopEdit(refocus) {
    if (!this.editor) return
    const id = this.editing
    const m = this.elMap(id)
    this.editor.destroy()
    this.inner.remove()
    this.editor = this.inner = this.editing = null
    if (this.host) this.host.hidden = true
    if (m) {
      const frag = m.get('text')
      forget(frag)
      // A loose text box that was left empty is not worth keeping.
      if (!m.get('role') && !isShape(readEl(m)) && !m.get('fill') && isBlank(frag)) {
        this.mutate(() => this.slide()?.get('els').delete(id))
        this.sel.delete(id)
      }
    }
    if (refocus) this.host?.closest('.sl-area')?.focus()
    this.publish()
    this.changed()
  }

  boxes() {
    return this.selected().filter((e) => e.type === 'box')
  }

  // format runs a text command on the caret's selection, or on the whole
  // text of every selected box when nobody is typing.
  format(run) {
    if (!this.state.canEdit) return
    if (this.editor) run(this.editor.chain().focus()).run()
    else {
      this.undoer.stopCapturing()
      for (const e of this.boxes()) formatAll(e.text, run)
      this.refit(this.boxes().map((e) => e.id))
    }
    this.changed()
  }

  // formatting reports what the toolbar should show as active.
  formatting() {
    const ed = this.editor
    if (ed) {
      const style = ed.getAttributes('textStyle')
      return {
        bold: ed.isActive('bold'), italic: ed.isActive('italic'), underline: ed.isActive('underline'), link: ed.isActive('link'),
        size: parseFloat(style.fontSize) || null, color: style.color || null, font: style.fontFamily || null,
        align: ed.getAttributes('paragraph').textAlign || null, bullet: ed.isActive('bulletList'), ordered: ed.isActive('orderedList'),
      }
    }
    const box = this.boxes()[0]
    return box ? describeAll(box.text) : null
  }

  // --- whole deck as data (export, presenting) ------------------------------

  // plainText is the deck as words only, slide by slide with its notes: what
  // a search index wants.
  plainText() {
    return deckText(this.slides)
  }

  toJSON() {
    return deckJSON(this.slides, this.meta)
  }
}

const plainOf = (e) => (e.type === 'box' ? (e.text || []).map(nodeText).join('\n') : '')
function nodeText(n) {
  if (n.type === 'text') return n.text || ''
  return (n.content || []).map(nodeText).join(n.type === 'paragraph' ? '' : '\n')
}
