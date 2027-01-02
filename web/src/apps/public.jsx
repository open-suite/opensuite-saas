// The page behind a public link: a file or a folder someone chose to open to
// anyone who has the address. No account, nothing else of the suite.
import { useEffect, useRef, useState } from 'preact/hooks'
import { Download, ChevronRight, Link2Off, X } from 'lucide-preact'
import './files.css'
import { get } from '../lib/api.js'
import { bytes, when, idle } from '../lib/util.js'
import { warmPdf } from '../lib/pdf.js'
import { DownloadLink, Empty, Failed, Loading, Logo } from '../ui.jsx'
import { ItemIcon, PreviewBody, warmFile, warmList } from './files.jsx'

const asItem = (n) => ({ ...n, type: n.kind })

// What this page has been told, by link and item, so that going back to a
// folder, or into a file it lists, shows at once. Each is asked for again
// behind the view, which a switched-off link then replaces with the reason.
const seen = new Map() // token + '/' + item id ('' for the linked item) -> answer
const infoUrl = (token, at) => `/api/public/${encodeURIComponent(token)}${at ? '?at=' + encodeURIComponent(at) : ''}`

function learn(token, at, data) {
  seen.set(token + '/' + at, data)
  // A file listed in a folder is known from the listing.
  const parent = data.at.id === data.root.id ? '' : data.at.id
  for (const n of data.items || []) {
    if (n.kind === 'file' && !seen.has(token + '/' + n.id)) seen.set(token + '/' + n.id, { root: data.root, at: n, org: data.org, parent })
  }
}

// lookAhead asks for a folder pointed at, so opening it is instant too.
function lookAhead(token, id) {
  if (!seen.has(token + '/' + id)) get(infoUrl(token, id), { quiet: true }).then((d) => learn(token, id, d), () => {})
}

export function PublicLink({ token, at = '' }) {
  const key = token + '/' + at
  const [, setTick] = useState(0)
  const [error, setError] = useState(null) // { key, message, again: worth another try }
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    get(infoUrl(token, at), { quiet: true }).then(
      (d) => {
        learn(token, at, d)
        if (live) setTick((t) => t + 1)
      },
      (e) => {
        seen.delete(key)
        if (live) setError({ key, message: e.message, again: !e.status || e.status >= 500 })
      },
    )
    return () => { live = false }
  }, [key, attempt])
  useEffect(() => { idle(warmPdf) }, [])
  // What was shown before stays until the answer for the new address is in.
  const last = useRef(null)
  const data = seen.get(key) || last.current
  last.current = data
  useEffect(() => {
    if (data) document.title = data.at.name + ' · Open Suite'
  }, [data?.at.id])
  const base = '/f/' + token
  const content = (n, dl) => `/api/public/${token}/content/${n.id}?v=${n.updated}${dl ? '&dl=1' : ''}`
  const shown = data?.at
  useEffect(() => {
    if (shown?.kind === 'folder') warmList(data.items.map(asItem), (i) => content(i))
  }, [shown?.id, data?.items])
  const failed = error?.key === key ? error.message : ''
  return (
    <div class="public">
      <header class="public-bar">
        <a class="public-brand" href="/" aria-label="Open Suite"><Logo size={26} /><span class="wide-only">Open Suite</span></a>
        {shown && !failed && (
          <>
            <ItemIcon item={asItem(shown)} />
            <div class="grow" style={{ minWidth: 0 }}>
              <div class="ellipsis name">{shown.name}</div>
              <div class="sub ellipsis">Shared by {data.org}{shown.kind === 'file' ? ' · ' + bytes(shown.size) : ''}</div>
            </div>
            {shown.kind === 'file' && shown.id !== data.root.id && <a class="icon-btn" href={base + (data.parent ? '/' + data.parent : '')} aria-label="Back to the folder" title="Back to the folder"><X size={18} /></a>}
            {shown.kind === 'file'
              ? <DownloadLink class="btn btn-primary" href={content(shown, true)} name={shown.name} size={shown.size}><Download size={16} /> Download</DownloadLink>
              // A folder can be of any size, which nothing here knows: the
              // browser downloads it and shows how far it is.
              : data.items?.length > 0 && <a class="btn" href={`/api/public/${token}/zip${shown.id === data.root.id ? '' : '?at=' + shown.id}`} download={shown.name + '.zip'}><Download size={16} /> Download all</a>}
          </>
        )}
      </header>
      <div class="public-body">
        {failed && error.again ? (
          <Failed why={failed} onRetry={() => { setError(null); setAttempt((n) => n + 1) }} />
        ) : failed ? (
          <Empty icon={Link2Off} title="This link isn't available" text={failed} />
        ) : !shown ? <Loading /> : shown.kind === 'file' ? (
          <PreviewBody key={shown.id} item={asItem(shown)} src={content(shown)} download={content(shown, true)} />
        ) : (
          <div class="page-inner">
            {data.path?.length > 0 && (
              <div class="page-head">
                <h1 class="crumbs">
                  <a href={base}>{data.root.name}</a>
                  {data.path.map((c, i) => (
                    <>
                      <ChevronRight size={16} class="sep" />
                      {i === data.path.length - 1 ? <span class="ellipsis">{c.name}</span> : <a class="ellipsis" href={base + '/' + c.id}>{c.name}</a>}
                    </>
                  ))}
                </h1>
              </div>
            )}
            <div class="card">
              {data.items?.length === 0 && <Empty title="This folder is empty" />}
              {data.items?.map((n) => (
                <a class="list-row" key={n.id} href={base + '/' + n.id}
                  onPointerEnter={() => (n.kind === 'folder' ? lookAhead(token, n.id) : warmFile(asItem(n), content(n)))}>
                  <ItemIcon item={asItem(n)} />
                  <span class="grow ellipsis" style={{ fontWeight: 550 }}>{n.name}</span>
                  <span class="muted">{n.kind === 'file' ? bytes(n.size) : ''}</span>
                  <span class="muted" style={{ width: 90, textAlign: 'right' }}>{when(n.updated * 1000)}</span>
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
