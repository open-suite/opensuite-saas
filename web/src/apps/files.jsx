// Files: the drive. Folders, uploaded files and documents of every kind in
// one place. Everything on this screen is drawn from what the device already
// holds (lib/files.js), and every change shows before the server answers.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { useComputed } from '@preact/signals'
import {
  Folder, FolderPlus, FolderUp, FolderInput, File as FileIcon, FileText, FileImage, FileVideo, FileAudio, FileArchive, FileSpreadsheet,
  Presentation, Plus, Upload, MoreHorizontal, Trash2, Users, Pencil, RotateCcw, Search, Download, Share2, Link2, Clock, HardDrive,
  ChevronRight, ChevronLeft, LayoutGrid, List as ListIcon, ArrowUp, ArrowDown, X, Check, FileInput, ExternalLink,
  ZoomIn, ZoomOut, Maximize2,
} from 'lucide-preact'
import './files.css'
import { user, peopleById, toast } from '../lib/store.js'
import { parts, navigate, back as goBack, useBack, useKeepScroll } from '../lib/router.js'
import { docKinds, openNew, convert } from '../lib/docs.js'
import {
  nodes, filesLoaded, storage, uploads, items, folders, itemByKey, listing, trail, itemHref, contentUrl, publicUrl, fileLink, fileType, opensAs,
  startFiles, syncFiles, createFolder, uploadFiles, uploadDropped, cancelUpload, renameItem, moveItem, trashItem, deleteItem, shareItem,
  setPublicLink, canMoveInto, picker, fetchText, fetchFile,
} from '../lib/files.js'
import { markdownToHtml } from '../lib/markdown.js'
import { viewer, loadViewer, pdfKey, prefetchPdf, isPdf, pdfOpen, closePdf } from '../lib/pdf.js'
import { cx, when, whenFull, bytes, copyText, idle } from '../lib/util.js'
import { during, fetchBlob, waits, forgetWait, downloadFile, downloadKey, doingOf, progressOf, loadedOf } from '../lib/progress.js'
import { Bar, Button, DownloadLink, Empty, Failed, Field, IconButton, Loading, Menu, Modal, WaitOver, keepFocus } from '../ui.jsx'
import { KindIcon, kindIcons, ShareDialog, importFile, openImport, readImport } from './docs.jsx'

const typeIcons = {
  image: FileImage, picture: FileImage, video: FileVideo, film: FileVideo, audio: FileAudio, sound: FileAudio, pdf: FileText,
  markdown: FileText, text: FileText, document: FileText, sheet: FileSpreadsheet, slides: Presentation, archive: FileArchive, other: FileIcon,
}
export const typeTint = { image: 'img', picture: 'img', video: 'media', film: 'media', audio: 'media', sound: 'media', pdf: 'pdf', sheet: 'sheet', archive: 'zip' }

export function ItemIcon({ item, size = 17 }) {
  if (item.type === 'doc') return <KindIcon kind={item.kind} />
  if (item.type === 'folder') return <span class="kind-icon kind-folder"><Folder size={size} /></span>
  const t = fileType(item)
  const Icon = typeIcons[t] || FileIcon
  return <span class={cx('kind-icon', 'kind-file', typeTint[t] && 'kind-file-' + typeTint[t])}><Icon size={size} /></span>
}

const viewNames = { mine: 'Files', shared: 'Shared with me', recent: 'Recent', trash: 'Trash' }
const viewHref = { mine: '/files', shared: '/files/shared', recent: '/files/recent', trash: '/files/trash' }
const viewIcons = { mine: HardDrive, shared: Users, recent: Clock, trash: Trash2 }

const PAGE = 120 // rows drawn at first in a long folder
const PREFS = 'os:files:prefs'
function loadPrefs() {
  try {
    return { layout: 'list', sort: 'updated', dir: -1, ...JSON.parse(localStorage.getItem(PREFS)) }
  } catch {
    return { layout: 'list', sort: 'updated', dir: -1 }
  }
}

function sorted(list, { sort, dir }, keepOrder) {
  if (keepOrder) return list
  const val = { name: (i) => i.name.toLowerCase(), updated: (i) => i.updated, size: (i) => i.size }[sort]
  return [...list].sort((a, b) => {
    if ((a.type === 'folder') !== (b.type === 'folder')) return a.type === 'folder' ? -1 : 1
    const x = val(a)
    const y = val(b)
    return (x < y ? -1 : x > y ? 1 : a.name.localeCompare(b.name)) * dir
  })
}

// fold makes a name comparable the way people type it: no case, no accents
// ("muller" finds "Müller").
const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

const isShared = (i) => i.access === 'org' || i.shares?.length > 0 || !!i.link

// --- fetched ahead of the click ---------------------------------------------
//
// A file likely to be opened next is fetched before the click, so its preview
// needs no network: a PDF parsed with its first page drawn (lib/pdf.js), a
// picture decoded. Content is cacheable by version (contentUrl), so what is
// fetched here is what the preview shows. src is where the content comes from
// (the drive, or a public link).

const PICTURE_MAX = 12 << 20
// src -> { url, done, ready, img }, oldest first. A picture is downloaded
// here and not by its <img>, which does not say how far it is; url is then
// this device's copy. done: it can be drawn without the network.
const pictures = new Map()
// load is how to get one that has no address of its own (a chat picture needs
// the chat's token): it resolves to the device's copy.
function loadPicture(src, size, priority, load) {
  let p = pictures.get(src)
  if (p) return p
  p = { url: '', done: false }
  p.ready = load ? load().then((url) => {
    p.url = url
    p.done = true
  }) : fetchBlob(src, { key: src, size, priority }).then(({ blob }) => {
    p.url = URL.createObjectURL(blob)
    p.done = true
    // Decoded ahead, and held, so showing it takes no time.
    p.img = new Image()
    p.img.src = p.url
    p.img.decode().catch(() => {})
  })
  p.ready.catch(() => pictures.get(src) === p && pictures.delete(src))
  pictures.set(src, p)
  for (const [k, old] of pictures) {
    if (pictures.size <= 24) break
    if (!old.done) continue
    pictures.delete(k)
    if (old.img) URL.revokeObjectURL(old.url)
  }
  return p
}
// pictureHere says the browser has just drawn src itself (a thumbnail that is
// the picture), so a view of it has nothing to wait for.
export const pictureHere = (src) => pictures.has(src) || pictures.set(src, { url: src, done: true })

// warmFile fetches a file that is about to be opened: pointed at, or next
// to the one in the preview. how is prefetchPdf's: { draw, priority }.
export function warmFile(i, src = contentUrl(i), how) {
  if (i.type !== 'file' || i.uploading) return
  if (isPdf(i)) prefetchPdf(pdfKey(src, i.updated), src, i.size, how)
  else if (fileType(i) === 'image' && i.size < PICTURE_MAX) loadPicture(src, i.size, 'low')
  else if (shownConverted(i) && how?.convert !== false) {
    prepare(i, src).catch(() => {})
    keepFrameProcess()
  }
}

// The browser runs sandboxed frames in a process of their own and ends it a
// few seconds after the last one closes; starting it again costs about
// 150 ms, which a converted document's first frame would show as a blank
// page. One empty sandboxed frame, made when such a file is about to be
// opened, keeps that process for the session.
const FRAME_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox'
let frameProcess = null
function keepFrameProcess() {
  if (frameProcess) return
  frameProcess = document.createElement('iframe')
  frameProcess.setAttribute('sandbox', FRAME_SANDBOX)
  frameProcess.setAttribute('aria-hidden', 'true')
  frameProcess.tabIndex = -1
  frameProcess.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden'
  frameProcess.srcdoc = framed('')
  document.body.append(frameProcess)
}

