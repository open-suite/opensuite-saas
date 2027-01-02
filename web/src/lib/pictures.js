// Pictures inside presentations and spreadsheets. The server keeps them
// (/api/blobs/<id>) and the document holds their address. A picture added
// here is on screen at once from this device's own copy, under an address
// minted here, while its upload is on its way.
import { during, fetchBlob, sendBlob } from './progress.js'
import { newId } from './util.js'

export const uploadImage = (file, onProgress) =>
  sendBlob('/api/blobs?name=' + encodeURIComponent(file.name || 'image'), file, { type: file.type, onProgress }).then((res) => res.url)

// addingImage uploads a picture someone just put into a document, showing how
// far it is at the bottom of the window, and hands its address to then (which
// puts it where it goes), also when it only got there on a retry.
let adding = 0
export const addingImage = (file, then) =>
  during('picture:' + ++adding, { doing: 'Uploading', name: file.name || 'picture', place: 'toast' }, async (on) => then(await uploadImage(file, on)))

const held = new Map() // /api/blobs/<id> -> object URL
export const pictureSrc = (src) => held.get(src) || src

// pictureTray collects pictures: put(file) gives one its address and shows
// it from this device, send() uploads them all. One that could not be sent
// only this device can see, so that is said, with a retry of what is left.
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
    send: () => {
      const left = new Set(list.splice(0))
      if (!left.size) return Promise.resolve(true)
      const total = [...left].reduce((sum, { file }) => sum + file.size, 0)
      const sent = new Map()
      const what = { doing: 'Uploading', name: left.size === 1 ? 'a picture' : `${left.size} pictures`, place: 'toast', late: true }
      return during('pictures:' + ++adding, what, async (on) => {
        let why = null
        await Promise.all([...left].map(async (p) => {
          try {
            await sendBlob(`/api/blobs?id=${p.id}&name=${encodeURIComponent(p.file.name || 'image')}`, p.file, {
              type: p.file.type,
              onProgress: (n) => {
                sent.set(p, Math.min(n, p.file.size))
                on([...sent.values()].reduce((a, b) => a + b, 0), total)
              },
            })
          } catch (e) {
            if (e.status !== 409) return (why = e) // 409: it is there already
          }
          left.delete(p)
        }))
        if (why) throw why
      })
    },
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

const imageBlob = async (src) => (await fetchBlob(src)).blob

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
