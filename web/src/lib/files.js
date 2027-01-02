// The drive: folders and uploaded files, kept on this device so the Files
// screen paints from memory and every change shows before the server has
// answered. Documents and spreadsheets are filed in the same folders and are
// kept and followed with them; the list of them lives in lib/store.
//
// The device follows the server by version: it asks what changed since the
// version it holds (GET /api/files?since=) and applies that, here and to its
// copy in IndexedDB, an item at a time. Only a device with no version lists
// the drive from the start, in pages.
import { signal, computed } from '@preact/signals'
import { user, docs, toast, setDocs, upsertDoc, removeDoc, docsKnown, docsDoubt } from './store.js'
import { get, post, patch, del, tracked, undisturbed } from './api.js'
import { fetchBlob, sendBlob, spoken } from './progress.js'
import { beforeUpdate } from './update.js'
import { kvDel, driveRead, driveWrite } from './idb.js'
import { newId, debounce, bytes } from './util.js'
import { docPath, renameDoc, shareDoc, trashDoc, deleteDoc, moveDoc } from './docs.js'
import { groupQuery } from './mail.js'
import { holdPdf, isPdf, pdfKey } from './pdf.js'

export const nodes = signal([]) // every folder and file this person can reach
export const filesLoaded = signal(false) // the device copy or the server's answer is in
export const storage = signal(null) // { usage, quota, maxFile }
export const uploads = signal({}) // id -> { loaded, total } while a file is on its way up, { failed, retry } once it could not be sent

const now = () => Math.floor(Date.now() / 1000)
export const upsertNode = (n) => (nodes.value = [n, ...nodes.value.filter((x) => x.id !== n.id)])
export const removeNode = (id) => (nodes.value = nodes.value.filter((x) => x.id !== id))

// --- this device's copy -----------------------------------------------------

let seq = null // the server's version of the drive this device has caught up with; null: list from the start
let restored = false // the copy has been read; from then on it follows what is in memory
const held = { nodes: new Map(), docs: new Map(), meta: '' } // what the copy holds: only what differs is written
let saving = false

// save writes to the copy what changed in memory since the last time, and
// the version with it. It waits while a write is on its way: the screen is
// ahead of the server then, and a device closed at that moment would keep a
// change the server may never get, with no later version to correct it.
const save = debounce(async () => {
  if (!restored || saving || !user.value) return
  if (!undisturbed(performance.now())) return save()
  const current = { nodes: nodes.value, docs: docs.value }
  const put = {}, gone = {}
  for (const s of ['nodes', 'docs']) {
    const had = held[s]
    let known = 0 // how many of the copy's items are still here
    put[s] = []
    for (const x of current[s]) {
      if (x.uploading) continue
      const was = had.get(x.id)
      if (was) known++
      if (was !== x) put[s].push(x)
    }
    gone[s] = []
    if (known < had.size) {
      const here = new Set(current[s].map((x) => !x.uploading && x.id))
      for (const id of had.keys()) if (!here.has(id)) gone[s].push(id)
    }
  }
  const meta = { user: user.value.id, seq, storage: storage.value }
  const key = JSON.stringify(meta)
  if (key === held.meta && !put.nodes.length && !put.docs.length && !gone.nodes.length && !gone.docs.length) return
  saving = true
  try {
    await driveWrite({ put, del: gone, meta })
    for (const s of ['nodes', 'docs']) {
      for (const x of put[s]) held[s].set(x.id, x)
      for (const id of gone[s]) held[s].delete(id)
    }
    held.meta = key
  } catch {}
  saving = false
  save() // whatever changed while that was written
}, 300)

// --- following the server ----------------------------------------------------

// listAll reads the whole drive, a page at a time. The version to keep is
// the first page's: what changes while the pages are read is in the answer
// to the next "what changed since".
async function listAll() {
  let all
  for (let cursor = ''; ; ) {
    const page = await get('/api/files?cursor=' + encodeURIComponent(cursor), { quiet: true })
    if (!all) all = { ...page, whole: true }
    else Object.assign(all, { nodes: all.nodes.concat(page.nodes), docs: all.docs.concat(page.docs) })
    if (!(cursor = page.next)) return all
  }
}