// warmList fetches what a folder on screen holds while the browser is idle,
// so a first click is as quick as a hover-and-click: pictures, PDFs with the
// first two drawn ahead, and the first two Word or OpenDocument files
// converted (each conversion is a server run, and they are rate limited).
const listed = new Set() // src already asked for
export function warmList(list, srcOf = contentUrl) {
  idle(() => {
    let drawn = 0
    let converted = 0
    for (const i of list.slice(0, 40)) {
      if (i.type !== 'file' || i.uploading) continue
      const src = srcOf(i)
      if (listed.has(src)) continue
      listed.add(src)
      warmFile(i, src, { draw: isPdf(i) && drawn++ < 2, priority: 'low', convert: shownConverted(i) && converted++ < 2 })
    }
  })
}

// A Word or OpenDocument file shows as the document it converts to, which
// needs the signed-in converter (not on a public link).
const shownConverted = (i) => fileType(i) === 'document' && !!user.value && ['docx', 'odt'].includes(extOf(i.name))

// What "Open as …" needs is made ready while the file's preview shows, so the
// click opens the new document, spreadsheet or presentation at once: the
// file and, for a text document, the conversion the editor starts from
// (which is also its preview, ConvertedView).
const converts = new Set(['docx', 'odt', 'md', 'markdown'])
const prepared = new Map() // src -> Promise<{ file, html }>, oldest first
// Conversions that are done, so a preview shows one in its first frame.
const preparedNow = (src) => prepared.get(src)?.done
function prepare(item, src) {
  let p = prepared.get(src)
  if (!p) {
    p = (async () => {
      const file = await fetchFile(item, src)
      const e = item.name.split('.').pop().toLowerCase()
      const html = converts.has(e) ? await (await convert(e === 'markdown' ? 'md' : e, 'html', file)).text() : null
      return (p.done = { file, html })
    })()
    p.catch(() => prepared.delete(src))
    prepared.set(src, p)
    for (const k of prepared.keys()) if (prepared.size > 6) prepared.delete(k)
  }
  return p
}

// What is being dragged inside the drive right now (the browser hides drag
// data until the drop, and a drop target must decide before that).
let dragging = null

