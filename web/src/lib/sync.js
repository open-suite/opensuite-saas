// Client side of the document sync protocol (see server/docs.go). One class
// serves both editors: it delivers the server's ordered log, tags each local
// update with an id, resends anything unacknowledged after a reconnect and
// recognises its own updates when they come back.

import { beforeUpdate } from './update.js'

const UPDATE = 1, AWARENESS = 2, SNAPSHOT = 3, SYNCED = 4, ACK = 5, BASE = 6, LEAVE = 7, HELLO = 8, TITLE = 9
const TEXT = 10 // the document's plain text, for the server's search index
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
  // handlers: base(seq, bytes), update(seq, bytes, mine), synced(seq),
  //           awareness(peer, bytes), leave(peer), hello(peer, canEdit, role),
  //           title(text), offline(bool),
  //           reset(): the copy is from before a restore; drop unconfirmed edits
  // pending: update frames a previous session sent (or meant to send) but
  // never saw confirmed, kept on the device; they are sent again with their
  // original ids, so the server stores each only once.
  constructor(id, handlers, since = 0, ready = Promise.resolve(), pending = []) {
    this.id = id
    this.h = handlers
    this.seq = since
    this.pending = new Map(pending.map((f) => [hex(f.subarray(1, 9)), f])) // op id (hex) -> framed payload, send order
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
      this.h.update?.(seq, m.subarray(p + 8), mine)
    } else if (type === ACK) {
      const [seq, p] = readVarint(m, 1)
      this.pending.delete(hex(m.subarray(p, p + 8)))
      this.seq = Math.max(this.seq, seq)
      this.h.ack?.(seq)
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
  sendUpdate(bytes) {
    const op = crypto.getRandomValues(new Uint8Array(8))
    const frame = new Uint8Array(9 + bytes.length)
    frame[0] = UPDATE
    frame.set(op, 1)
    frame.set(bytes, 9)
    this.pending.set(hex(op), frame)
    if (this.online) this.ws.send(frame)
    this.textSoon()
  }

  // Search. The server cannot read a document, so an editor sets `text` to a
  // function returning the document as plain text; a few seconds after the
  // last change (and when the server says its copy is out of date) that text
  // is sent for the index. Only someone who may edit is listened to.
  textSoon(ms = 4000) {
    if (!this.text || this.canEdit === false || this.closed) return
    this.textDirty = true
    clearTimeout(this.textTimer)
    this.textTimer = setTimeout(() => this.sendText(), ms)
  }

  sendText() {
    clearTimeout(this.textTimer)
    if (!this.textDirty || !this.online || !this.text) return
    let text
    try {
      text = this.text()
    } catch {}
    if (typeof text !== 'string') return
    text = text.slice(0, 400000)
    const same = text === this.textSent && !this.textStale
    this.textDirty = this.textStale = false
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
    this.unhold()
    this.ws?.close()
  }
}
