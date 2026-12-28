// Changing a few parts of a zip without unpacking the rest: what a download
// needs to add filters, validation and charts to the engine's Excel file.
// Parts that are not touched are copied as they are, still compressed, and
// the rest is (de)compressed synchronously with pako, JSZip's own deflate.
// JSZip did the whole job before, but it passes every part through its own
// scheduler, and the browser's CompressionStream yields to the event loop
// for every part; either cost a download with charts 40-100 ms in a busy
// tab. This takes a few.
//
// The subset of JSZip's API that sheet-xlsx.js and xlsx-charts.js use:
// file(name) (null when absent) with .async('string'), remove(name), and
// file(name, text or bytes); bytes (a picture, compressed already) are stored as they are.
import pako from 'pako'

const table = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export class Zip {
  constructor(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let end = bytes.length - 22
    while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--
    if (end < 0) throw new Error('not a zip file')
    const total = v.getUint16(end + 10, true)
    let at = v.getUint32(end + 16, true)
    const names = new TextDecoder()
    this.parts = new Map() // name -> { method, crc, size, data } or { text }
    for (let i = 0; i < total; i++) {
      if (v.getUint32(at, true) !== 0x02014b50) throw new Error('damaged zip directory')
      const method = v.getUint16(at + 10, true)
      const crc = v.getUint32(at + 16, true)
      const csize = v.getUint32(at + 20, true)
      const size = v.getUint32(at + 24, true)
      const n = v.getUint16(at + 28, true)
      const skip = n + v.getUint16(at + 30, true) + v.getUint16(at + 32, true)
      const local = v.getUint32(at + 42, true)
      const name = names.decode(bytes.subarray(at + 46, at + 46 + n))
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true)
      this.parts.set(name, { method, crc, size, data: bytes.subarray(start, start + csize) })
      at += 46 + skip
    }
  }

  file(name, text) {
    if (text instanceof Uint8Array) {
      this.parts.set(name, { method: 0, crc: crc32(text), size: text.length, data: text })
      return this
    }
    if (text !== undefined) {
      this.parts.set(name, { text: String(text) })
      return this
    }
    const p = this.parts.get(name)
    if (!p) return null
    return {
      async: async () => {
        if (p.text === undefined) p.text = new TextDecoder().decode(p.method === 8 ? pako.inflateRaw(p.data) : p.data)
        return p.text
      },
    }
  }

  remove(name) {
    this.parts.delete(name)
  }

  // generate is the zip, the changed parts compressed again.
  async generate() {
    const enc = new TextEncoder()
    for (const p of this.parts.values()) {
      if (p.data !== undefined) continue
      const raw = enc.encode(p.text)
      p.crc = crc32(raw)
      p.size = raw.length
      p.method = 8
      p.data = pako.deflateRaw(raw)
    }
    const entries = [...this.parts].map(([name, p]) => ({ name: enc.encode(name), ...p }))
    let size = 22
    for (const e of entries) size += 30 + 46 + 2 * e.name.length + e.data.length
    const out = new Uint8Array(size)
    const v = new DataView(out.buffer)
    let at = 0
    const head = (sig, e, central) => {
      v.setUint32(at, sig, true)
      at += 4
      if (central) { v.setUint16(at, 20, true); at += 2 }
      v.setUint16(at, 20, true) // version needed
      v.setUint16(at + 2, 0x0800, true) // names are UTF-8
      v.setUint16(at + 4, e.method, true)
      v.setUint16(at + 6, 0, true) // time
      v.setUint16(at + 8, 0x21, true) // date: 1980-01-01
      v.setUint32(at + 10, e.crc, true)
      v.setUint32(at + 14, e.data.length, true)
      v.setUint32(at + 18, e.size, true)
      v.setUint16(at + 22, e.name.length, true)
      v.setUint16(at + 24, 0, true) // extra
      at += 26
    }
    for (const e of entries) {
      e.offset = at
      head(0x04034b50, e, false)
      out.set(e.name, at)
      at += e.name.length
      out.set(e.data, at)
      at += e.data.length
    }
    const dir = at
    for (const e of entries) {
      head(0x02014b50, e, true)
      v.setUint16(at, 0, true) // comment
      v.setUint16(at + 2, 0, true) // disk
      v.setUint16(at + 4, 0, true) // internal attributes
      v.setUint32(at + 6, 0, true) // external attributes
      v.setUint32(at + 10, e.offset, true)
      at += 14
      out.set(e.name, at)
      at += e.name.length
    }
    v.setUint32(at, 0x06054b50, true)
    v.setUint16(at + 8, entries.length, true)
    v.setUint16(at + 10, entries.length, true)
    v.setUint32(at + 12, at - dir, true)
    v.setUint32(at + 16, dir, true)
    return out.subarray(0, at + 22)
  }
}