export function Drive() {
  const p = parts.value
  const me = user.value.id
  useEffect(() => {
    startFiles()
    syncFiles()
    // Colleagues change things too: the server says when the organisation's
    // drive has a new version, and the device asks what changed since its
    // own. It asks on every reconnection too, so nothing missed while away
    // is lost.
    let timer = 0
    let opened = false
    const again = (to) => {
      clearTimeout(timer)
      timer = setTimeout(() => syncFiles(to), 150)
    }
    const events = new EventSource('/api/files/events')
    events.addEventListener('open', () => (opened ? again() : (opened = true)))
    events.addEventListener('files', (e) => again(Number(e.data)))
    return () => {
      events.close()
      clearTimeout(timer)
    }
  }, [])

  // Where we are.
  const fileId = p[1] === 'file' ? p[2] : null
  const openFile = fileId ? items.value.find((i) => i.type === 'file' && i.id === fileId) : null
  let view = ['shared', 'recent', 'trash'].includes(p[1]) ? p[1] : 'mine'
  let folderId = p[1] === 'folder' ? p[2] : ''
  if (openFile?.trashed) view = 'trash'
  else if (openFile && folders.value[openFile.parent]) folderId = openFile.parent
  else if (openFile && openFile.owner !== me) view = 'shared'
  const folder = folderId ? folders.value[folderId] : null
  if (folderId) view = 'folder'
  const crumbs = folder ? trail(folderId) : []
  const canAdd = view === 'mine' || (view === 'folder' && folder && folder.role !== 'view')
  const dest = view === 'folder' ? folderId : ''
  // Two files or folders of one name in one place cannot be told apart
  // (documents have titles, which may repeat).
  const nameTaken = (parent, name, except) =>
    listing(parent ? 'folder' : 'mine', parent).some((i) => i.type !== 'doc' && i.key !== except?.key && i.name.toLowerCase() === name.toLowerCase())

  const [prefs, setPrefsState] = useState(loadPrefs)
  const setPrefs = (change) => {
    const next = { ...prefs, ...change }
    setPrefsState(next)
    try {
      localStorage.setItem(PREFS, JSON.stringify(next))
    } catch {}
  }
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(() => new Set())
  const [dialog, setDialog] = useState(null)
  const [dropping, setDropping] = useState(null) // key of the folder under a drag, or 'here'
  const anchor = useRef(null)
  const dropTimer = useRef()
  const uploadInput = useRef()
  const folderInput = useRef()
  const listEl = useRef()
  const mainEl = useRef()

  const where = view + ':' + folderId
  useEffect(() => {
    setSel(new Set())
    setQ('')
  }, [where])

  const needle = fold(q.trim())
  // While files are uploading, rows keep the places they had: each one
  // finishing would otherwise move under the pointer as its time and name
  // become the server's. The list settles when the last one is in.
  const busy = Object.values(uploads.value).some((u) => !u.failed)
  const placed = useRef(null) // { order, at: key -> index } of the last list drawn
  const rows = useMemo(() => {
    const base = view === 'folder' && !folder ? [] : listing(view, folderId)
    const found = needle ? base.filter((i) => fold(i.name).includes(needle)) : base
    let list = sorted(found, prefs, view === 'recent')
    const order = where + prefs.sort + prefs.dir + needle
    const at = busy && placed.current?.order === order && placed.current.at
    if (at) list = list.map((i, n) => [at.has(i.key) ? at.get(i.key) : -1, n, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((e) => e[2])
    placed.current = { order, at: new Map(list.map((i, n) => [i.key, n])) }
    return list
  }, [items.value, where, needle, prefs.sort, prefs.dir, !!folder, busy])
  const chosen = rows.filter((i) => sel.has(i.key))
  // Back from a document opened here returns to the same place in the list.
  useKeepScroll(mainEl, 'drive:' + where, { deps: [where, rows.length > 0] })
  useEffect(() => warmList(rows), [rows])

  // A long folder is drawn a screenful at a time; more rows are added as the
  // end of the list comes near, so opening it costs the same however big it is.
  const windowKey = [where, needle, prefs.layout, prefs.sort, prefs.dir].join('|')
  const [win, setWin] = useState({ key: windowKey, n: PAGE })
  const limit = win.key === windowKey ? win.n : PAGE
  const shown = useMemo(() => (rows.length > limit ? rows.slice(0, limit) : rows), [rows, limit])
  const moreEl = useRef()
  useEffect(() => {
    if (!moreEl.current) return
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setWin({ key: windowKey, n: limit + PAGE * 2 }), { rootMargin: '900px' })
    io.observe(moreEl.current)
    return () => io.disconnect()
  }, [windowKey, limit, rows.length > limit])

  // --- selection ---
  const toggle = (key) => {
    const next = new Set(sel)
    next.has(key) ? next.delete(key) : next.add(key)
    anchor.current = key
    setSel(next)
  }
  const range = (key) => {
    const a = rows.findIndex((i) => i.key === (anchor.current || key))
    const b = rows.findIndex((i) => i.key === key)
    if (a < 0 || b < 0) return toggle(key)
    setSel(new Set([...sel, ...rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((i) => i.key)]))
  }
  const onRowClick = (e, item) => {
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault()
      toggle(item.key)
    } else if (e.shiftKey) {
      e.preventDefault()
      range(item.key)
    }
  }

  // --- actions ---
  const trash = (list) => {
    const mine = list.filter((i) => i.role === 'owner')
    if (!mine.length) return toast('Only the owner can move this to the trash.', 'error')
    mine.forEach((i) => trashItem(i))
    setSel(new Set())
    toast(mine.length === 1 ? `"${mine[0].name}" moved to the trash` : `${mine.length} items moved to the trash`, 'info', {
      label: 'Undo',
      run: () => mine.forEach((i) => trashItem(i, false)),
    })
  }
  const move = (list, to) => {
    if (!canMoveInto(list, to)) return
    list.forEach((i) => moveItem(i, to))
    setSel(new Set())
  }
  const download = (list) => {
    for (const i of list) if (i.type === 'file' && !i.uploading) downloadFile(contentUrl(i, true), i.name, i.size)
  }
  const copyLink = async (i) => toast((await copyText(i.type === 'file' ? fileLink(i) : location.origin + itemHref(i))) ? 'Link copied' : "The link couldn't be copied.")
  const openAs = (i) => {
    const from = location.pathname
    during(openAsKey(i), { doing: 'Opening', name: i.name, from: contentUrl(i) }, async () => {
      const { file, html } = await prepare(i, contentUrl(i))
      const made = await readImport(file, html)
      // Someone who went elsewhere meanwhile is not pulled back.
      if (location.pathname === from) openImport(made, i.parent && folders.value[i.parent]?.role !== 'view' ? i.parent : '')
    })
  }

  const menuFor = (i) => i.trashed ? [
    { label: 'Restore', icon: RotateCcw, onSelect: () => trashItem(i, false) },
    { label: 'Delete for ever', icon: Trash2, danger: true, onSelect: () => setDialog({ type: 'delete', items: [i] }) },
  ] : [
    i.type === 'file' && { label: 'Download', icon: Download, onSelect: () => download([i]) },
    i.type === 'file' && opensAs(i) && { label: 'Open as ' + docKinds[opensAs(i)].name.toLowerCase(), icon: FileInput, onSelect: () => openAs(i) },
    i.role !== 'view' && { label: 'Rename', icon: Pencil, hint: 'F2', onSelect: () => setDialog({ type: 'rename', item: i }) },
    i.role !== 'view' && { label: 'Move to…', icon: FolderInput, onSelect: () => setDialog({ type: 'move', items: [i] }) },
    i.role === 'owner' ? { label: 'Share', icon: Share2, onSelect: () => setDialog({ type: 'share', key: i.key }) } : { label: 'Who has access', icon: Users, onSelect: () => setDialog({ type: 'share', key: i.key }) },
    { label: 'Copy link', icon: Link2, onSelect: () => copyLink(i) },
    { label: sel.has(i.key) ? 'Deselect' : 'Select', icon: Check, onSelect: () => toggle(i.key) },
    i.role === 'owner' && { divider: true },
    i.role === 'owner' && { label: 'Move to trash', icon: Trash2, danger: true, onSelect: () => trash([i]) },
  ]

  // --- keyboard ---
  const onKey = (e) => {
    if (e.target.closest('input, textarea, select, .menu, .modal')) return
    const focused = itemByKey.value[e.target.closest?.('[data-key]')?.dataset.key]
    const acting = chosen.length ? chosen : focused ? [focused] : []
    const els = [...(listEl.current?.querySelectorAll('[data-key]') || [])]
    const at = els.indexOf(e.target.closest?.('[data-key]'))
    const step = (d) => {
      const el = els[Math.max(0, Math.min(els.length - 1, at + d))]
      if (!el) return
      e.preventDefault()
      el.focus()
      if (e.shiftKey) range(el.dataset.key)
    }
    const perRow = prefs.layout === 'grid' && els.length > 1 ? Math.max(1, els.filter((el) => el.offsetTop === els[0].offsetTop).length) : 1
    if (e.key === 'ArrowDown') step(at < 0 ? 1 : perRow)
    else if (e.key === 'ArrowUp') step(-perRow)
    else if (e.key === 'ArrowRight' && prefs.layout === 'grid') step(1)
    else if (e.key === 'ArrowLeft' && prefs.layout === 'grid') step(-1)
    else if (e.key === ' ' && focused) { e.preventDefault(); toggle(focused.key) }
    else if ((e.metaKey || e.ctrlKey) && e.key === 'a') { e.preventDefault(); setSel(new Set(rows.map((i) => i.key))) }
    else if (e.key === 'Escape' && sel.size && !fileId) { e.preventDefault(); setSel(new Set()) }
    else if ((e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey))) && acting.length && view !== 'trash') { e.preventDefault(); trash(acting) }
    else if (e.key === 'F2' && focused && focused.role !== 'view' && !focused.trashed) { e.preventDefault(); setDialog({ type: 'rename', item: focused }) }
  }

  // --- drag and drop, paste ---
  const external = (e) => [...(e.dataTransfer?.types || [])].includes('Files')
  const hover = (e, key, allowed) => {
    if (!allowed) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = external(e) ? 'copy' : 'move'
    if (dropping !== key) setDropping(key)
    clearTimeout(dropTimer.current)
    dropTimer.current = setTimeout(() => setDropping(null), 250)
  }
  const dropInto = (e, to) => {
    e.preventDefault()
    e.stopPropagation()
    setDropping(null)
    if (external(e)) uploadDropped(e.dataTransfer, to)
    else if (dragging) move(dragging, to)
    dragging = null
  }
  const droppable = (e, to, role) => (external(e) ? role !== 'view' : !!dragging && canMoveInto(dragging, to))
  const dragProps = (item) => ({
    draggable: !item.trashed && !item.uploading && item.role !== 'view',
    onDragStart: (e) => {
      const list = sel.has(item.key) ? chosen : [item]
      if (!sel.has(item.key)) setSel(new Set([item.key]))
      dragging = list
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', list.map((i) => i.name).join('\n'))
    },
    onDragEnd: () => { dragging = null; setDropping(null) },
    ...(item.type === 'folder' && !item.trashed ? {
      onDragOver: (e) => hover(e, item.key, droppable(e, item.id, item.role)),
      onDrop: (e) => dropInto(e, item.id),
    } : {}),
  })
  const targetProps = (key, to, role) => ({
    onDragOver: (e) => hover(e, key, droppable(e, to, role)),
    onDrop: (e) => dropInto(e, to),
  })

  useEffect(() => {
    const onPaste = (e) => {
      if (!canAdd || e.target.closest?.('input, textarea, [contenteditable]')) return
      const files = [...(e.clipboardData?.files || [])]
      if (!files.length) return
      e.preventDefault()
      uploadFiles(files, dest)
      toast(files.length === 1 ? `Uploading ${files[0].name}` : `Uploading ${files.length} files`)
    }
    addEventListener('paste', onPaste)
    return () => removeEventListener('paste', onPaste)
  }, [canAdd, dest])

  const pickUpload = (e) => {
    const list = [...e.target.files]
    e.target.value = ''
    if (!list.length) return
    if (!list[0].webkitRelativePath) return uploadFiles(list, dest)
    // A chosen folder arrives flat, with paths: rebuild its folders first.
    const made = { '': dest }
    const ensure = async (path) => {
      if (path in made) return made[path]
      const cut = path.lastIndexOf('/')
      const parent = await ensure(cut < 0 ? '' : path.slice(0, cut))
      const { node, saved } = createFolder(path.slice(cut + 1), parent)
      await saved
      return (made[path] = node.id)
    }
    ;(async () => {
      for (const f of list) {
        const dir = f.webkitRelativePath.split('/').slice(0, -1).join('/')
        uploadFiles([f], await ensure(dir))
      }
    })().catch((err) => toast(err.message, 'error'))
  }

  const newItems = [
    { label: 'New folder', icon: FolderPlus, onSelect: () => setDialog({ type: 'folder' }) },
    ...Object.entries(docKinds).map(([kind, k]) => ({ label: k.create, icon: kindIcons[kind], onSelect: () => openNew(kind, dest) })),
    { divider: true },
    { label: 'Upload files', icon: Upload, onSelect: () => uploadInput.current.click() },
    { label: 'Upload a folder', icon: FolderUp, onSelect: () => folderInput.current.click() },
    { label: 'Import Word, Excel or Markdown', icon: FileInput, onSelect: () => importFile(dest) },
  ]

  const usage = storage.value
  const pct = usage?.quota ? Math.min(100, (usage.usage / usage.quota) * 100) : 0
  const title = view === 'folder' ? folder?.name || '' : viewNames[view]
  const sortBy = (key) => setPrefs(prefs.sort === key ? { dir: -prefs.dir } : { sort: key, dir: key === 'name' ? 1 : -1 })
  const SortHead = ({ k, label, cls }) => (
    <button class={cx('drive-th', cls, prefs.sort === k && 'on')} onClick={() => sortBy(k)} disabled={view === 'recent'}>
      {label}{prefs.sort === k && view !== 'recent' && (prefs.dir > 0 ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
    </button>
  )
  // The list is rebuilt only when what it shows changes; opening a preview or
  // a dialog over it leaves every row as it is.
  const list = useMemo(() => prefs.layout === 'grid' ? (
    <div class={cx('drive-grid', sel.size > 0 && 'selecting')} ref={listEl}>
      {shown.map((i) => <Tile key={i.key} item={i} picked={sel.has(i.key)} drop={dropping === i.key} onPick={() => toggle(i.key)} onClick={(e) => onRowClick(e, i)} menu={menuFor(i)} drag={dragProps(i)} />)}
    </div>
  ) : (
    <div class={cx('card drive-list', sel.size > 0 && 'selecting')} ref={listEl}>
      <div class="drive-head">
        <SortHead k="name" label="Name" cls="grow" />
        <span class="drive-th c-owner">Owner</span>
        <SortHead k="updated" label="Modified" cls="c-when" />
        <SortHead k="size" label="Size" cls="c-size" />
        <span class="c-menu" />
      </div>
      {shown.map((i) => <Row key={i.key} item={i} me={me} picked={sel.has(i.key)} drop={dropping === i.key} onPick={() => toggle(i.key)} onClick={(e) => onRowClick(e, i)} menu={menuFor(i)} drag={dragProps(i)} />)}
    </div>
  ), [shown, sel, dropping, prefs.layout, prefs.sort, prefs.dir, view])
  const shareTarget = dialog?.type === 'share' ? itemByKey.value[dialog.key] : null
  const empty = !rows.length && (filesLoaded.value || view === 'trash')
  const missing = view === 'folder' && !folder && filesLoaded.value

  return (
    <div class={cx('drive', dropping === 'here' && 'dropping')} onKeyDown={onKey} {...(canAdd ? targetProps('here', dest, folder?.role) : {})}>
      <aside class="drive-side" aria-label="Places">
        {Object.keys(viewNames).map((v) => {
          const Icon = viewIcons[v]
          const on = v === view || (v === 'mine' && view === 'folder' && crumbs[0]?.owner === me) || (v === 'shared' && view === 'folder' && crumbs[0] && crumbs[0].owner !== me)
          return (
            <a key={v} href={viewHref[v]} class={cx('drive-place', on && 'on', dropping === 'place:' + v && 'drop')} {...(v === 'mine' ? targetProps('place:mine', '', 'owner') : {})}>
              <Icon size={17} /><span>{v === 'mine' ? 'My files' : viewNames[v]}</span>
            </a>
          )
        })}
        <div class="drive-usage" title={usage ? `${bytes(usage.usage)} of ${bytes(usage.quota)} used by your organisation` : ''}>
          <div class="meter"><div style={{ width: pct + '%' }} class={cx(pct > 90 && 'full')} /></div>
          <span>{usage ? `${bytes(usage.usage)} of ${bytes(usage.quota)} used` : ' '}</span>
        </div>
      </aside>

      <section class="drive-main page" ref={mainEl}>
        <div class="page-inner">
          <div class="page-head">
            <h1 class="crumbs">
              {view === 'folder' ? (
                <>
                  <a href={crumbs[0] && crumbs[0].owner !== me ? '/files/shared' : '/files'} class={cx(dropping === 'crumb:' && 'drop')} {...targetProps('crumb:', '', 'owner')}>{crumbs[0] && crumbs[0].owner !== me ? 'Shared with me' : 'Files'}</a>
                  {crumbs.map((c, i) => (
                    // Deep inside, the middle of the path folds into one "…".
                    crumbs.length > 3 && i < crumbs.length - 3 ? null : (
                      <>
                        <ChevronRight size={16} class="sep" />
                        {i === crumbs.length - 1 ? <span class="ellipsis">{c.name}</span> : (
                          <a href={'/files/folder/' + c.id} title={c.name} class={cx('ellipsis', dropping === 'crumb:' + c.id && 'drop')} {...targetProps('crumb:' + c.id, c.id, c.role)}>
                            {crumbs.length > 3 && i === crumbs.length - 3 ? '…' : c.name}
                          </a>
                        )}
                      </>
                    )
                  ))}
                </>
              ) : title}
            </h1>
            {view === 'folder' && folder && (folder.role === 'owner'
              ? <IconButton icon={Share2} label="Share this folder" onClick={() => setDialog({ type: 'share', key: 'n:' + folder.id })} />
              : <IconButton icon={Users} label="Who has access" onClick={() => setDialog({ type: 'share', key: 'n:' + folder.id })} />)}
            {canAdd && <Button icon={Upload} class="upload-btn" onClick={() => uploadInput.current.click()}>Upload</Button>}
            {canAdd && <Menu align="right" trigger={<Button kind="primary" icon={Plus}>New</Button>} items={newItems} />}
            <input ref={uploadInput} type="file" multiple hidden onChange={pickUpload} />
            <input ref={folderInput} type="file" webkitdirectory="" hidden onChange={pickUpload} />
          </div>

          <div class="drive-places-narrow tabs">
            {Object.keys(viewNames).map((v) => <a key={v} href={viewHref[v]} class={cx('tab', (v === view || (v === 'mine' && view === 'folder')) && 'on')}>{v === 'mine' ? 'My files' : viewNames[v]}</a>)}
          </div>

          {chosen.length > 0 ? (
            <div class="drive-bar selbar" role="toolbar" aria-label="Selection">
              <IconButton icon={X} label="Clear selection" onClick={() => setSel(new Set())} />
              <b>{chosen.length} selected</b>
              <span class="grow" />
              {view === 'trash' ? (
                <>
                  <Button icon={RotateCcw} onClick={() => { chosen.forEach((i) => trashItem(i, false)); setSel(new Set()) }} aria-label="Restore"><span class="wide-only">Restore</span></Button>
                  <Button kind="danger" icon={Trash2} onClick={() => setDialog({ type: 'delete', items: chosen })}>Delete for ever</Button>
                </>
              ) : (
                <>
                  {chosen.some((i) => i.type === 'file') && <Button icon={Download} onClick={() => download(chosen)} aria-label="Download"><span class="wide-only">Download</span></Button>}
                  {chosen.every((i) => i.role !== 'view') && <Button icon={FolderInput} onClick={() => setDialog({ type: 'move', items: chosen })} aria-label="Move"><span class="wide-only">Move</span></Button>}
                  {chosen.length === 1 && <Button icon={Share2} onClick={() => setDialog({ type: 'share', key: chosen[0].key })} aria-label="Share"><span class="wide-only">Share</span></Button>}
                  {chosen.some((i) => i.role === 'owner') && <Button kind="danger" icon={Trash2} onClick={() => trash(chosen)} aria-label="Move to trash"><span class="wide-only">Move to trash</span></Button>}
                </>
              )}
            </div>
          ) : (
            <div class="drive-bar">
              <div class="drive-filter">
                <Search size={15} />
                <input class="input" placeholder="Filter by name" value={q} onInput={(e) => setQ(e.target.value)} aria-label="Filter by name" />
              </div>
              <span class="grow" />
              {view === 'trash' && rows.length > 0 && <Button class="btn-ghost" icon={Trash2} onClick={() => setDialog({ type: 'delete', items: rows })}>Empty trash</Button>}
              <IconButton icon={ListIcon} label="List" active={prefs.layout === 'list'} onClick={() => setPrefs({ layout: 'list' })} />
              <IconButton icon={LayoutGrid} label="Grid" active={prefs.layout === 'grid'} onClick={() => setPrefs({ layout: 'grid' })} />
            </div>
          )}

          {missing ? (
            <div class="card"><Empty icon={Folder} title="This folder isn't available" text="It may have been moved to the trash, or it isn't shared with you."><a class="btn" href="/files">Back to Files</a></Empty></div>
          ) : empty ? (
            <div class="card">
              <Empty
                icon={viewIcons[view] || Folder}
                title={needle ? 'Nothing matches' : view === 'trash' ? 'Trash is empty' : view === 'shared' ? 'Nothing shared with you yet' : view === 'recent' ? 'Nothing recent' : view === 'folder' ? 'This folder is empty' : 'No files yet'}
                text={needle ? '' : view === 'trash' ? 'Items in the trash are deleted for ever after 30 days.' : view === 'shared' ? 'Files, folders and documents that colleagues share with you appear here.' : canAdd ? 'Drop files anywhere on this page to upload them, or create a document.' : ''}
              />
            </div>
          ) : list}
          {rows.length > limit && <div class="drive-more" ref={moreEl} />}
        </div>
        {dropping === 'here' && <div class="drop-hint"><Upload size={16} /> Drop to upload to {view === 'folder' ? `"${folder?.name}"` : 'My files'}</div>}
      </section>

      {dialog?.type === 'folder' && <NameDialog title="New folder" action="Create" initial="" placeholder="Folder name" taken={(name) => nameTaken(dest, name)} onClose={() => setDialog(null)} onSave={(name) => createFolder(name, dest)} />}
      {dialog?.type === 'rename' && <NameDialog title="Rename" action="Rename" initial={dialog.item.name} file={dialog.item.type === 'file'} taken={(name) => dialog.item.type !== 'doc' && nameTaken(dialog.item.parent, name, dialog.item)} onClose={() => setDialog(null)} onSave={(name) => renameItem(dialog.item, name)} />}
      {dialog?.type === 'move' && <MoveDialog items={dialog.items} onClose={() => setDialog(null)} onMove={(to) => { move(dialog.items, to); setDialog(null) }} />}
      {dialog?.type === 'delete' && (
        <Modal title="Delete for ever?" onClose={() => setDialog(null)} footer={<><Button onClick={() => setDialog(null)}>Cancel</Button><Button kind="danger" icon={Trash2} onClick={() => { dialog.items.forEach(deleteItem); setSel(new Set()); setDialog(null) }}>Delete for ever</Button></>}>
          <p>{dialog.items.length === 1 ? `"${dialog.items[0].name}"` : `${dialog.items.length} items`} will be removed for everyone{dialog.items.some((i) => i.type === 'folder') ? ', along with anything inside' : ''}. This can't be undone.</p>
        </Modal>
      )}
      {shareTarget && <ShareItem item={shareTarget} onClose={() => setDialog(null)} />}
      {fileId && (openFile ? (
        <Preview item={openFile} siblings={rows.filter((i) => i.type === 'file' && !i.uploading)} onShare={() => setDialog({ type: 'share', key: openFile.key })} onOpenAs={() => openAs(openFile)} />
      ) : filesLoaded.value && nodes.value.every((n) => n.id !== fileId) ? (
        <div class="preview"><Empty icon={FileIcon} title="This file isn't available" text="It may have been deleted, or it isn't shared with you."><a class="btn" href="/files">Back to Files</a></Empty></div>
      ) : null)}
    </div>
  )
}

const openAsKey = (i) => 'openas:' + i.key

// useBusy is what an item is waiting for: its upload, its download, or being
// opened as a document. Only the item concerned draws again as that moves.
function useBusy(item) {
  const key = useComputed(() => (item.type === 'file' ? [openAsKey(item), downloadKey(contentUrl(item, true))].find((k) => waits.value[k]) : undefined)).value
  useEffect(() => () => key && waits.peek()[key]?.failed && forgetWait(key), [key])
  if (item.uploading) return { doing: 'Uploading', name: item.name, ...uploads.value[item.id] }
  return key ? waits.value[key] : null
}

// Progress is how far that is, in place; after a failure, Retry (why it
// failed is under the name, which has the room).
function Progress({ w }) {
  if (w.failed) return <button type="button" class="wait-do" onClick={(e) => { e.preventDefault(); e.stopPropagation(); w.retry() }}>Retry</button>
  const part = progressOf(w)
  return (
    <span class="upl" title={doingOf(w)}>
      <Bar part={part} label={`${doingOf(w)} ${w.name}`} />
      <span class="upl-pct">{part === null ? loadedOf(w) : Math.floor(part * 100) + '%'}</span>
    </span>
  )
}

function Pick({ picked, onPick, name }) {
  return (
    <span class={cx('fpick', picked && 'on')} role="checkbox" aria-checked={picked} aria-label={'Select ' + name} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onPick() }}>
      {picked && <Check size={13} strokeWidth={3} />}
    </span>
  )
}