// apply takes an answer from the server into memory: the whole drive, or
// what changed since the version held. Files on their way up stay as they are.
function apply(a) {
  const s = storage.value
  if (!s || s.usage !== a.usage || s.quota !== a.quota || s.maxFile !== a.maxFile) storage.value = { usage: a.usage, quota: a.quota, maxFile: a.maxFile }
  if (!a.unchanged) {
    const waiting = new Set(nodes.value.filter((n) => n.uploading).map((n) => n.id))
    const fresh = a.nodes.filter((n) => !waiting.has(n.id))
    if (a.whole) {
      nodes.value = [...nodes.value.filter((n) => n.uploading), ...fresh]
      setDocs(a.docs)
    } else {
      // What this device held inside a folder that changed all the way down
      // (deep) or went out of sight (gone) goes, unless the answer has it:
      // the answer lists everything the person now sees in those folders.
      const roots = new Set([...a.deep, ...a.gone])
      const by = nodeById.value
      const under = (parent) => {
        for (let p = parent, guard = 0; roots.size && p && guard < 40; p = by.get(p)?.parent, guard++) if (roots.has(p)) return true
        return false
      }
      if (a.nodes.length || roots.size) {
        // A change made here comes back as the server already answered it:
        // what is held as it is stays, and the lists are not built again.
        const named = new Set(a.nodes.map((n) => n.id))
        const changed = fresh.filter((n) => !by.has(n.id) || JSON.stringify(by.get(n.id)) !== JSON.stringify(n))
        const replaced = new Set(changed.map((n) => n.id))
        const kept = nodes.value.filter((n) => n.uploading || (named.has(n.id) ? !replaced.has(n.id) : !roots.has(n.id) && !under(n.parent)))
        if (changed.length || kept.length !== nodes.value.length) nodes.value = [...changed, ...kept]
      }
      if (a.docs.length || a.goneDocs.length || roots.size) {
        const named = new Set([...a.docs.map((d) => d.id), ...a.goneDocs])
        setDocs([...a.docs, ...docs.value.filter((d) => !named.has(d.id) && !under(d.folder))])
      }
    }
    seq = a.seq
  }
  filesLoaded.value = true
  save()
}

let syncing = null
let again = false // asked again while an answer was on its way: it may predate the change
// syncFiles brings this device up to date with the server. to is a version
// the server announced (the Files screen's events): nothing is asked when
// the device is there already. An answer the server produced before it
// heard about a write made here would undo that write on screen, so such an
// answer is thrown away and asked for again.
export function syncFiles(to) {
  if (!restored || (to && seq != null && to <= seq)) return syncing
  if (syncing) {
    again = true
    return syncing
  }
  syncing = (async () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const started = performance.now()
      const since = seq
      let fresh
      try {
        fresh = since == null ? await listAll() : await get('/api/files?since=' + since, { quiet: true })
      } catch {
        return
      }
      // The server cannot answer from that version, or the device stopped
      // trusting its copy meanwhile (relist): list from the start.
      if (fresh.resync || seq !== since) {
        if (fresh.resync) seq = null
        continue
      }
      if (undisturbed(started)) return apply(fresh)
      await new Promise((r) => setTimeout(r, 300))
    }
  })().finally(() => {
    syncing = null
    docsKnown.value = true
    if (again) {
      again = false
      syncFiles()
    }
  })
  return syncing
}

// relist: what is on screen may not be what the server holds (a change to a
// document did not arrive), so the device gives up its version and lists.
function relist() {
  seq = null
  save()
  syncFiles()
}

let started = null
// startFiles restores this device's copy, then brings it up to date.
export function startFiles() {
  const me = user.value?.id
  if (started === me) return
  started = me
  kvDel('files') // the whole drive as one record, as earlier versions kept it
  driveRead().catch(() => null).then((copy) => {
    if (me !== user.value?.id) return
    for (const s of ['nodes', 'docs']) held[s] = new Map((copy?.[s] || []).map((x) => [x.id, x]))
    if (copy?.meta?.user === me) {
      // What was made here in the moment before the copy arrived stays.
      const mine = new Set(nodes.value.map((n) => n.id))
      nodes.value = [...nodes.value, ...copy.nodes.filter((n) => !mine.has(n.id))]
      setDocs(copy.docs, true)
      storage.value = copy.meta.storage || null
      seq = copy.meta.seq
      held.meta = JSON.stringify(copy.meta)
      filesLoaded.value = true
    }
    restored = true
    syncFiles()
  })
}

