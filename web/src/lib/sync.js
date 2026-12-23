// Client side of the document sync protocol (see server/docs.go). One class
// serves every editor: it delivers the server's ordered log, tags each local
// update with an id, resends anything unacknowledged after a reconnect and
// recognises its own updates when they come back.
//
// Text documents and slides send UPDATE frames: Yjs updates, which merge in
// any order. A spreadsheet's updates only mean something in the server's
// order, so it is opened `ordered` and sends EDIT frames, which also say
// which sequence the edit was made on. The server stores each id for good
// (server/docops.go), so a frame resent days later is acknowledged, not
// stored again, and one made on a state too old to tell is refused (STALE).

import { beforeUpdate } from './update.js'
import { idle } from './util.js'

const UPDATE = 1, AWARENESS = 2, SNAPSHOT = 3, SYNCED = 4, ACK = 5, BASE = 6, LEAVE = 7, HELLO = 8, TITLE = 9
const TEXT = 10 // the document's plain text, for the server's search index
const TEXT_EVERY = 120000 // ms: an open editor sends its text at most this often
const EDIT = 11 // c->s: base seq, op id, data: an ordered update
const STALE = 12 // s->c: op id: that update was refused
// The hello's last byte: the role this connection was opened with.
const roles = { 111: 'owner', 101: 'edit', 99: 'comment', 118: 'view' }
const OFFLINE_AFTER = 4000 // ms without a connection before the editors say "Offline"

function writeVarint(n) {
  const out = []
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80)
    n = Math.floor(n / 0x80)
  }
  out.push(n)
  return out
}

function readVarint(buf, pos) {
  let v = 0, mul = 1
  for (;;) {
    const b = buf[pos++]
    v += (b & 0x7f) * mul
    if (b < 0x80) return [v, pos]
    mul *= 0x80
  }
}

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

// readFrame takes an update frame apart (either kind): its op id (hex), what
// it carries and, for an ordered one, the sequence it was made on.
export function readFrame(frame) {
  const [base, at] = frame[0] === EDIT ? readVarint(frame, 1) : [undefined, 1]
  return { op: hex(frame.subarray(at, at + 8)), bytes: frame.subarray(at + 8), base }
}

// editFrame is an ordered update made on the state at sequence base. The
// base is part of the frame for good: resent however much later, it still
// says what the edit was made on.
export function editFrame(base, op, bytes) {
  const head = [EDIT, ...writeVarint(base)]
  const frame = new Uint8Array(head.length + 8 + bytes.length)
  frame.set(head, 0)
  frame.set(op, head.length)
  frame.set(bytes, head.length + 8)
  return frame
}

// rebased is a frame kept on the device by an app from before EDIT frames,
// as an EDIT frame made on base: the sequence of the device copy it was kept
// beside, which is what it was made on, or older.
export function rebased(frame, base) {
  return frame[0] === UPDATE ? editFrame(base, frame.subarray(1, 9), frame.subarray(9)) : frame
}

// fetchState downloads a document's whole state in one request, without a
// live connection: { base: bytes, updates: [bytes], seq }.
export const fetchState = (id) => fetchFrames(`/api/docs/${id}/state`)

// fetchVersion downloads one past version in the same form.
export const fetchVersion = (id, version) => fetchFrames(`/api/docs/${id}/versions/${version}`)

async function fetchFrames(url) {
  const res = await fetch(url, { credentials: 'same-origin' })
  if (!res.ok) throw new Error('state ' + res.status)
  const buf = new Uint8Array(await res.arrayBuffer())
  const out = { base: new Uint8Array(0), updates: [], seq: 0, epoch: Number(res.headers.get('X-Log-Epoch')) || undefined }
  let pos = 0
  while (pos < buf.length) {
    let len
    ;[len, pos] = readVarint(buf, pos)
    const m = buf.subarray(pos, pos + len)
    pos += len
    const [seq, p] = readVarint(m, 1)
    if (m[0] === BASE) out.base = m.slice(p)
    else if (m[0] === UPDATE) out.updates.push(m.slice(p + 8))
    out.seq = seq
  }
  return out
}

export class DocSocket {
  // handlers: base(seq, bytes), update(seq, bytes, mine, op), synced(seq),
  //           ack(seq, op, had), stale(op),
  //           awareness(peer, bytes), leave(peer), hello(peer, canEdit, role),
  //           title(text), offline(bool),
  //           reset(): the copy is from before a restore; drop unconfirmed edits
  // ack's `had` says the update was stored at a sequence this device has
  // already taken in (inside the base, or the device copy): it was stored
  // on an earlier connection and the acknowledgement never arrived.
  // pending: update frames a previous session sent (or meant to send) but
  // never saw confirmed, kept on the device; they are sent again as they
  // are, so the server stores each only once.
  // ordered: the document's updates depend on the server's order.
  constructor(id, handlers, since = 0, ready = Promise.resolve(), pending = [], { ordered = false } = {}) {
    this.id = id
    this.h = handlers
    this.seq = since
    this.ordered = ordered
    this.pending = new Map(pending.map((f) => [readFrame(f).op, f])) // op id (hex) -> frame, send order
    this.synced = false
    this.closed = false
    this.retry = 0
    this.offline = false
    this.waiting()
    ready.then(() => this.connect())
    this.onOnline = () => this.ws?.readyState > 1 && this.connect()
    addEventListener('online', this.onOnline)
    this.onOffline = () => this.setOffline(true)
    addEventListener('offline', this.onOffline)
    this.onHide = () => this.sendText() // a tab closed mid-thought still gets indexed
    addEventListener('pagehide', this.onHide)
    this.onHidden = () => document.hidden && this.sendText() // on a phone, the last moment there is
    document.addEventListener('visibilitychange', this.onHidden)
    this.unhold = beforeUpdate(() => this.saved())
  }