function RowMenu({ item, menu }) {
  return (
    <span class="c-menu" onClick={(e) => { e.preventDefault(); e.stopPropagation() }}>
      {item.uploading
        ? <IconButton icon={X} label={uploads.value[item.id]?.failed ? 'Remove' : 'Cancel upload'} onClick={() => cancelUpload(item.id)} />
        : <Menu align="right" trigger={<IconButton icon={MoreHorizontal} label="More" />} items={menu} />}
    </span>
  )
}

function Row({ item, me, picked, drop, onPick, onClick, menu, drag }) {
  const owner = peopleById.value[item.owner]
  const w = useBusy(item)
  const Tag = item.uploading || (item.trashed && item.type !== 'file') ? 'div' : 'a' // a file in the trash can still be looked at
  return (
    <Tag class={cx('list-row drive-row hover', picked && 'picked', drop && 'drop')} href={Tag === 'a' ? itemHref(item) : undefined} data-key={item.key} tabIndex={Tag === 'a' ? undefined : 0} onClick={onClick} onPointerEnter={() => warmFile(item)} {...drag}>
      <Pick picked={picked} onPick={onPick} name={item.name} />
      <ItemIcon item={item} />
      {w?.failed
        ? <span class="grow drive-failed"><span class="ellipsis name">{item.name}</span><span class="drive-why">{w.failed}</span></span>
        : <span class="grow ellipsis name">{item.name}</span>}
      {isShared(item) && <Users size={15} class="muted" aria-label="Shared" />}
      {!w && <span class="muted ellipsis c-owner">{item.owner === me ? 'You' : owner?.name}</span>}
      {w ? <span class="c-when c-up"><Progress w={w} /></span> :<span class="muted c-when" title={whenFull(item.updated * 1000)}>{when(item.updated * 1000)}</span>}
      <span class="muted c-size">{item.type === 'file' ? bytes(item.size) : item.type === 'doc' ? docKinds[item.kind]?.name || '' : ''}</span>
      <RowMenu item={item} menu={menu} />
    </Tag>
  )
}