nodes.subscribe(save)
docs.subscribe(save)
docsDoubt.subscribe(() => restored && relist())

// --- one list for everything in the drive ---------------------------------
//
// An item is a folder, a file or a document, in one shape (someone who may
// only comment on a document is a viewer as far as the drive is concerned):
// { key, type: 'folder' | 'file' | 'doc', id, name, parent, owner, role,
//   access, shares, updated, size, mime, trashed, kind, ref }

const fromNode = (n) => ({ key: 'n:' + n.id, type: n.kind, id: n.id, name: n.name, parent: n.parent || '', owner: n.owner, role: n.role, access: n.access, shares: n.shares || [], updated: n.updated, size: n.size, mime: n.mime || '', trashed: n.trashed || 0, link: n.link || '', uploading: n.uploading, ref: n })
const fromDoc = (d) => ({ key: 'd:' + d.id, type: 'doc', kind: d.kind, id: d.id, name: d.title || 'Untitled', parent: d.folder || '', owner: d.owner, role: d.role === 'comment' ? 'view' : d.role, access: d.access, shares: d.shares || [], updated: d.updated, size: 0, mime: '', trashed: d.trashed || 0, ref: d })

const nodeById = computed(() => {
  const by = new Map()
  for (const n of nodes.value) by.set(n.id, n)
  return by
})

// gone: a folder above this is in the trash, so it is out of sight with it.
function gone(parent) {
  const by = nodeById.value
  for (let p = by.get(parent), guard = 0; p && guard < 40; p = by.get(p.parent), guard++) if (p.trashed) return true
  return false
}

// One item per node or document for as long as that one is unchanged: a
// change builds one item, and the rows of the others have nothing to redraw.
const made = new WeakMap()
const itemOf = (make) => (x) => made.get(x) || (made.set(x, make(x)), made.get(x))
const nodeItem = itemOf(fromNode)
const docItem = itemOf(fromDoc)

export const items = computed(() => [...nodes.value.map(nodeItem), ...docs.value.map(docItem)].filter((i) => !gone(i.parent)))
export const folders = computed(() => Object.fromEntries(items.value.filter((i) => i.type === 'folder' && !i.trashed).map((i) => [i.id, i.ref])))
export const itemByKey = computed(() => Object.fromEntries(items.value.map((i) => [i.key, i])))

// An item sits at the top level when it has no folder, or when its folder is
// one this person cannot see (a single file shared out of a private folder).
const top = (i) => !i.parent || !nodeById.value.has(i.parent)

export function listing(view, folder) {
  const me = user.value.id
  const all = items.value
  switch (view) {
    case 'folder': return all.filter((i) => !i.trashed && i.parent === folder)
    case 'shared': return all.filter((i) => !i.trashed && top(i) && i.owner !== me)
    case 'recent': return all.filter((i) => !i.trashed && i.type !== 'folder').sort((a, b) => b.updated - a.updated).slice(0, 60)
    case 'trash': return all.filter((i) => i.trashed)
    default: return all.filter((i) => !i.trashed && top(i) && i.owner === me)
  }
}

// trail is the chain of folders from the top level down to one folder.
export function trail(id) {
  const out = []
  for (let n = folders.value[id], guard = 0; n && guard < 40; n = folders.value[n.parent], guard++) out.unshift(n)
  return out
}

// viaFolders lists who can open an item through the folders above it, as
// shares with a from (the folder's name): the people and groups each folder
// is shared with, and a folder's owner when it is not the item's. Nearest
// folder first, each person or group once.
export function viaFolders(parent, owner) {
  const out = []
  const seen = new Set([owner])
  const add = (key, share, from) => !seen.has(key) && seen.add(key) && out.push({ ...share, from })
  for (let f = nodeById.value.get(parent), guard = 0; f && guard < 40; f = nodeById.value.get(f.parent), guard++) {
    add(f.owner, { user: f.owner, role: 'owner' }, f.name)
    for (const s of f.shares || []) add(s.group || s.user, s, f.name)
  }
  return out
}

