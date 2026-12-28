// Pictures inside presentations and spreadsheets. The server keeps them
// (/api/blobs/<id>) and the document holds their address. A picture added
// here is on screen at once from this device's own copy, under an address
// minted here, while its upload is on its way.
import { api } from './api.js'
import { toast } from './store.js'
import { newId } from './util.js'

export async function uploadImage(file) {
  const res = await api('POST', '/api/blobs?name=' + encodeURIComponent(file.name || 'image'), file, { type: file.type })
  return res.url
}

const held = new Map() // /api/blobs/<id> -> object URL
export const pictureSrc = (src) => held.get(src) || src

// pictureTray collects pictures: put(file) gives one its address and shows
// it from this device, send() uploads them all.
export function pictureTray() {
  const list = []
  return {
    put: async (file) => {
      const id = newId(20)
      const src = '/api/blobs/' + id
      held.set(src, URL.createObjectURL(file))
      list.push({ id, file })
      return src
    },
    send: () => Promise.all(list.splice(0).map(({ id, file }) =>
      api('POST', `/api/blobs?id=${id}&name=${encodeURIComponent(file.name || 'image')}`, file, { type: file.type })
        .catch((e) => e.status !== 409 && toast(e.message, 'error')))),
  }
}

export function imageSize(src) {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ w: img.naturalWidth || 640, h: img.naturalHeight || 360 })
    img.onerror = () => resolve({ w: 640, h: 360 })
    img.src = src
  })
}

// asPlain makes a picture one that Excel files can hold too: PNG, JPEG, GIF
// and BMP stay as they are, anything else (WebP, SVG) becomes a PNG.
export async function asPlain(file) {
  if (/^image\/(png|jpeg|gif|bmp)$/.test(file.type)) return file
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const c = document.createElement('canvas')
    c.width = img.naturalWidth || 640
    c.height = img.naturalHeight || 360
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    const blob = await new Promise((go) => c.toBlob(go, 'image/png'))
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.png', { type: 'image/png' })
  } catch {
    throw new Error("That picture couldn't be read.")
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function imageBlob(src) {
  const res = await fetch(pictureSrc(src))
  if (!res.ok) throw new Error('No picture at ' + src)
  return res.blob()
}

export async function imageBytes(src) {
  const blob = await imageBlob(src)
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type }
}

// imageData reads a stored picture for a download: { data: a data: address,
// size: { w, h } or null }.
export async function imageData(src) {
  const blob = await imageBlob(src)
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