function Tile({ item, picked, drop, onPick, onClick, menu, drag }) {
  const w = useBusy(item)
  const Tag = item.uploading || (item.trashed && item.type !== 'file') ? 'div' : 'a' // a file in the trash can still be looked at
  const thumb = item.type === 'file' && !item.uploading && fileType(item) === 'image' && item.size < 6 << 20
  return (
    <Tag class={cx('ftile', picked && 'picked', drop && 'drop')} href={Tag === 'a' ? itemHref(item) : undefined} data-key={item.key} tabIndex={Tag === 'a' ? undefined : 0} onClick={onClick} onPointerEnter={() => warmFile(item)} {...drag}>
      <span class="ftile-art">
        {thumb ? <img src={contentUrl(item)} alt="" loading="lazy" draggable={false} onLoad={() => pictureHere(contentUrl(item))} />: <ItemIcon item={item} size={30} />}
        <Pick picked={picked} onPick={onPick} name={item.name} />
      </span>
      <span class="ftile-foot">
        <span class="grow" style={{ minWidth: 0 }}>
          <span class="ellipsis name" title={item.name}>{item.name}</span>
          {w?.failed && <span class="drive-why">{w.failed}</span>}
          {w ? <Progress w={w} /> : <span class="sub ellipsis">{item.type === 'file' ? bytes(item.size) + ' · ' : ''}{when(item.updated * 1000)}</span>}
        </span>
        <RowMenu item={item} menu={menu} />
      </span>
    </Tag>
  )
}

