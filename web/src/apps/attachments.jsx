// A message's attachments as cards: a thumbnail (an image itself, a PDF's
// first page, otherwise the type's icon), the name cut in the middle so its
// extension always shows, the type and size on one line, and Download
// floating over the card. A click opens the attachment in the app: PDFs and
// images in the attachment overlay (files.jsx AttachmentPreview, whose
// arrows step through the message's PDFs and images), Word, OpenDocument,
// text and Markdown in Docs, Excel, OpenDocument spreadsheets and CSV in
// Sheets, PowerPoint in Slides. Anything else downloads.
import { useEffect, useRef, useState } from 'preact/hooks'
import { Download } from 'lucide-preact'
import './attachments.css'
import { fileType, opensAs, nodes, upsertNode } from '../lib/files.js'
import { attachmentURL, groupQuery, zipURL } from '../lib/mail.js'
import { isPdf, openPreview, pdfKey, prefetchPdf, pdfThumb, pdfThumbNow } from '../lib/pdf.js'
import { user, upsertDoc, removeDoc } from '../lib/store.js'
import { get, post } from '../lib/api.js'
import { createDoc, docPath, findDoc } from '../lib/docs.js'
import { navigate } from '../lib/router.js'
import { bytes, cx, idle } from '../lib/util.js'
import { during, downloadKey, fetchBlob } from '../lib/progress.js'
import { DownloadLink, Wait } from '../ui.jsx'
import { ItemIcon, pictureHere, typeTint } from './files.jsx'
import { readImport, openImport, textHtml } from './docs.jsx'

// The types the server lets a browser show inline (server/mail.go inlineImage).
const IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
export const isImage = (a) => IMAGES.has(a?.type)

const nameOf = (a) => a.name || 'attachment'
const pdfSrc = (a, group) => attachmentURL(a, group, '&dl=1')
const viewSrc = (a, group) => (isPdf(a) ? pdfSrc(a, group) : attachmentURL(a, group))

// splitName cuts a name into a head that may be shortened and a tail that
// always shows: the extension and the few characters before it.
export function splitName(name) {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && name.length - dot <= 9 ? name.slice(dot) : ''
  const stem = name.slice(0, name.length - ext.length)
  const keep = Math.min(4, stem.length)
  return [stem.slice(0, stem.length - keep), stem.slice(stem.length - keep) + ext, ext.slice(1).toUpperCase()]
}

// What opens in an editor (lib/files opensAs): a text document in Docs, a
// workbook in Sheets, a presentation in Slides.
const kindOf = (a) => opensAs({ name: nameOf(a) })
const chunks = { doc: () => import('./editor.jsx'), sheet: () => import('./sheet.jsx'), slides: () => import('./slides.jsx') }
const AHEAD_MAX = 20 << 20 // larger files are read on the click
const DWELL = 400 // ms a message is on screen before its conversions are asked for

// An attachment is known by its mailbox, its message and its blob. The
// server keeps which document each one became (server/maildocs.go), so a
// second open, on any device and by anyone in a group's mailbox, opens that
// document again instead of making another.
const keyOf = (a, email, group) => `${group?.id || ''}/${email}/${a.blobId}`
const became = new Map() // key -> doc id
const asked = new Map() // mailbox/message -> Promise, the server's answer
function lookup(email, group) {
  const k = `${group?.id || ''}/${email}`
  if (!asked.has(k)) {
    asked.set(k, get(`/api/mail/docs?email=${encodeURIComponent(email)}${groupQuery(group, '&')}`, { quiet: true }).then(
      (found) => {
        for (const [blob, d] of Object.entries(found)) {
          if (!findDoc(d.id)) upsertDoc(d)
          became.set(`${k}/${blob}`, d.id)
        }
      },
      () => asked.delete(k),
    ))
  }
  return asked.get(k)
}