  // saved settles once the server has confirmed every local change. It
  // looks a moment later first, because editors send what was typed in the
  // last 50 ms together.
  saved() {
    return new Promise((done) => {
      const look = () => (this.closed || !this.pending.size ? done() : setTimeout(look, 50))
      setTimeout(look, 100)
    })
  }

  connect() {
    if (this.closed) return
    clearTimeout(this.timer)
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${location.host}/api/docs/${this.id}/sync?since=${this.seq}&epoch=${this.epoch ?? ''}`)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.synced = false
    this.waiting()
    ws.onmessage = (e) => this.receive(new Uint8Array(e.data))
    ws.onclose = () => {
      if (this.ws !== ws || this.closed) return
      this.synced = false
      if (!navigator.onLine) this.setOffline(true)
      else this.waiting()
      this.timer = setTimeout(() => this.connect(), Math.min(8000, 300 * 2 ** this.retry++))
    }
  }

  // "Offline" means the server has been out of reach for a while, or the
  // browser has no network. Connecting, and the quick reconnect after a
  // dropped connection, are not offline: everything is on the device anyway.
  waiting() {
    if (this.offline || this.offTimer) return
    this.offTimer = setTimeout(() => this.setOffline(true), OFFLINE_AFTER)
  }

  setOffline(off) {
    clearTimeout(this.offTimer)
    this.offTimer = null
    if (this.offline === off || this.closed) return
    this.offline = off
    this.h.offline?.(off)
  }

  receive(m) {
    const type = m[0]
    if (type === UPDATE) {
      const [seq, p] = readVarint(m, 1)
      const op = hex(m.subarray(p, p + 8))
      const mine = this.pending.delete(op)
      this.seq = seq
      this.h.update?.(seq, m.subarray(p + 8), mine, op)
    } else if (type === ACK) {
      const [seq, p] = readVarint(m, 1)
      const op = hex(m.subarray(p, p + 8))
      this.pending.delete(op)
      const had = seq <= this.seq
      this.seq = Math.max(this.seq, seq)
      this.h.ack?.(seq, op, had)
    } else if (type === STALE) {
      const op = hex(m.subarray(1, 9))
      this.pending.delete(op)
      this.h.stale?.(op)
    } else if (type === BASE) {
      const [seq, p] = readVarint(m, 1)
      this.seq = seq
      this.epoch = this.serverEpoch // from here on the copy stands on the server's timeline
      this.h.base?.(seq, m.subarray(p))
    } else if (type === SYNCED) {
      const [seq] = readVarint(m, 1)
      this.seq = seq
      this.synced = true
      this.retry = 0
      // Anything written while offline, or sent but never confirmed.
      for (const frame of this.pending.values()) this.ws.send(frame)
      if (this.textStale || this.textDirty) this.textSoon(1500)
      this.h.synced?.(seq)
      this.setOffline(false)
    } else if (type === AWARENESS) {
      const [peer, p] = readVarint(m, 1)
      this.h.awareness?.(peer, m.subarray(p))
    } else if (type === LEAVE) {
      this.h.leave?.(readVarint(m, 1)[0])
    } else if (type === HELLO) {
      const [peer, p] = readVarint(m, 1)
      this.peer = peer
      this.canEdit = m[p] === 1
      this.textStale = m[p + 1] === 0
      // The epoch names the timeline the server's sequence numbers are
      // counted on (server/epoch.go). `epoch` is the one this device's copy
      // was made under, set by whoever holds a copy and sent with `since`.
      // When they differ the server was restored from a backup: it sends the
      // base again, and for an editor whose updates depend on their order
      // (one with a `reset` handler) the edits the lost timeline never
      // confirmed are dropped: they were made on a state that is gone. Text
      // documents and decks merge in any order, so theirs are sent as usual.
      this.serverEpoch = m.length > p + 3 ? readVarint(m, p + 3)[0] : undefined
      if (this.epoch === undefined && this.seq === 0) this.epoch = this.serverEpoch // no copy yet: it starts on this timeline
      if (this.h.reset && this.epoch !== undefined && this.serverEpoch !== undefined && this.epoch !== this.serverEpoch) {
        this.pending.clear()
        this.h.reset()
      }
      this.h.hello?.(peer, m[p] === 1, roles[m[p + 2]])
    } else if (type === TITLE) {
      this.h.title?.(new TextDecoder().decode(m.subarray(1)))
    }
  }

  get online() {
    return this.ws?.readyState === 1 && this.synced
  }

  // sendUpdate queues a local change; it is delivered now or after reconnect.
  // It returns the change's op id. An ordered change names the sequence it
  // was made on: the newest this device has seen, unless the editor knows it
  // rests on something older. The change is made now, so the server cannot
  // have stored it at that sequence or before.
  sendUpdate(bytes, base = this.seq) {
    const op = crypto.getRandomValues(new Uint8Array(8))
    let frame
    if (this.ordered) frame = editFrame(base, op, bytes)
    else {
      frame = new Uint8Array(9 + bytes.length)
      frame[0] = UPDATE
      frame.set(op, 1)
      frame.set(bytes, 9)
    }
    const id = hex(op)
    this.pending.set(id, frame)
    if (this.online) this.ws.send(frame)
    this.textSoon()
    return id
  }

  // Search. The server cannot read a document, so an editor sets `text` to a
  // function returning the document as plain text, or a generator that reads
  // it a step at a time and returns it (a spreadsheet's). Reading costs as
  // much as the document is long, so an edit only notes that the text is due
  // (textSoon). It is read and sent when the editor closes, the page goes or
  // the tab is hidden (sendText), and otherwise at most every TEXT_EVERY
  // while there are edits, in idle time (textIdle). The server asking for it
  // (its copy is out of date) brings that forward to ms from now, but never
  // closer than TEXT_EVERY to the last send, so reconnecting often costs
  // nothing. Only someone who may edit is listened to.
  textSoon(ms = TEXT_EVERY) {
    if (!this.text || this.canEdit === false || this.closed) return
    this.textDirty = true
    const due = Math.max(Date.now() + ms, (this.textAt || 0) + TEXT_EVERY)
    if (this.textTimer && this.textDue <= due) return
    clearTimeout(this.textTimer)
    this.textDue = due
    this.textTimer = setTimeout(() => this.textIdle(), due - Date.now())
  }

  // textIdle reads the text in the gaps between the person's own actions (a
  // few milliseconds at a time, and never within 300 ms of a key or a click:
  // idle in lib/util.js) and sends it.
  textIdle() {
    this.textTimer = null
    if (!this.textDirty || this.closed) return
    if (!this.online) return this.textSoon() // still due; reconnecting brings it forward
    if (document.hidden) return this.sendText() // nobody is typing here, and a hidden tab gets no idle time
    let steps
    let tries = 0
    const read = (deadline) => {
      const until = performance.now() + Math.min(Math.max(deadline?.timeRemaining?.() || 0, 4), 8)
      try {
        steps ??= this.text()
        while (typeof steps !== 'string') {
          const step = steps.next()
          if (step.done) steps = step.value
          else if (performance.now() >= until) return (this.textJob = idle(read))
        }
      } catch {
        // The document was replaced under the reading (a spreadsheet rebuilt
        // in the server's order): start again, and after three goes wait
        // for the next turn.
        steps = undefined
        if (++tries < 3) this.textJob = idle(read)
        else this.textSoon()
        return
      }
      this.textJob = null
      if (this.online) this.putText(steps)
      else this.textSoon()
    }
    this.textJob = idle(read)
  }

  // sendText reads the text in one go and sends it now: for the moments that
  // may be the last this page has.
  sendText() {
    clearTimeout(this.textTimer)
    this.textTimer = null
    this.textJob?.()
    this.textJob = null
    if (!this.textDirty || !this.online || !this.text) return
    let text
    try {
      text = this.text()
      while (typeof text !== 'string') {
        const step = text.next()
        if (step.done) text = step.value
      }
    } catch {
      return
    }
    this.putText(text)
  }

  putText(text) {
    text = text.slice(0, 400000)
    const same = text === this.textSent && !this.textStale
    this.textDirty = this.textTimer != null // an edit made while the text was being read
    this.textStale = false
    this.textAt = Date.now()
    if (same) return // formatting changed, the words did not
    this.textSent = text
    const bytes = new TextEncoder().encode(text)
    const frame = new Uint8Array(1 + bytes.length)
    frame[0] = TEXT
    frame.set(bytes, 1)
    this.ws.send(frame)
  }

  sendAwareness(bytes) {
    if (!this.online) return
    const frame = new Uint8Array(1 + bytes.length)
    frame[0] = AWARENESS
    frame.set(bytes, 1)
    this.ws.send(frame)
  }

  // sendSnapshot offers a compact state that covers the log up to seq.
  sendSnapshot(seq, bytes) {
    if (!this.online) return
    const head = [SNAPSHOT, ...writeVarint(seq)]
    const frame = new Uint8Array(head.length + bytes.length)
    frame.set(head, 0)
    frame.set(bytes, head.length)
    this.ws.send(frame)
  }

  close() {
    this.sendText()
    this.closed = true
    clearTimeout(this.timer)
    clearTimeout(this.offTimer)
    removeEventListener('online', this.onOnline)
    removeEventListener('offline', this.onOffline)
    removeEventListener('pagehide', this.onHide)
    document.removeEventListener('visibilitychange', this.onHidden)
    this.unhold()
    this.ws?.close()
  }
}