const extOf = (name) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] || '').toLowerCase()

// NameDialog names a new folder or renames an item. For a file only the
// name before its extension is selected, as in other file managers, and
// changing the extension is pointed out; a name already used in the same
// place (taken) is refused.
function NameDialog({ title, action, initial, placeholder, file = false, taken = () => false, onSave, onClose }) {
  const [name, setName] = useState(initial)
  const input = useRef()
  const was = file && extOf(initial)
  useLayoutEffect(() => {
    input.current.focus()
    input.current.setSelectionRange(0, was ? initial.length - was.length - 1 : initial.length)
  }, [])
  const clean = name.trim()
  const clash = !!clean && clean !== initial && taken(clean)
  const ok = !!clean && !clash
  const submit = (e) => {
    e.preventDefault()
    if (!ok) return
    if (clean !== initial) onSave(clean)
    onClose()
  }
  return (
    <Modal title={title} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!ok} onClick={submit}>{action}</Button></>}>
      <form onSubmit={submit}>
        <Field
          error={clash ? `There is already something called "${clean}" here.` : ''}
          hint={was && clean && extOf(clean) !== was ? `Without ".${was}" at the end, this file may no longer open as before.` : ''}>
          <input ref={input} class="input" placeholder={placeholder} value={name} onInput={(e) => setName(e.target.value)} aria-label={placeholder || 'Name'} />
        </Field>
      </form>
    </Modal>
  )
}

function ShareItem({ item, onClose }) {
  if (item.type === 'doc') return <ShareDialog doc={item.ref} onClose={onClose} />
  const parent = folders.value[item.parent]
  const inherited = parent && (parent.access === 'org' || parent.shares?.length > 0 || parent.role !== 'owner' || parent.owner !== item.owner)
  return (
    <ShareDialog
      doc={{ ...item.ref, title: item.name }}
      save={(change) => shareItem(item, change)}
      link={{ url: item.link ? publicUrl(item.link) : '', toggle: (on) => setPublicLink(item.ref, on) }}
      note={inherited ? `Everyone who can open the folder "${parent.name}" can open this too.` : item.type === 'folder' ? 'Everything in this folder is shared along with it.' : ''}
      onClose={onClose}
    />
  )
}

// Browser is the small folder view inside the "move to" and "choose a file"
// dialogs.
function Browser({ at, setAt, files, chosen, onChoose, disabled = () => false }) {
  const me = user.value.id
  const view = at === 'shared' ? 'shared' : at ? 'folder' : 'mine'
  const here = at && at !== 'shared' ? folders.value[at] : null
  const list = sorted(listing(view, at).filter((i) => i.type === 'folder' || (files && i.type === 'file' && !i.uploading)), { sort: 'name', dir: 1 })
  const crumbs = here ? trail(at) : []
  const sharedRoot = view === 'shared' || (crumbs[0] && crumbs[0].owner !== me)
  return (
    <div class="browser">
      <div class="tabs" style={{ marginBottom: 8 }}>
        <button class={cx('tab', !sharedRoot && 'on')} onClick={() => setAt('')}>My files</button>
        <button class={cx('tab', sharedRoot && 'on')} onClick={() => setAt('shared')}>Shared with me</button>
      </div>
      {crumbs.length > 0 && (
        <div class="browser-crumbs">
          <IconButton icon={ChevronLeft} label="Up" onClick={() => setAt(crumbs.length > 1 ? crumbs[crumbs.length - 2].id : sharedRoot ? 'shared' : '')} />
          <span class="ellipsis">{crumbs.map((c) => c.name).join(' › ')}</span>
        </div>
      )}
      <div class="card browser-list">
        {list.length === 0 && <Empty icon={Folder} title={files ? 'Nothing here' : 'No folders here'} />}
        {list.map((i) => (
          <button key={i.key} class={cx('list-row hover', chosen === i.key && 'picked')} disabled={disabled(i)} onClick={() => (i.type === 'folder' ? setAt(i.id) : onChoose(i))} onDblClick={() => i.type === 'file' && onChoose(i, true)}>
            <ItemIcon item={i} />
            <span class="grow ellipsis name">{i.name}</span>
            {i.type === 'folder' ? <ChevronRight size={16} class="muted" /> : <span class="muted">{bytes(i.size)}</span>}
          </button>
        ))}
      </div>
    </div>
  )
}

function MoveDialog({ items: moving, onMove, onClose }) {
  const [at, setAt] = useState('')
  const dest = at === 'shared' ? null : at
  const ok = dest !== null && canMoveInto(moving, dest)
  const name = dest ? folders.value[dest]?.name : 'My files'
  const inside = new Set(moving.filter((i) => i.type === 'folder').map((i) => i.id))
  return (
    <Modal title={moving.length === 1 ? `Move "${moving[0].name}"` : `Move ${moving.length} items`} onClose={onClose} width={500}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!ok} onClick={() => onMove(dest)}>{dest === null ? 'Choose a folder' : `Move to ${name}`}</Button></>}>
      <Browser at={at} setAt={setAt} disabled={(i) => inside.has(i.id)} />
    </Modal>
  )
}

// FilePicker is mounted once in the shell; lib/files pickFromFiles() opens it.
export function FilePicker() {
  const p = picker.value
  const [at, setAt] = useState('')
  const [chosen, setChosen] = useState(null)
  useEffect(() => {
    setAt('')
    setChosen(null)
  }, [!!p])
  if (!p) return null
  return (
    <Modal title={p.title} onClose={() => p.resolve(null)} width={500}
      footer={<><Button onClick={() => p.resolve(null)}>Cancel</Button><Button kind="primary" disabled={!chosen} onClick={() => p.resolve(chosen.ref)}>{p.action}</Button></>}>
      <Browser at={at} setAt={(to) => { setAt(to); setChosen(null) }} files chosen={chosen?.key} onChoose={(i, now) => (now ? p.resolve(i.ref) : setChosen(i))} />
    </Modal>
  )
}

// --- preview ---------------------------------------------------------------