// Attachments read ahead into what their document starts from (docs.jsx
// readImport), for a message that has been on screen DWELL ms
// (warmAttachments). The bytes are fetched at low priority; once the
// server has said the attachment has no document yet, a text document is
// converted (rate limited, so only for a message still on screen), then, at
// idle, the work on this device (the workbook, the deck, the document's
// first state) runs one attachment at a time, so the mail screen never
// waits on it. A click on one not ready yet takes it out of every wait.
const ahead = new Map() // key -> job, oldest first
let cpu = Promise.resolve()
function turn(job, fn) {
  let done
  const p = new Promise((res, rej) => (done = [res, rej]))
  job.go = () => {
    if (!job.ran) {
      job.ran = true
      Promise.resolve().then(fn).then(...done)
    }
    return p.catch(() => {})
  }
  if (job.now) job.go()
  cpu = cpu.then(() => job.ran || new Promise((r) => idle(r))).then(job.go)
  return p
}
function readAhead(a, group, k, known, now = false) {
  let job = ahead.get(k)
  if (!job) {
    job = { now }
    const file = fetchBlob(viewSrc(a, group), { key: 'att:' + k, size: a.size, priority: now ? 'high' : 'low' })
      .then(({ blob }) => new File([blob], nameOf(a), { type: a.type || '' }))
    job.promise = Promise.all([file, known]).then(async ([f]) => {
      if (!job.now && (job.dropped || became.has(k))) throw new Error('not needed')
      const html = kindOf(a) === 'doc' ? await textHtml(f) : null
      return turn(job, () => readImport(f, html))
    })
    job.promise.catch(() => ahead.get(k) === job && ahead.delete(k))
    ahead.set(k, job)
    for (const old of ahead.keys()) if (ahead.size > 12) ahead.delete(old)
  }
  if (now) {
    job.now = true
    job.go?.()
  }
  return job.promise
}

// warmAttachments starts DWELL ms after a message's cards show, so nothing
// of it (not even starting a request, which costs the page time too) lands
// in the frame that shows the message, and a message passed over costs
// nothing: each attachment is read ahead, unless the server says it became
// a document before, which is then held in memory by its editor. It returns
// what stops the reading of a message no longer on screen.
function warmAttachments(list, email, group) {
  const jobs = []
  const timer = setTimeout(() => {
    const known = lookup(email, group)
    for (const a of list) {
      const k = keyOf(a, email, group)
      if (became.has(k) || (a.size || 0) > AHEAD_MAX) continue
      if (!ahead.has(k)) readAhead(a, group, k, known)
      const job = ahead.get(k)
      job.dropped = false
      jobs.push(job)
    }
    known.then(() => {
      for (const a of list) {
        const d = findDoc(became.get(keyOf(a, email, group)))
        if (d) idle(() => chunks[d.kind]?.().then((m) => m.warmOne?.(d.id)).catch(() => {}))
      }
    })
  }, DWELL)
  return () => {
    clearTimeout(timer)
    jobs.forEach((j) => (j.dropped = true))
  }
}

// The "From mail" folder the server files new documents in, when this
// device knows it already; the server's answer files it there otherwise.
const fromMail = () => nodes.value.find((n) => n.kind === 'folder' && !n.parent && !n.trashed && n.owner === user.value?.id && n.name === 'From mail')?.id || ''

// openInApp opens an attachment in its editor: the document it became
// before, or a new one made at once from what was read ahead, which the
// server files behind (or answers with the one made meanwhile elsewhere).
// The card shows the wait of 'open:' + key. Someone who went elsewhere while
// it was being read is not pulled back: what was read is kept for next time.
const openKey = (k) => 'open:' + k
function openInApp(a, email, group, here) {
  const k = keyOf(a, email, group)
  during(openKey(k), { doing: 'Opening', name: nameOf(a), from: 'att:' + k }, async () => {
    if (!became.has(k)) await lookup(email, group)
    const known = findDoc(became.get(k))
    const made = known && !known.trashed ? null : await readAhead(a, group, k, Promise.resolve(), true)
    if (!here.current) return
    if (!made) return navigate(docPath(known))
    openMade(a, email, group, k, made)
  })
}

function openMade(a, email, group, k, made) {
  ahead.delete(k)
  const send = (body) => post('/api/mail/docs' + groupQuery(group), { ...body, email, blob: a.blobId })
  // A file from outside is not linked to our spreadsheets for naming them;
  // whoever opened it can (Data > Linked spreadsheets).
  const { doc, saved } = openImport({ ...made, links: null }, fromMail(), (kind, o) => createDoc(kind, { ...o, send }))
  became.set(k, doc.id)
  saved.then(({ doc: d, folder }) => {
    if (folder) upsertNode(folder)
    became.set(k, d.id)
    if (d.id === doc.id) return upsertDoc({ ...(findDoc(doc.id) || doc), folder: d.folder, shares: d.shares })
    // Someone else's open of the same attachment got there first.
    removeDoc(doc.id)
    upsertDoc(d)
    if (location.pathname === docPath(doc)) navigate(docPath(d), { replace: true })
  }, () => became.get(k) === doc.id && became.delete(k))
}

