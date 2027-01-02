// What is being written in each conversation: the text, and the files waiting
// to go with it. Files only wait here, on the device; they are uploaded when
// the message is sent, so one that is taken out again never left.
//
// A draft is kept by conversation and thread, in memory and on the device, so
// it is still there after looking at another conversation or after a reload.
// So is a message on its way (the outbox), until the chat server has it.
//   chat-draft:<room>|<thread>   { user, text, files }
//   chat-out:<transaction>       { user, txn, roomId, thread, body, files }
//   chat-file:<id>               the file itself, written once
import { signal } from '@preact/signals'
import { kvGet, kvSet, kvDel, kvKeys } from './idb.js'
import { toast } from './store.js'
import { bytes } from './util.js'
import { beforeUpdate } from './update.js'

export const MAX_FILES = 20 // in one message
export const MAX_SIZE = 50 << 20 // what the chat server takes (deploy/install.sh)

const DRAFT = 'chat-draft:'
const OUT = 'chat-out:'
const FILE = 'chat-file:'
const DAY = 864e5

// { [key]: { text, files } }; a file is { id, name, type, size, kind, w, h,
// file, local, ready }, where ready settles once its size is known.
export const drafts = signal({})
export const draftKey = (roomId, thread) => roomId + '|' + (thread || '')

let user = null
let placed
const restored = new Promise((r) => (placed = r)) // what the device kept is back in the boxes
const timers = new Map()
const writes = new Set()

function write(promise) {
  writes.add(promise)
  return promise.finally(() => writes.delete(promise))
}

const meta = ({ id, name, type, size, kind, w, h, url }) => ({ id, name, type, size, kind, w, h, url })

// keepDraft writes a draft to the device: shortly after the last key, or now.
function keepDraft(key, now) {
  clearTimeout(timers.get(key))
  timers.delete(key)
  if (!now) {
    timers.set(key, setTimeout(() => keepDraft(key, true), 300))
    return
  }
  const d = drafts.value[key]
  write(d ? kvSet(DRAFT + key, { user, text: d.text, files: d.files.map(meta) }) : kvDel(DRAFT + key))
}

// draftsKept settles once everything written so far is on the device.
export function draftsKept() {
  for (const key of [...timers.keys()]) keepDraft(key, true)
  return Promise.all([...writes])
}
beforeUpdate(draftsKept)
globalThis.addEventListener?.('pagehide', draftsKept)

function put(key, draft) {
  const next = { ...drafts.value }
  if (draft.text || draft.files.length) next[key] = draft
  else delete next[key]
  drafts.value = next
}

const at = (key) => drafts.value[key] || { text: '', files: [] }

export function setDraftText(key, text) {
  put(key, { ...at(key), text })
  keepDraft(key)
}

let n = 0
function waiting(file, id, known) {
  const item = {
    id, name: file.name || 'File', type: file.type, size: file.size, kind: file.type.startsWith('image/') ? 'image' : 'file',
    ...known, file, local: URL.createObjectURL(file),
  }
  item.ready = known ? Promise.resolve() : look(item)
  return item
}

// look reads what only the file can tell: whether it can be read at all (a
// folder cannot), and a picture's size. A picture the browser cannot show is
// sent as a file.
async function look(item) {
  try {
    await item.file.slice(0, 1).arrayBuffer()
  } catch {
    item.bad = true
    return
  }
  if (item.kind !== 'image') return
  const dims = await pictureSize(item.local)
  Object.assign(item, dims || { kind: 'file' })
  drafts.value = { ...drafts.value }
}

// pictureSize reads a picture's width and height as it is shown (turned
// the way its camera meant), or null if the browser cannot show it. Only
// the header is read: the picture is decoded later, when it is drawn.
function pictureSize(url) {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve(img.naturalWidth > 0 ? { w: img.naturalWidth, h: img.naturalHeight } : null)
    img.onerror = () => resolve(null)
    img.src = url
  })
}