export const itemHref = (i) => (i.type === 'folder' ? '/files/folder/' + i.id : i.type === 'file' ? '/files/file/' + i.id : docPath(i.ref))
// A file's content, named by its version so the browser keeps it (the server
// sends it cacheable when v matches).
export const contentUrl = (file, dl) => `/api/files/${file.id}/content?v=${file.updated}${dl ? '&dl=1' : ''}`
export const publicUrl = (token) => `${location.origin}/f/${token}`
// A link that opens a file for colleagues who already have access to it.
export const fileLink = (node) => `${location.origin}/files/file/${node.id}`

// --- what a file is --------------------------------------------------------

const ext = (name = '') => (name.includes('.') ? name.split('.').pop().toLowerCase() : '')
const textExt = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'yml', 'yaml', 'log', 'ini', 'conf', 'toml', 'html', 'htm', 'css', 'js', 'ts', 'jsx', 'tsx', 'go', 'py', 'rb', 'rs', 'java', 'c', 'h', 'cpp', 'sh', 'sql', 'svg'])
const inlineImage = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/svg+xml'])
const inlineVideo = new Set(['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime'])
const inlineAudio = new Set(['audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/flac', 'audio/aac', 'audio/x-m4a'])

// fileType sorts a file into the handful of things the drive can show.
export function fileType({ name, mime = '' }) {
  const e = ext(name)
  if (inlineImage.has(mime)) return 'image'
  if (inlineVideo.has(mime)) return 'video'
  if (inlineAudio.has(mime)) return 'audio'
  if (mime === 'application/pdf') return 'pdf'
  if (e === 'md' || e === 'markdown') return 'markdown'
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || (textExt.has(e) && !mime.startsWith('image/'))) return 'text'
  if (['doc', 'docx', 'odt', 'rtf'].includes(e)) return 'document'
  if (['xls', 'xlsx', 'ods'].includes(e)) return 'sheet'
  if (['ppt', 'pptx', 'odp', 'key'].includes(e)) return 'slides'
  if (['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz'].includes(e)) return 'archive'
  if (mime.startsWith('image/')) return 'picture'
  if (mime.startsWith('video/')) return 'film'
  if (mime.startsWith('audio/')) return 'sound'
  return 'other'
}

// opensAs says which editor can take a file over (a key of docKinds), or nothing.
export function opensAs({ name }) {
  const e = ext(name)
  if (['docx', 'odt', 'md', 'markdown', 'txt'].includes(e)) return 'doc'
  if (['xlsx', 'ods', 'csv'].includes(e)) return 'sheet'
  if (e === 'pptx') return 'slides'
  return null
}

// --- changes ---------------------------------------------------------------

function failed(e, undo) {
  undo?.()
  toast(e.message, 'error')
}

export function createFolder(name, parent = '') {
  const t = now()
  const n = { id: newId(14), kind: 'folder', name: name.trim() || 'Untitled folder', parent, owner: user.value.id, role: 'owner', access: 'private', size: 0, created: t, updated: t, shares: [] }
  upsertNode(n)
  const saved = post('/api/files/folders', { id: n.id, name: n.name, parent }).then(
    (made) => {
      const held = nodes.value.find((x) => x.id === n.id)
      if (held && held.role !== made.role) upsertNode({ ...held, role: made.role })
      return made
    },
    (e) => { failed(e, () => removeNode(n.id)); throw e },
  )
  return { node: n, saved }
}

function patchNode(node, change, body = change) {
  upsertNode({ ...node, ...change })
  return patch('/api/files/' + node.id, body).then(
    (fresh) => { upsertNode(fresh); return fresh },
    (e) => failed(e, () => upsertNode(node)),
  )
}

const stamp = (on) => (on ? now() : 0)