// The rendered Markdown lives in its own script-less frame, which cannot see
// the app's design tokens, so it is handed their current values.
function frameCss() {
  const css = getComputedStyle(document.documentElement)
  const v = (name) => css.getPropertyValue(name).trim()
  return `html{color-scheme:${v('color-scheme') || 'light'}}body{margin:0 auto;padding:28px 32px;max-width:820px;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:${v('--ink')};background:${v('--bg')};overflow-wrap:anywhere}
a{color:${v('--accent')}}pre{background:${v('--canvas')};padding:12px 14px;border-radius:8px;overflow:auto;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace}code{font:0.92em ui-monospace,Menlo,Consolas,monospace;background:${v('--sunken')};padding:1px 4px;border-radius:4px}pre code{background:none;padding:0}
blockquote{margin:12px 0;padding-left:14px;border-left:3px solid ${v('--line-strong')};color:${v('--muted')}}hr{border:0;border-top:1px solid ${v('--line')};margin:20px 0}h1,h2,h3{line-height:1.25}`
}

// PdfBody is the PDF viewer, whose code loads while the app is idle
// (lib/pdf.js); in the rare case it is not in yet, this waits for it.
function PdfBody(props) {
  const m = viewer.value
  const [failed, setFailed] = useState(false)
  const load = () => {
    setFailed(false)
    loadViewer().catch(() => setFailed(true))
  }
  useEffect(() => { if (!m) load() }, [m])
  if (m) return <m.PdfPages {...props} />
  return <div class="preview-stage">{failed ? <Failed why={LOST} onRetry={load} /> : <Loading from={props.cacheKey} name={props.name} />}</div>
}

const LOST = 'The connection was lost.'

// Media plays a film or a sound, which the browser downloads as it plays.
function Media({ item, src, film }) {
  const [state, setState] = useState('') // '', 'ready', 'failed'
  const [attempt, setAttempt] = useState(0)
  const on = { src, controls: true, autoplay: true, onLoadedMetadata: () => setState('ready'), onError: () => setState('failed') }
  if (state === 'failed') {
    return <div class="preview-stage"><Failed why="This couldn't be played. The connection may be lost, or this browser can't play this kind of file." onRetry={() => { setState(''); setAttempt((n) => n + 1) }} /></div>
  }
  return (
    <div class="preview-stage">
      {film ? <video key={attempt} {...on} playsInline /> : <div class="preview-audio"><ItemIcon item={item} size={34} /><audio key={attempt} {...on} /></div>}
      {!state && <Loading name={item.name} class="loading-over" />}
    </div>
  )
}

const IMAGE_ZOOMS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4, 6, 8]

// ImageView shows a picture fitted to the window; it zooms with the buttons,
// + and - (0 fits it again), or a click, and scrolls when larger than the view.
function ImageView({ src, name, bytes: weight, load }) {
  const [url, setUrl] = useState(() => (src.startsWith('blob:') ? src : pictures.get(src)?.done ? pictures.get(src).url : ''))
  const [failed, setFailed] = useState(null) // { why, again: worth another try }
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (url) return
    let live = true
    const p = loadPicture(src, weight, 'high', load)
    p.ready.then(() => live && setUrl(p.url), (e) => live && setFailed({ why: e.message, again: true }))
    return () => { live = false }
  }, [src, attempt])
  const img = useRef()
  const [zoom, setZoom] = useState(null) // null: fitted
  const [fit, setFit] = useState(1) // the scale fitting shows it at
  const [size, setSize] = useState(null)
  const measure = () => {
    const i = img.current
    if (i?.naturalWidth) setFit(Math.min(1, i.clientWidth / i.naturalWidth, i.clientHeight / i.naturalHeight))
  }
  const now = zoom ?? fit
  const step = (dir) => {
    const next = dir > 0 ? IMAGE_ZOOMS.find((z) => z > now + 0.001) : [...IMAGE_ZOOMS].reverse().find((z) => z < now - 0.001)
    if (next) setZoom(next)
  }
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input, textarea, select, [contenteditable], .modal')) return
      if (e.key === '+' || e.key === '=') step(1)
      else if (e.key === '-') step(-1)
      else if (e.key === '0') setZoom(null)
      else return
      e.preventDefault()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })
  useEffect(() => {
    if (zoom !== null) return
    addEventListener('resize', measure)
    return () => removeEventListener('resize', measure)
  }, [zoom])
  const style = zoom !== null && size ? { width: size.w * zoom + 'px', height: size.h * zoom + 'px' } : undefined
  // Evicted or not a picture after all: asked for once more, then given up on.
  const broken = () => {
    pictures.delete(src)
    if (attempt) return setFailed({ why: "This picture can't be shown here. Download it to open it on your device." })
    setUrl('')
    setAttempt(1)
  }
  const retry = () => {
    setFailed(null)
    setAttempt((n) => n + 1)
  }
  if (failed?.again) return <div class="preview-stage"><Failed why={failed.why} onRetry={retry} /></div>
  if (failed) return <div class="preview-stage"><Empty icon={FileImage} title={failed.why} text={name} /></div>
  if (!url) return <div class="preview-stage"><Loading from={src} name={name} /></div>
  return (
    <div class="img-view">
      <div class={cx('img-stage', zoom === null ? 'fit' : 'zoomed')} data-ready={size ? '1' : undefined}>
        <img ref={img} src={url} alt={name} style={style} onError={broken}
          onLoad={(e) => { setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight }); measure() }}
          onClick={() => setZoom(zoom === null ? (fit < 1 ? 1 : Math.min(8, fit * 2)) : null)} />
      </div>
      {size && (
        <div class="pdf-tools" onMouseDown={keepFocus}>
          <IconButton icon={ZoomOut} label="Zoom out (−)" onClick={() => step(-1)} />
          <button class="pdf-zoom" title="Fit to the window (0)" onClick={() => setZoom(null)}>{Math.round(now * 100)}%</button>
          <IconButton icon={ZoomIn} label="Zoom in (+)" onClick={() => step(1)} />
          <IconButton icon={Maximize2} label="Fit to the window (0)" active={zoom === null} onClick={() => setZoom(null)} />
        </div>
      )}
    </div>
  )
}

// A page of HTML in its own script-less frame (rendered Markdown, a
// converted document); data: pictures only.
const framed = (body) => `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>${frameCss()}</style></head><body>${body}</body></html>`

// What a file is, for someone who does not read MIME types.
const typeNames = {
  doc: 'Word document', docx: 'Word document', odt: 'OpenDocument text', rtf: 'Rich Text document',
  xls: 'Excel spreadsheet', xlsx: 'Excel spreadsheet', xlsm: 'Excel spreadsheet', ods: 'OpenDocument spreadsheet',
  ppt: 'PowerPoint presentation', pptx: 'PowerPoint presentation', odp: 'OpenDocument presentation',
  zip: 'ZIP archive', '7z': '7-Zip archive', rar: 'RAR archive', tar: 'Archive', gz: 'Compressed file', tgz: 'Compressed archive',
  eml: 'Email message', msg: 'Outlook message', ics: 'Calendar invitation', vcf: 'Contact card', exe: 'Windows program', dmg: 'Mac disk image',
}
const typeName = (item) => typeNames[extOf(item.name)] || (extOf(item.name) ? extOf(item.name).toUpperCase() + ' file' : 'File')

