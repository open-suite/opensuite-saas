// A message's attachments as cards: a thumbnail (an image itself, a PDF's
// first page, otherwise the type's icon), the name cut in the middle so its
// extension always shows, the type and size on one line, and Download / Save
// to Files (with a folder choice) / Open in Sheets or Docs floating over the
// card. PDFs and images open in the attachment overlay (files.jsx
// AttachmentPreview), where the arrows step through all of a message's
// attachments; anything else downloads.
import { useEffect, useState } from 'preact/hooks'
import { ChevronDown, Download, FileText, FolderDown, Table2 } from 'lucide-preact'
import './attachments.css'
import { saveAttachment, fileType, opensAs, saveFolder, pickFolder, startFiles } from '../lib/files.js'
import { attachmentURL, zipURL } from '../lib/mail.js'
import { closePdf, isPdf, openPreview, pdfKey, prefetchPdf, pdfThumb, pdfThumbNow } from '../lib/pdf.js'
import { toast } from '../lib/store.js'
import { navigate } from '../lib/router.js'
import { bytes, cx } from '../lib/util.js'
import { IconButton } from '../ui.jsx'
import { ItemIcon, typeTint, prepare } from './files.jsx'
import { importBlob } from './docs.jsx'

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

// The copy goes to the folder chosen last (lib/files saveFolder), the top of
// My files at first; a name already there gets a number (server freeName).
// The toast shows at once and becomes the outcome, with Open for the copy.
const openSaved = (n) => ({ label: 'Open', run: () => { closePdf(); navigate('/files/file/' + n.id) } })
function saveToFiles(a, group, folder = saveFolder()) {
  const t = toast(`Saving "${nameOf(a)}" to ${folder.name}…`)
  return saveAttachment(a, group, folder.id).then(
    (n) => t.set(`Saved "${n.name}" to ${folder.name}`, 'info', openSaved(n)),
    (e) => t.set(e.message, 'error'),
  )
}

// chooseAndSave asks for the folder first; the choice is remembered.
const chooseAndSave = (a, group) => pickFolder({ title: `Save "${nameOf(a)}" to…`, action: 'Save to' }).then((f) => f && saveToFiles(a, group, f))

// What an editor can take over: a workbook opens in Sheets, a text
// document in Docs (lib/files opensAs; presentations stay a download).
const EDITORS = {
  sheet: { label: 'Open in Sheets', icon: Table2 },
  doc: { label: 'Open in Docs', icon: FileText },
}
const editorFor = (a) => EDITORS[opensAs({ name: nameOf(a) })]
const itemOf = (a) => ({ name: nameOf(a), mime: a.type || '' })

// warmOpen fetches the file (and converts a Word or OpenDocument file) the
// moment an Open in … is in reach, as Files does for "Open as …": the click
// then only builds the new document. Conversions are rate limited, so only
// a card pointed at or an attachment in the viewer is warmed.
function warmOpen(a, group) {
  if (!editorFor(a)) return
  startFiles()
  prepare(itemOf(a), viewSrc(a, group)).catch(() => {})
  // The OpenDocument reader is not rehearsed at idle as the Excel one is.
  if (/\.ods$/i.test(nameOf(a))) import('./sheet-ods.js').catch(() => {})
}

// openIn is Files' "Open as …" for an attachment: the new document or
// spreadsheet opens at once in the remembered folder, and a copy of the file
// itself is saved beside it, behind the open.
async function openIn(a, group) {
  const folder = saveFolder()
  const ready = prepare(itemOf(a), viewSrc(a, group))
  try {
    const { file, html } = await ready
    closePdf()
    await importBlob(file, folder.id, html)
  } catch (e) {
    toast(e.message, 'error')
  }
  saveAttachment(a, group, folder.id).then(
    (n) => toast(`Saved "${n.name}" to ${folder.name}`, 'info', openSaved(n)),
    (e) => toast(e.message, 'error'),
  )
}