function Thumb({ a, group }) {
  const [lost, setLost] = useState(false)
  // The picture itself, at high priority: the viewer shows it from the cache.
  if (isImage(a) && !lost) return <img onError={() => setLost(true)} src={viewSrc(a, group)} alt="" decoding="async" fetchpriority="high" onLoad={() => pictureHere(viewSrc(a, group))} />
  if (isPdf(a)) return <PdfThumb a={a} group={group} />
  return <ItemIcon item={{ type: 'file', name: nameOf(a), mime: a.type }} size={26} />
}

function PdfThumb({ a, group }) {
  const src = pdfSrc(a, group)
  const key = pdfKey(src)
  const [url, setUrl] = useState(() => pdfThumbNow(key))
  useEffect(() => {
    let live = true
    if (!url) pdfThumb(key, src, a.size).then((u) => live && u && setUrl(u))
    return () => { live = false }
  }, [key])
  return url ? <img class="attc-page" src={url} alt="" /> : <ItemIcon item={{ type: 'file', name: nameOf(a), mime: 'application/pdf' }} size={26} />
}

// Attachments lists a message's attachments. email is the message's id;
// from names the sender, shown in the overlay; subject names the "Download
// all" zip.
export function Attachments({ list, email, group, from, subject }) {
  const blobs = list.map((a) => a.blobId).join()
  // Shown, they are being read: PDFs are fetched and drawn ahead now (images
  // are fetched by their thumbnails), so they open at once, and what opens
  // in an editor is made ready (warmAttachments).
  useEffect(() => {
    list.filter(isPdf).forEach((a) => prefetchPdf(pdfKey(pdfSrc(a, group)), pdfSrc(a, group), a.size))
    const editable = list.filter(kindOf)
    if (email && editable.length) return warmAttachments(editable, email, group)
  }, [blobs, email, group?.id])

  const here = useRef(true) // the cards are still on screen
  useEffect(() => {
    here.current = true
    return () => (here.current = false)
  }, [])
  const viewable = list.filter((a) => isPdf(a) || isImage(a))
  const open = (e, a) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return
    if (isPdf(a) || isImage(a)) {
      e.preventDefault()
      openPreview({
        at: viewable.indexOf(a),
        from,
        list: viewable.map((x) => ({ item: { name: nameOf(x), mime: x.type, size: x.size }, src: viewSrc(x, group), download: pdfSrc(x, group) })),
      })
    } else if (kindOf(a) && email) {
      e.preventDefault()
      openInApp(a, email, group, here)
    }
  }
  const total = list.reduce((s, a) => s + (a.size || 0), 0)
  const zipName = (subject || 'Attachments').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'Attachments'
  return (
    <section class="attc-wrap" aria-label="Attachments">
      {list.length > 1 && (
        <div class="attc-bar">
          <span class="muted">{list.length} attachments · <span class="attc-num">{bytes(total)}</span></span>
          <DownloadLink class="btn btn-ghost attc-all" href={zipURL(list, zipName + '.zip', group)} name={zipName + '.zip'} size={total}><Download size={15} />Download all</DownloadLink>
        </div>
      )}
      <div class="attc-list">
        {list.map((a) => {
          const name = nameOf(a)
          const [head, tail, ext] = splitName(name)
          const t = fileType({ name, mime: a.type })
          const opens = isPdf(a) || isImage(a) || (kindOf(a) && email)
          return (
            <div class="attc" key={a.blobId}>
              <DownloadLink quiet class="attc-main" href={pdfSrc(a, group)} name={name} size={a.size} title={name} onClick={(e) => open(e, a)}
                aria-label={(opens ? 'Open ' : 'Download ') + name}>
                <span class={cx('attc-thumb', isImage(a) && 'is-image', isPdf(a) && 'is-pdf')}><Thumb a={a} group={group} /></span>
                <span class="attc-info">
                  <span class="attc-name"><span class="attc-head">{head}</span><span class="attc-tail">{tail}</span></span>
                  <span class="attc-meta">
                    {ext && <span class={cx('attc-ext', 'kind-file', typeTint[t] && 'kind-file-' + typeTint[t])}>{ext}</span>}
                    <span class="attc-size">{bytes(a.size || 0)}</span>
                  </span>
                </span>
              </DownloadLink>
              <div class="attc-actions">
                <DownloadLink quiet class="icon-btn" href={pdfSrc(a, group)} name={name} size={a.size} title={'Download ' + name} aria-label={'Download ' + name}><Download size={16} /></DownloadLink>
              </div>
              {/* How far opening or downloading it is, over the thumbnail. */}
              <Wait k={openKey(keyOf(a, email, group))} class="attc-wait" />
              <Wait k={downloadKey(pdfSrc(a, group))} class="attc-wait" />
            </div>
          )
        })}
      </div>
    </section>
  )
}