// PreviewBody shows one file. src is where its content comes from, so the
// same view serves the drive, a public link and a mail attachment.
// turnPages: the left and right arrows are free to turn a PDF's pages.
export function PreviewBody({ item, src, download, load, turnPages = false }) {
  const type = fileType(item)
  const textual = type === 'text' || type === 'markdown'
  const converted = shownConverted(item)
  // A conversion made ahead (warmFile) is in the first frame.
  const [text, setText] = useState(() => (converted ? preparedNow(src)?.html ?? null : null))
  const [failed, setFailed] = useState('') // why
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (converted && preparedNow(src)) return setText(preparedNow(src).html)
    setText(null)
    setFailed('')
    let live = true
    const fail = (e) => live && setFailed(e.message || "This file couldn't be shown.")
    if (textual) fetchText(src, item.size).then((t) => live && setText(t), fail)
    if (converted) prepare(item, src).then((p) => live && setText(p.html), fail)
    return () => { live = false }
  }, [src, textual, converted, attempt])
  if (type === 'image') return <ImageView src={src} name={item.name} bytes={item.size} load={load} />
  if (type === 'video' || type === 'audio') return <Media item={item} src={src} film={type === 'video'} />
  if (type === 'pdf') return <PdfBody src={src} cacheKey={pdfKey(src, item.updated)} name={item.name} size={item.size} download={download} turnPages={turnPages} />
  if (textual || converted) {
    if (failed) return <div class="preview-stage"><Failed why={failed} onRetry={() => { setFailed(''); setAttempt((n) => n + 1) }} /></div>
    if (text === null) return <div class="preview-stage"><Loading from={src} name={item.name} /></div>
    if (converted || type === 'markdown') {
      return <iframe class="preview-frame" title={item.name} sandbox={FRAME_SANDBOX} srcdoc={framed(converted ? text : markdownToHtml(text))} />
    }
    const cut = item.size > text.length * 4 && item.size > 1 << 20
    return <div class="preview-scroll"><pre class="preview-text">{text}{cut ? '\n\n… the rest of this file is not shown. Download it to see everything.' : ''}</pre></div>
  }
  return (
    <div class="preview-stage">
      {/* Every view of a file has Download in its bar. */}
      <Empty icon={typeIcons[type] || FileIcon} title="No preview for this kind of file" text={`${typeName(item)} · ${bytes(item.size)}`} />
    </div>
  )
}

function Preview({ item, siblings, onShare, onOpenAs }) {
  const at = siblings.findIndex((i) => i.id === item.id)
  const prev = at > 0 ? siblings[at - 1] : null
  const next = at >= 0 && at < siblings.length - 1 ? siblings[at + 1] : null
  const back = item.trashed ? '/files/trash' : item.parent && folders.value[item.parent] ? '/files/folder/' + item.parent : item.owner === user.value.id ? '/files' : '/files/shared'
  const as = !item.trashed && opensAs(item)
  // What "Open as …" needs is fetched (and converted) while the preview shows.
  useEffect(() => { if (as) prepare(item, contentUrl(item)).catch(() => {}) }, [item.id, as])
  // Escape is Back (lib/router.js); the arrows step through the folder in
  // place, so Back from any of them returns to the folder.
  useEffect(() => {
    const key = (e) => {
      if (e.target.closest?.('input, textarea, select, .modal')) return
      if (e.key === 'ArrowLeft' && prev) navigate(itemHref(prev), { replace: true })
      else if (e.key === 'ArrowRight' && next) navigate(itemHref(next), { replace: true })
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [item.id, prev?.id, next?.id])
  useEffect(() => {
    if (prev) warmFile(prev)
    if (next) warmFile(next)
  }, [prev?.id, next?.id])
  const owner = peopleById.value[item.owner]
  return (
    <div class="preview" role="dialog" aria-label={item.name}>
      <header class="preview-bar">
        <IconButton icon={X} label="Close (Esc)" onClick={() => goBack(back)} />
        <ItemIcon item={item} />
        <div class="grow" style={{ minWidth: 0 }}>
          <div class="ellipsis name">{item.name}</div>
          <div class="sub ellipsis">
            {item.trashed
              ? `In the trash · from ${folders.value[item.parent]?.name || 'My files'}`
              : `${bytes(item.size)} · ${owner ? (item.owner === user.value.id ? 'You' : owner.name) + ' · ' : ''}${whenFull(item.updated * 1000)}`}
          </div>
        </div>
        {siblings.length > 1 && <IconButton icon={ChevronLeft} label="Previous" disabled={!prev} onClick={() => navigate(itemHref(prev), { replace: true })} />}
        {siblings.length > 1 && <IconButton icon={ChevronRight} label="Next" disabled={!next} onClick={() => navigate(itemHref(next), { replace: true })} />}
        {as && <Button class="has-over" icon={ExternalLink} onClick={onOpenAs}><span class="wide-only">{'Open as ' + docKinds[as].name.toLowerCase()}</span><WaitOver k={openAsKey(item)} /></Button>}
        {item.trashed
          ? item.role === 'owner' && <Button icon={RotateCcw} onClick={() => trashItem(item, false)}><span class="wide-only">Restore</span></Button>
          : <Button icon={item.role === 'owner' ? Share2 : Users} onClick={onShare}><span class="wide-only">{item.role === 'owner' ? 'Share' : 'Who has access'}</span></Button>}
        <DownloadLink class="btn btn-primary" href={contentUrl(item, true)} name={item.name} size={item.size}><Download size={16} /><span class="wide-only">Download</span></DownloadLink>
      </header>
      <PreviewBody key={item.id} item={item} src={contentUrl(item)} download={contentUrl(item, true)} />
    </div>
  )
}

// AttachmentPreview shows files from elsewhere in the suite (a message's
// PDFs and pictures) in the same preview, over the whole window. The arrows
// step through them; Download floats in the corner.
export function AttachmentPreview() {
  const p = pdfOpen.value
  const root = useRef()
  const list = p?.list || []
  const at = Math.max(0, Math.min(p?.at || 0, list.length - 1))
  // step moves from what shows now, which a key pressed twice in a row
  // may have changed since this rendered.
  const step = (d) => {
    const now = pdfOpen.value
    const i = (now?.at || 0) + d
    if (now && i >= 0 && i < now.list.length) pdfOpen.value = { ...now, at: i }
  }
  const open = !!p
  // Back and Escape close it, back to the message it was opened from.
  useBack(open, closePdf)
  useEffect(() => {
    if (!open) return
    root.current?.focus()
    const key = (e) => {
      if (e.target.closest?.('input, textarea, select, .modal')) return
      if (e.key === 'ArrowLeft') step(-1)
      else if (e.key === 'ArrowRight') step(1)
      else return
      e.preventDefault()
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [open])
  if (!p) return null
  const cur = list[at]
  const { item } = cur
  return (
    <div class="preview pdf-overlay" role="dialog" aria-modal="true" aria-label={item.name} ref={root} tabIndex={-1}>
      <header class="preview-bar">
        <IconButton icon={X} label="Close (Esc)" onClick={closePdf} />
        <ItemIcon item={{ type: 'file', ...item }} />
        <div class="grow" style={{ minWidth: 0 }}>
          <div class="ellipsis name" title={item.name}>{item.name}</div>
          <div class="sub ellipsis">{bytes(item.size || 0)}{p.from ? ' · ' + p.from : ''}</div>
        </div>
        {list.length > 1 && <span class="preview-count">{at + 1} of {list.length}</span>}
        {list.length > 1 && <IconButton icon={ChevronLeft} label="Previous (←)" disabled={at === 0} onClick={() => step(-1)} />}
        {list.length > 1 && <IconButton icon={ChevronRight} label="Next (→)" disabled={at === list.length - 1} onClick={() => step(1)} />}
      </header>
      <div class="preview-body">
        <PreviewBody key={cur.src} item={item} src={cur.src} download={cur.download} load={cur.load} turnPages={list.length === 1} />
        <div class="preview-float" onMouseDown={keepFocus}>
          {cur.save
            ? <Button kind="primary" class="has-over" icon={Download} aria-label="Download" title={'Download ' + item.name} onClick={cur.save.run}><span class="wide-only">Download</span><WaitOver k={cur.save.key} /></Button>
            : <DownloadLink class="btn btn-primary" href={cur.download} name={item.name} size={item.size} aria-label="Download" title={'Download ' + item.name}><Download size={16} /><span class="wide-only">Download</span></DownloadLink>}
        </div>
      </div>
    </div>
  )
}