function Thumb({ a, group }) {
  // The picture itself, at high priority: the viewer shows it from the cache.
  if (isImage(a)) return <img src={viewSrc(a, group)} alt="" decoding="async" fetchpriority="high" />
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

// Attachments lists a message's attachments. from names the sender, shown in
// the overlay; subject names the "Download all" zip.
export function Attachments({ list, group, from, subject }) {
  // Shown, they are being read: PDFs are fetched and drawn ahead now (images
  // are fetched by their thumbnails), so they open at once.
  useEffect(() => {
    list.filter(isPdf).forEach((a) => prefetchPdf(pdfKey(pdfSrc(a, group)), pdfSrc(a, group), a.size))
  }, [list.map((a) => a.blobId).join()])

  const show = (e, i) => {
    const a = list[i]
    if (!(isPdf(a) || isImage(a)) || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return
    e.preventDefault()
    openPreview({
      at: i,
      from,
      list: list.map((x) => ({
        item: { name: nameOf(x), mime: x.type, size: x.size },
        src: viewSrc(x, group),
        download: pdfSrc(x, group),
        onSave: () => saveToFiles(x, group),
        onPick: () => chooseAndSave(x, group),
        openIn: editorFor(x) && { ...editorFor(x), title: `${editorFor(x).label}; a copy is saved to Files`, run: () => openIn(x, group), warm: () => warmOpen(x, group) },
      })),
    })
  }
  const total = list.reduce((s, a) => s + (a.size || 0), 0)
  const zipName = (subject || 'Attachments').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'Attachments'
  return (
    <section class="attc-wrap" aria-label="Attachments">
      {list.length > 1 && (
        <div class="attc-bar">
          <span class="muted">{list.length} attachments · <span class="attc-num">{bytes(total)}</span></span>
          <a class="btn btn-ghost attc-all" href={zipURL(list, zipName + '.zip', group)} download={zipName + '.zip'}><Download size={15} />Download all</a>
        </div>
      )}
      <div class="attc-list">
        {list.map((a, i) => {
          const name = nameOf(a)
          const [head, tail, ext] = splitName(name)
          const t = fileType({ name, mime: a.type })
          const viewable = isPdf(a) || isImage(a)
          const ed = editorFor(a)
          return (
            <div class="attc" key={a.blobId} onPointerEnter={ed && (() => warmOpen(a, group))} onFocusIn={ed && (() => warmOpen(a, group))}>
              <a class="attc-main" href={pdfSrc(a, group)} download={name} title={name} onClick={(e) => show(e, i)}
                aria-label={(viewable ? 'Open ' : 'Download ') + name}>
                <span class={cx('attc-thumb', isImage(a) && 'is-image', isPdf(a) && 'is-pdf')}><Thumb a={a} group={group} /></span>
                <span class="attc-info">
                  <span class="attc-name"><span class="attc-head">{head}</span><span class="attc-tail">{tail}</span></span>
                  <span class="attc-meta">
                    {ext && <span class={cx('attc-ext', 'kind-file', typeTint[t] && 'kind-file-' + typeTint[t])}>{ext}</span>}
                    <span class="attc-size">{bytes(a.size || 0)}</span>
                  </span>
                </span>
              </a>
              <div class="attc-actions">
                {ed && <IconButton icon={ed.icon} size={16} label={ed.label} onClick={() => openIn(a, group)} />}
                <a class="icon-btn" href={pdfSrc(a, group)} download={name} title={'Download ' + name} aria-label={'Download ' + name}><Download size={16} /></a>
                <IconButton icon={FolderDown} size={16} label="Save to Files" title={`Save to ${saveFolder().name}`} onClick={() => saveToFiles(a, group)} />
                <IconButton icon={ChevronDown} size={14} class="attc-pick" label="Save to a folder…" onClick={() => chooseAndSave(a, group)} />
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
