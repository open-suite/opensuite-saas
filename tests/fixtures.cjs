// Files the checks put in mailboxes and folders, made on the spot.
const zlib = require('zlib')

// photoPng is a photo-like PNG (a colour gradient with fine grain, so it
// compresses about as badly as a real photo), as a Buffer.
exports.photoPng = function photoPng(width = 1000, height = 750, seed = 1) {
  const row = 1 + width * 3
  const raw = Buffer.alloc(row * height)
  let x = seed >>> 0 || 1
  for (let y = 0; y < height; y++) {
    raw[y * row] = 0
    for (let i = 0; i < width; i++) {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      const o = y * row + 1 + i * 3
      raw[o] = Math.min(255, (i * 240) / width + (x & 7))
      raw[o + 1] = Math.min(255, (y * 200) / height + ((x >> 4) & 7))
      raw[o + 2] = 170 + ((x >> 8) & 15)
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