// addFiles puts files with the message being written, however they came (a
// paste, a drop, the file picker, Files, another app). Nothing is sent.
export function addFiles(key, list) {
  const draft = at(key)
  const added = take(list, draft.files.length)
  for (const item of added) {
    item.ready.then(() => {
      if (!item.bad) return
      removeFile(key, item.id)
      unreadable(item)
    })
  }
  put(key, { ...draft, files: [...draft.files, ...added] })
  keepDraft(key, true)
}

const unreadable = (item) => toast(`“${item.name}” couldn't be read. A folder can't be sent; add the files in it instead.`, 'error')

// take makes items of the files a message with `have` files can still carry.
function take(list, have) {
  const items = []
  for (const file of list) {
    if (file.size > MAX_SIZE) {
      toast(`“${file.name}” is too large to send (${bytes(file.size)}; the limit is ${bytes(MAX_SIZE)}). Put it in Files and share a link.`, 'error')
      continue
    }
    if (have + items.length >= MAX_FILES) {
      toast(`A message can carry ${MAX_FILES} files. Send these first, then the rest.`, 'error')
      break
    }
    const item = waiting(file, `${Date.now()}-${n++}-${Math.random().toString(36).slice(2, 8)}`)
    items.push(item)
    write(kvSet(FILE + item.id, file))
  }
  return items
}

// addShared puts what another app shared with what is already being written
// there. It settles when that is in the box; draftsKept says when it is on
// the device. Sharing often starts the app, so it waits for the drafts.
export async function addShared(key, text, files) {
  await restored
  if (text) setDraftText(key, [at(key).text, text].filter(Boolean).join('\n'))
  addFiles(key, files)
}

export function removeFile(key, id) {
  const draft = at(key)
  const item = draft.files.find((f) => f.id === id)
  if (!item) return
  put(key, { ...draft, files: draft.files.filter((f) => f !== item) })
  keepDraft(key, true)
  URL.revokeObjectURL(item.local)
  write(kvDel(FILE + id))
}

// takeDraft empties the box for sending. The copy on the device goes when
// the message is in the outbox (sent is called), so it is always in one.
export function takeDraft(key) {
  const draft = at(key)
  put(key, { text: '', files: [] })
  clearTimeout(timers.get(key))
  timers.delete(key)
  return { ...draft, sent: () => keepDraft(key, true) }
}

// moveDraft follows a conversation that got its room while being written in.
export function moveDraft(from, to) {
  const draft = drafts.value[from]
  if (!draft) return
  const there = at(to)
  put(to, { text: [there.text, draft.text].filter(Boolean).join('\n'), files: [...there.files, ...draft.files] })
  put(from, { text: '', files: [] })
  keepDraft(to, true)
  keepDraft(from, true)
}

// --- the outbox --------------------------------------------------------------

export const keepOut = ({ txn, roomId, thread, body, files }) => write(kvSet(OUT + txn, { user, txn, roomId, thread, body, files: files.map(meta) }))

export function dropOut({ txn, files }) {
  write(kvDel(OUT + txn))
  for (const f of files) write(kvDel(FILE + f.id))
}

// restoreDrafts reads back what this person left on the device. Drafts go
// into place, except where something has been written since; the messages
// that never got confirmed are returned.
export async function restoreDrafts(who) {
  user = who
  const keys = (await kvKeys('chat-')) || []
  const used = new Set()
  const read = async (prefix) => {
    const out = []
    for (const key of keys.filter((k) => k.startsWith(prefix))) {
      const rec = await kvGet(key)
      if (!rec) continue
      if (rec.user !== who) {
        kvDel(key)
        continue
      }
      const files = []
      for (const m of rec.files) {
        used.add(m.id)
        const file = await kvGet(FILE + m.id)
        if (file) files.push(waiting(file, m.id, m))
      }
      out.push([key.slice(prefix.length), { ...rec, files }])
    }
    return out
  }
  for (const [key, { text, files }] of await read(DRAFT)) if (!drafts.value[key]) put(key, { text, files })
  placed()
  const out = (await read(OUT)).map(([, msg]) => msg)
  // Files nothing points at any more (the page died between two writes).
  for (const key of keys.filter((k) => k.startsWith(FILE))) {
    const id = key.slice(FILE.length)
    if (!used.has(id) && Date.now() - parseInt(id) > DAY) kvDel(key)
  }
  return out
}