// The same verbs for folders, files and documents.
export const renameItem = (i, name) => (i.type === 'doc' ? renameDoc(i.ref, name) : patchNode(i.ref, { name, updated: now() }, { name }))
export const moveItem = (i, parent) => (i.type === 'doc' ? moveDoc(i.ref, parent) : patchNode(i.ref, { parent }))
// What is inside a folder in the trash stays on its owner's device, out of
// sight (gone), so a restore shows it at once.
export const trashItem = (i, on = true) => (i.type === 'doc' ? trashDoc(i.ref, on) : patchNode(i.ref, { trashed: stamp(on) }, { trashed: on }))
export const shareItem = (i, change) => (i.type === 'doc' ? shareDoc(i.ref, change) : patchNode(i.ref, change))

export function deleteItem(i) {
  if (i.type === 'doc') return deleteDoc(i.ref)
  // Everything inside a folder goes with it.
  const doomed = new Set([i.id])
  for (let grew = true; grew; ) {
    grew = false
    for (const n of nodes.value) {
      if (doomed.has(n.parent) && !doomed.has(n.id)) {
        doomed.add(n.id)
        grew = true
      }
    }
  }
  const lost = nodes.value.filter((n) => doomed.has(n.id))
  const lostDocs = docs.value.filter((d) => doomed.has(d.folder))
  nodes.value = nodes.value.filter((n) => !doomed.has(n.id))
  for (const d of lostDocs) removeDoc(d.id)
  return del('/api/files/' + i.id).then(() => syncFiles(), (e) => failed(e, () => {
    nodes.value = [...lost, ...nodes.value]
    lostDocs.forEach(upsertDoc)
  }))
}

// setPublicLink switches the "anyone with the link" address on or off and
// resolves to that address ('' when off).
export async function setPublicLink(node, on) {
  const fresh = await patch('/api/files/' + node.id, { link: on }).catch((e) => failed(e))
  if (!fresh) return ''
  upsertNode(fresh)
  return fresh.link ? publicUrl(fresh.link) : ''
}

// canMoveInto: may these items go into that folder ('' is the top level)?
export function canMoveInto(list, dest) {
  const me = user.value.id
  if (dest) {
    const f = folders.value[dest]
    if (!f || f.role === 'view') return false
    // Not into itself or into anything inside it.
    const chain = new Set(trail(dest).map((n) => n.id))
    if (list.some((i) => i.type === 'folder' && chain.has(i.id))) return false
  }
  // Someone who can only edit an item may move it around inside the shared
  // folder it lives in, not out of it.
  const top = (id) => trail(id)[0]?.id
  return list.every((i) => i.role !== 'view' && i.parent !== dest && (dest || i.owner === me) && (i.role === 'owner' || (!!i.parent && top(i.parent) === top(dest))))
}

// --- uploading -------------------------------------------------------------

const queue = []
let running = 0

function pump() {
  while (running < 3 && queue.length) {
    const job = queue.shift()
    running++
    job().finally(() => {
      running--
      pump()
    })
  }
}

function send(file, node) {
  // A PDF opens from the bytes on this device, drawn while it uploads. One
  // the server recognises only by its content (no extension) is taken then.
  const pdf = isPdf(file) ? holdPdf(file) : null
  const q = new URLSearchParams({ id: node.id, name: node.name, parent: node.parent })
  return sendBlob('/api/files/upload?' + q, file, {
    onProgress: (loaded, total) => setUpload(node.id, { loaded, total }),
    hold: (stop) => aborts.set(node.id, stop),
  }).catch((e) => {
    // The id is taken: a try before this one arrived and its answer was lost.
    if (e.status === 409) return patch('/api/files/' + node.id, { name: node.name })
    throw e
  }).then((body) => {
    if (isPdf(body)) (pdf || holdPdf(file)).as(pdfKey(contentUrl(body), body.updated))
    else pdf?.as(null)
    upsertNode(body)
    if (storage.value) storage.value = { ...storage.value, usage: storage.value.usage + body.size }
    setUpload(node.id, null)
  }, (e) => {
    pdf?.as(null)
    // Its row stays, with why, and the file to try again with.
    if (dropped.delete(node.id)) setUpload(node.id, null)
    else {
      setUpload(node.id, { failed: e.message, retry: () => start(file, node) })
      spoken.value = `${node.name}: ${e.message}`
    }
  }).finally(() => aborts.delete(node.id))
}

