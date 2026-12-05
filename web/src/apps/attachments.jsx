// A message's attachments as cards: a thumbnail (an image itself, a PDF's
// first page, otherwise the type's icon), the name cut in the middle so its
// extension always shows, the type and size on one line, and Download / Save
// to Files floating over the card. PDFs and images open in the attachment
// overlay (files.jsx AttachmentPreview), where the arrows step through all of
// a message's attachments; anything else downloads.
import { useEffect, useState } from 'preact/hooks'
import { Download, FolderDown } from 'lucide-preact'
import './attachments.css'
import { saveAttachment, fileType } from '../lib/files.js'
import { attachmentURL, zipURL } from '../lib/mail.js'
import { closePdf, isPdf, openPreview, pdfKey, prefetchPdf, pdfThumb, pdfThumbNow } from '../lib/pdf.js'
import { toast } from '../lib/store.js'
import { navigate } from '../lib/router.js'
import { bytes, cx } from '../lib/util.js'
import { IconButton } from '../ui.jsx'
import { ItemIcon, typeTint } from './files.jsx'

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

// The copy goes to the top of My files; a name already there gets a number
// (server freeName), and the toast opens the copy.
const saveToFiles = (a, group) => saveAttachment(a, group).then(
  (n) => toast(`Saved "${n.name}" to My files`, 'info', { label: 'Open', run: () => { closePdf(); navigate('/files/file/' + n.id) } }),
  (e) => toast(e.message, 'error'),
)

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
          return (
            <div class="attc" key={a.blobId}>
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
                <a class="icon-btn" href={pdfSrc(a, group)} download={name} title={'Download ' + name} aria-label={'Download ' + name}><Download size={16} /></a>
                <IconButton icon={FolderDown} size={16} label="Save to Files" onClick={() => saveToFiles(a, group)} />
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