const setUpload = (id, u) => {
  const { [id]: _, ...rest } = uploads.value
  uploads.value = u ? { ...rest, [id]: u } : rest
}

// A new build of the app would reload the files away.
beforeUpdate(() => !Object.keys(uploads.peek()).length)

const aborts = new Map()
const dropped = new Set() // cancelled by the person while on its way
// cancelUpload takes a file off the list: one on its way, one waiting for
// its turn, or one that failed.
export function cancelUpload(id) {
  if (aborts.has(id)) {
    dropped.add(id)
    aborts.get(id)()
  }
  setUpload(id, null)
  removeNode(id)
}

function start(file, node) {
  setUpload(node.id, { loaded: 0, total: file.size })
  queue.push(() => (uploads.value[node.id] ? tracked(send(file, node)) : Promise.resolve())) // not if cancelled before its turn
  pump()
}

// uploadFiles puts files into a folder. Each shows in the list at once with
// its own progress and becomes a normal file when the server has it.
export function uploadFiles(list, parent = '') {
  const made = []
  for (const file of list) {
    const max = storage.value?.maxFile
    if (max && file.size > max) {
      toast(`${file.name} is larger than ${bytes(max)} and can't be uploaded.`, 'error')
      continue
    }
    const t = now()
    const node = { id: newId(14), kind: 'file', name: file.name, parent, owner: user.value.id, role: 'owner', access: 'private', mime: file.type || '', size: file.size, created: t, updated: t, shares: [], uploading: true }
    upsertNode(node)
    made.push(node)
    start(file, node)
  }
  return made
}

// uploadDropped handles a drop from the desktop, folders included.
export async function uploadDropped(dataTransfer, parent = '') {
  const entries = [...(dataTransfer.items || [])].map((it) => it.webkitGetAsEntry?.()).filter(Boolean)
  if (!entries.some((e) => e.isDirectory)) return uploadFiles([...dataTransfer.files], parent)
  const walk = async (entry, into) => {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej))
      uploadFiles([file], into)
      return
    }
    const { node, saved } = createFolder(entry.name, into)
    await saved
    const reader = entry.createReader()
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej))
      if (!batch.length) break
      for (const child of batch) await walk(child, node.id)
    }
  }
  for (const e of entries) await walk(e, parent).catch((err) => toast(err.message || 'That folder could not be read.', 'error'))
}

// --- mail -------------------------------------------------------------------

// attachFile hands a file from the drive to the mail engine and returns what
// the composer needs to attach it, in the mailbox the message is sent from.
export const attachFile = (node, group) => post('/api/files/' + node.id + '/to-mail' + groupQuery(group), {}, { passive: true })

// --- choosing a file from another part of the suite -------------------------

export const picker = signal(null) // { title, action, resolve } while the chooser is open

// pickFromFiles opens the file chooser and resolves to the chosen file (a
// node: { id, name, size, mime, ... }), or null if it was closed. Use
// fileLink(node) for an address colleagues with access can open, or
// setPublicLink(node, true) for one that works for anyone.
export function pickFromFiles({ title = 'Choose a file', action = 'Choose' } = {}) {
  startFiles()
  return new Promise((resolve) => {
    picker.value = { title, action, resolve: (node) => { picker.value = null; resolve(node || null) } }
  })
}

// fetchText reads the start of a text file for a preview. How far it is is
// under url in lib/progress.js transfers, as it is for fetchFile under src.
export async function fetchText(url, size = 0, limit = 1 << 20) {
  // An empty file has no range to ask for.
  const headers = size > limit ? { Range: `bytes=0-${limit - 1}` } : {}
  return (await fetchBlob(url, { key: url, size: Math.min(size, limit), headers })).blob.text()
}

// fetchFile reads a file into memory; src is where its content comes from.
export async function fetchFile(node, src = contentUrl(node), onProgress) {
  const { blob } = await fetchBlob(src, { key: src, size: node.size, onProgress })
  return new File([blob], node.name, { type: node.mime })
}
