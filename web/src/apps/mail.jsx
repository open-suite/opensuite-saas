import { takeMailShared } from '../lib/share.js'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { render, Fragment } from 'preact'
import { computed, signal } from '@preact/signals'
import {
  Inbox, Send, FileEdit, Archive, Trash2, ShieldAlert, Folder, PenSquare, Search, Reply, ReplyAll, Forward, Star,
  MailOpen, Paperclip, ArrowLeft, Image as ImageIcon, Mail as MailIcon,
  Users, UserRound, Settings2, Eye, CornerUpLeft, CircleCheck, Clock, MailX,
  BookOpen, SlidersHorizontal, PanelRight, PanelBottom, Square, Rows3, Rows4, ChevronDown, Download, FileCode,
  Check, CheckSquare, MoreVertical, X, Filter,
} from 'lucide-preact'
import { pdfOpen } from '../lib/pdf.js'
import { Attachments } from './attachments.jsx'
import './mail.css'
import './groups.css'
import { toast, boot, user, peopleById, stored } from '../lib/store.js'
import { query, navigate, path, layer, openLayer, closeLayer, useBack, useKeepScroll } from '../lib/router.js'
import { own, boxFor, allBoxes, myGroups, mailReady, listKey, readMark, replyMark, attachmentURL, undeliveredMark, settled, STARRED, UNREAD, notCalendar, isLocal, addrText } from '../lib/mail.js'
import { mayManage, shortName } from '../lib/groups.js'
import { cx, when, whenFull, escapeHtml, idle } from '../lib/util.js'
import { mailHtml, readerHtml } from '../lib/mail-html.js'
import { during, waits } from '../lib/progress.js'
import { Avatar, Button, Empty, Failed, IconButton, Loading, Menu, Modal, Wait } from '../ui.jsx'
import { Invitation } from './agenda.jsx'
import { addressBook } from '../lib/contacts.js'
import { splitThreadActions } from '../lib/prefs.js'

const folderIcon = { inbox: Inbox, sent: Send, drafts: FileEdit, archive: Archive, trash: Trash2, junk: ShieldAlert }
const folderName = { inbox: 'Inbox', sent: 'Sent', drafts: 'Drafts', archive: 'Archive', trash: 'Trash', junk: 'Spam' }
const emptyText = { drafts: 'Messages you start and close are kept here.', sent: 'Mail you send is kept here.', archive: 'Conversations you archive are kept here.', trash: 'Deleted conversations are kept here.', junk: 'Mail that looks like spam is kept here.' }
const label = (m) => folderName[m.role] || m.name
// Names come from the message, else from the address book, so a colleague
// typed as a bare address still shows by name.
const known = computed(() => Object.fromEntries(addressBook.value.filter((a) => a.name).map((a) => [a.email.toLowerCase(), a.name])))
const person = (a) => a?.name || known.value[a?.email?.toLowerCase()] || a?.email || ''
const addrList = (list) => (list || []).map(addrText).filter(Boolean).join(', ')
const blobURL = attachmentURL
// topic is a conversation's subject without the Re: and Fwd: of replies, so
// the list row and the heading say the same.
const topic = (s) => (s || '').replace(/^\s*((re|fwd?|aw|wg|sv)\s*:\s*)+/i, '') || '(no subject)'

// --- reading -------------------------------------------------------------

// buildFrame turns a message into a self-contained page for a script-less
// frame: only the markup lib/mail-html.js lets through, inline images wired
// to their attachments, and remote images loaded only when the reader asks.
// reader: only its text and structure, in the app's own type (readerHtml).
const htmlOf = (email) => {
  const part = email.htmlBody?.[0]
  return part?.type === 'text/html' ? email.bodyValues?.[part.partId]?.value || '' : ''
}
// Each reply quotes the one before it, a step further in: a long exchange
// ended at a word a line. Whatever indent the sender's program wrote, the
// second and third level take a small step, and from the fourth on a quote
// keeps its place and has a line above it instead.
const deepQuotes = 'blockquote blockquote{margin-left:0!important;margin-right:0!important;padding-left:12px!important;padding-right:0!important}blockquote blockquote blockquote blockquote{margin:8px 0 0!important;padding:8px 0 0!important;border:0!important;border-top:1px solid #cbd5e0!important}'
const LOOK = deepQuotes + 'body{margin:0;padding:12px 4px;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#102033;background:#fff;overflow-wrap:break-word}img{max-width:100%;height:auto}a{color:#1269e8}blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #cbd5e0;color:#617385}table{max-width:100%}pre{white-space:pre-wrap}'
const READER = LOOK + 'body{max-width:680px;font-size:16px;line-height:1.6;overflow-wrap:anywhere}p,ul,ol,.wide,.part{margin:.8em 0}li ul,li ol{margin:0}h1,h2,h3,h4,h5,h6{margin:1.2em 0 .5em;font-size:18px;line-height:1.35}h1{font-size:21px}ul,ol{padding-left:22px}hr{border:0;border-top:1px solid #dde3ea;margin:1.2em 0}.wide{overflow-x:auto}table{max-width:none;border-collapse:collapse;font-size:15px;overflow-wrap:normal}th,td{padding:6px 14px 6px 0;border-bottom:1px solid #dde3ea;text-align:left;vertical-align:top}'
function buildFrame(email, showRemote, group, reader) {
  const html = htmlOf(email)
  let body
  let blocked = 0
  if (html) {
    const cids = Object.fromEntries((email.attachments || []).filter((a) => a.cid).map((a) => [a.cid, a]))
    body = (reader ? readerHtml : mailHtml)(html, (src) => {
      if (src.startsWith('cid:')) {
        const a = cids[src.slice(4)]
        return a ? blobURL({ ...a, name: a.name || 'image' }, group) : ''
      }
      if (/^data:image\//i.test(src)) return src
      const remote = src.startsWith('//') ? 'https:' + src : src
      if (!/^https?:\/\//i.test(remote)) return ''
      if (showRemote) return remote
      blocked++
      return ''
    })
  } else {
    const tp = email.textBody?.[0]
    const text = (tp && email.bodyValues?.[tp.partId]?.value) || email.preview || ''
    body = '<div style="white-space:pre-wrap;word-break:break-word">' + escapeHtml(text).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>') + '</div>'
  }
  const blobOrigin = `${location.origin}/api/mail/blob/`
  const csp = `default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src ${blobOrigin} data:${showRemote ? ' https: http:' : ''}`
  const page = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>html{color-scheme:light}${reader ? READER : LOOK}</style>
</head><body>${body}</body></html>`
  return { page, blocked }
}

// fitFrame lays a message out and gives its frame the size that takes. Mail
// is often made for a wide window: where it runs past the frame, or squeezes
// its text into slivers on a phone, it is laid out wider and shown smaller,
// its design left alone. Never under SMALLEST; past that it scrolls.
const DESIGNED = 600 // the width mail is usually made for
const SMALLEST = 0.4 // what that takes on a small phone
function fitFrame(f, room) {
  const root = f.contentDocument.documentElement
  Object.assign(f.style, { width: '', height: '', transform: '', marginBottom: '' })
  let width = room
  if (root.scrollWidth > room + 1) {
    // A long address or code in a table holds its column open: it may break.
    for (const n of texts(f.contentDocument)) if (/\S{25}/.test(n.data)) n.parentElement.style.overflowWrap = 'anywhere'
    width = Math.max(room, root.scrollWidth)
  }
  if (room < DESIGNED && width < DESIGNED && squeezed(f.contentDocument)) width = DESIGNED
  if (width > room + 1) {
    f.style.width = width + 'px'
    width = Math.max(width, root.scrollWidth)
  } else width = room
  const scale = Math.max(SMALLEST, room / width)
  if (scale < 1) Object.assign(f.style, { width: room / scale + 'px', transform: `scale(${scale})` })
  return scale
}
function* texts(d) {
  const walk = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT)
  for (let n = walk.nextNode(), i = 0; n && i < 3000; n = walk.nextNode(), i++) if (n.data.trim()) yield n
}
// squeezed: a good part of the text stands in columns of a word or two.
function squeezed(d) {
  let all = 0
  let tight = 0
  for (const n of texts(d)) {
    const { width } = n.parentElement.getBoundingClientRect()
    const size = n.data.trim().length
    if (!width || n.parentElement.localName === 'style') continue
    all += size
    if (width < 100 && size * 6 > width * 2) tight += size
  }
  return tight > all * 0.3
}

// MessageBody writes the message into its frame before the first paint and
// sizes the frame to it then, so a conversation appears whole in one frame
// (a srcdoc frame loads a task later, blank and at a default height until
// then). The frame stays sandboxed: no scripts run in it, and the page's own
// Content-Security-Policy applies as it is parsed.
function MessageBody({ email, group, reader }) {
  const [remote, setRemote] = useState(false)
  const host = useRef()
  const { page, blocked } = useMemo(() => buildFrame(email, remote, group, reader), [email.id, !!email.bodyValues, remote, reader])
  useLayoutEffect(() => {
    const f = takeFrame(host.current, remote)
    const d = f.contentDocument
    d.open()
    d.write(page)
    d.close()
    let room = 0
    let scale = 1
    const fit = () => {
      const now = f.parentElement.clientWidth - 32 // .msg-body's padding
      if (now !== room) scale = fitFrame(f, (room = now))
      let height = Math.max(40, d.documentElement.scrollHeight)
      f.style.height = height + 'px'
      // scrollHeight is in whole pixels and may leave out the last fraction of
      // one. A frame that much too short scrolls by it, and on a phone takes
      // the whole flick while the page stands still.
      const w = f.contentWindow
      w.scrollTo({ top: 1, left: w.scrollX, behavior: 'instant' })
      if (w.scrollY > 0) f.style.height = ++height + 'px'
      f.style.marginBottom = scale < 1 ? height * (scale - 1) + 'px' : ''
    }
    fit()
    // Pictures arriving later make it taller; a turned phone, or a dragged
    // edge, another width.
    const ro = new ResizeObserver(fit)
    ro.observe(d.body)
    ro.observe(host.current)
    return () => {
      ro.disconnect()
      giveBack(f, remote)
    }
  }, [page])
  return (
    <>
      {blocked > 0 && !reader && (
        <div class="msg-note">
          <ImageIcon size={15} />
          <span class="grow">Remote images are hidden to protect your privacy.</span>
          <Button class="btn-ghost" onClick={() => setRemote(true)}>Show images</Button>
        </div>
      )}
      <div class="msg-body" ref={host} />
    </>
  )
}

// Message frames are used again rather than made for each message: a new
// frame is a new document and window, which was most of the time a
// conversation took to open once its body was written in the first frame.
// One that is done with waits off the page; moveBefore carries a frame from
// there into a message and back without reloading it. Where moveBefore is
// missing, each message makes its own frame.
//
// A frame keeps every Content-Security-Policy written into it (document.open
// does not clear them), so one that showed a message with remote pictures
// blocked is never used for one that shows them: spare frames are kept by
// policy. remote: the message's pictures from the web are shown.
const canMove = typeof Element !== 'undefined' && 'moveBefore' in Element.prototype
const spare = { true: [], false: [] }
let parking = null
function takeFrame(box, remote) {
  const f = spare[remote].pop()
  if (f) {
    box.moveBefore(f, null)
    return f
  }
  const made = document.createElement('iframe')
  made.title = 'Message'
  made.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox')
  box.append(made)
  return made
}
function giveBack(f, remote) {
  const kept = spare[remote]
  if (!canMove || !f.isConnected || kept.length >= 4) return f.remove()
  if (!parking) {
    parking = document.createElement('div')
    parking.setAttribute('aria-hidden', 'true')
    parking.style.cssText = 'position:fixed;left:-20000px;top:0;width:800px;height:0;overflow:hidden;visibility:hidden;contain:strict'
    document.body.append(parking)
  }
  parking.moveBefore(f, null)
  Object.assign(f.style, { width: '', height: '', transform: '', marginBottom: '' })
  kept.push(f)
  // A parked frame keeps nothing of the message it showed.
  idle(() => {
    if (!kept.includes(f)) return
    f.contentDocument.open()
    f.contentDocument.close()
  })
}

// --- delivery ----------------------------------------------------------------

const stateWords = { sending: 'Sending', delayed: 'Not delivered yet, retrying', delivered: 'Delivered', relayed: 'Handed on', failed: 'Not delivered' }
const stateIcon = { sending: Clock, delayed: Clock, delivered: CircleCheck, relayed: CircleCheck, failed: MailX }
const arrived = (r) => r.state === 'delivered' || r.state === 'relayed'

// Delivery says what happened to a message this mailbox sent: one quiet line
// when it arrived, each recipient with the reason when it did not. The
// receiving server's own words are one click away.
function Delivery({ email, delivery: d }) {
  const [raw, setRaw] = useState({})
  if (!d) {
    if (!email.keywords?.[undeliveredMark]) return null
    return <div class="dl dl-failed" role="status"><MailX size={15} /><span>Not delivered to everyone it was sent to.</span></div>
  }
  const all = d.recipients
  if (!all.length) return null
  if (all.every(arrived)) {
    return <div class="dl dl-ok" title={all.map((r) => r.email).join(', ')}><CircleCheck size={14} /><span>Delivered{all.length > 1 ? ` to all ${all.length} recipients` : ''}</span></div>
  }
  if (all.every((r) => r.state === 'sending')) return <div class="dl"><Clock size={14} /><span>Sending</span></div>
  if (all.every((r) => r.state === 'waiting')) return <div class="dl"><Clock size={14} /><span>Waiting for a connection. It will send by itself.</span></div>
  return (
    <div class={cx('dl', 'dl-list', 'dl-' + d.state)} role="status">
      {all.map((r) => {
        const Icon = stateIcon[r.state] || Clock
        const retry = r.state === 'delayed' && r.nextAttempt
        return (
          <div key={r.email} class={cx('dl-r', 'dl-' + r.state)}>
            <Icon size={15} />
            <div class="grow">
              <div><b>{r.email}</b> <span class="dl-state">{stateWords[r.state]}</span></div>
              {r.reason && <div class="dl-why">{r.reason}</div>}
              {retry && (
                <div class="dl-why">
                  Next try {when(Date.parse(r.nextAttempt))}{r.attempts ? ` (${r.attempts} ${r.attempts === 1 ? 'try' : 'tries'} so far)` : ''}
                  {r.givesUpAt && `. Gives up ${whenFull(Date.parse(r.givesUpAt))}.`}
                </div>
              )}
              {r.smtpReply && !arrived(r) && (
                <button class="dl-more" aria-expanded={!!raw[r.email]} onClick={() => setRaw({ ...raw, [r.email]: !raw[r.email] })}>{raw[r.email] ? 'Hide server reply' : 'Server reply'}</button>
              )}
              {raw[r.email] && <code class="dl-raw">{r.smtpReply}</code>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

// originalURL: a message exactly as the server holds it, every header and
// part, shown as text in a tab of its own (Show original); and the same as
// an .eml file to download.
const originalURL = (email, group, extra) => attachmentURL({ blobId: email.blobId, name: 'message.eml', type: 'message/rfc822' }, group, extra)

// Details lists everyone a message went to and when, in full.
function Details({ email }) {
  const rows = [['From', email.from], ['Reply to', email.replyTo], ['To', email.to], ['Cc', email.cc], ['Bcc', email.bcc]].filter(([, l]) => l?.length)
  return (
    <dl class="msg-details" onClick={(e) => e.stopPropagation()}>
      {rows.map(([k, l]) => <Fragment key={k}><dt>{k}</dt><dd>{l.map((a, i) => <div key={i}>{a.name ? <>{a.name} <span class="muted">&lt;{a.email}&gt;</span></> : a.email}</div>)}</dd></Fragment>)}
      <dt>Date</dt><dd>{whenFull(new Date(email.sentAt || email.receivedAt).getTime())}</dd>
      <dt>Subject</dt><dd>{email.subject || '(no subject)'}</dd>
    </dl>
  )
}

function Message({ email, open, onToggle, group, delivery, notRead, onRetry }) {
  const failed = delivery?.state === 'failed' || (!delivery && email.keywords?.[undeliveredMark])
  const from = email.from?.[0]
  const files = shownFiles(email)
  const [details, setDetails] = useState(false)
  const [reader, setReader] = useState(false)
  const recipients = [...(email.to || []), ...(email.cc || []), ...(email.bcc || [])]
  return (
    <article class="msg">
      <div class={cx('msg-head', 'fold')} onClick={onToggle}>
        <Avatar name={person(from)} email={from?.email} size={34} />
        <div class="meta">
          <div class="from ellipsis">{person(from)} {from?.name && <span class="muted" style={{ fontWeight: 400 }}>&lt;{from.email}&gt;</span>}</div>
          {open ? (
            <button type="button" class="to msg-to" aria-expanded={details} title={details ? 'Hide details' : 'Show all recipients and details'} onClick={(e) => { e.stopPropagation(); setDetails(!details) }}>
              <span class="ellipsis">{'to ' + (recipients.map(person).join(', ') || '(nobody)')}</span>
              <ChevronDown size={14} class={cx('msg-to-chev', details && 'on')} />
            </button>
          ) : <div class="to ellipsis">{email.preview}</div>}
        </div>
        {!open && failed && <span class="dl-badge"><MailX size={13} />Not delivered</span>}
        {!open && delivery?.state === 'delayed' && <span class="dl-badge dl-badge-wait"><Clock size={13} />Retrying</span>}
        <div class="date" title={whenFull(new Date(email.receivedAt).getTime())}>{when(new Date(email.receivedAt).getTime())}</div>
        {open && htmlOf(email) && <IconButton icon={BookOpen} label="Reader view" active={reader} class="msg-reader" onClick={(e) => { e.stopPropagation(); setReader(!reader) }} />}
      </div>
      {open && details && (
        <div class="msg-more">
          <Details email={email} />
          {email.blobId && (
            <div class="msg-original-links">
              <a class="dl-more" href={originalURL(email, group, '&original=1')} target="_blank" rel="noopener"><FileCode size={13} /> Show original</a>
              <a class="dl-more" href={originalURL(email, group, '&dl=1')}><Download size={13} /> Download .eml</a>
            </div>
          )}
        </div>
      )}
      {open && <Delivery email={email} delivery={delivery} />}
      {open && !group && <Invitation email={email} />}
      {open && (email.bodyValues ? <MessageBody email={email} group={group} reader={reader} /> : (
        <div class="msg-body muted">
          {email.preview}
          {notRead ? <Failed why={`The rest of this message couldn't be loaded. ${notRead.why}`} onRetry={onRetry} /> : <Loading name="message" />}
        </div>
      ))}
      {open && files.length > 0 && <Attachments list={files} email={email.id} group={group} from={person(from)} subject={email.subject} />}
    </article>
  )
}

// Activity says who in a group has read a conversation and who answered it,
// from the marks members leave on its messages.
function Activity({ thread }) {
  const me = user.value.id
  const ids = (prefix) => [...new Set(thread.flatMap((e) => Object.keys(e.keywords || {}).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))))]
  const names = (list) => list.map((id) => (id === me ? 'you' : peopleById.value[id]?.name)).filter(Boolean).join(', ')
  const read = names(ids(readMark('')))
  const answered = names(ids(replyMark('')))
  if (!read && !answered) return null
  return (
    <div class="gr-activity">
      {read && <span><Eye size={14} />Read by {read}</span>}
      {answered && <span><CornerUpLeft size={14} />Answered by {answered}</span>}
    </div>
  )
}

// --- composing -----------------------------------------------------------

// The window for writing (mail-compose.jsx) and a group's settings
// (groups.jsx) are no part of the first download. They are fetched once, as
// the mail screen first shows or at idle (prewarm); one opened before they
// are in shows the moment they are.
let Compose = null
let GroupSettings = null
const partsReady = signal(false)
let fetching = null
export const loadParts = () => (fetching ??= Promise.all([import('./mail-compose.jsx'), import('./groups.jsx')]).then(([c, g]) => {
  Compose = c.Compose
  GroupSettings = g.GroupSettings
  partsReady.value = true
}, () => (fetching = null)))

// A plain-text message lists its text part in htmlBody too (JMAP), so only
// a text/html part is read as HTML; read as HTML, plain text lost its lines.
// The quoted message is its text and structure only (mailHtml). Whatever a
// compose window is started with, a quote or a draft taken up again, Compose
// puts in its page through the same list (mailNodes), never as HTML.
function quote(email) {
  const part = email.htmlBody?.[0]
  const html = part?.type === 'text/html' && email.bodyValues?.[part.partId]?.value
  const tp = email.textBody?.[0]
  const text = tp && email.bodyValues?.[tp.partId]?.value
  const inner = html ? mailHtml(html) : escapeHtml(text || '').replace(/\n/g, '<br>')
  return `<br><br><div>On ${whenFull(new Date(email.receivedAt).getTime())}, ${escapeHtml(person(email.from?.[0]))} wrote:</div><blockquote>${inner}</blockquote>`
}

const blank = (from = '') => ({ from, to: '', cc: '', bcc: '', subject: '', html: '' })

// The attachments a message shows (and a forward carries).
const shownFiles = (email) => (email.attachments || []).filter((a) => !(a.cid && a.disposition === 'inline')).filter(notCalendar)

// draftFor starts a reply or a forward. A reply to a group's mail is sent as
// the group; a forward from a group someone only views goes from their own
// address. A reply to a message this mailbox sent goes to its recipients,
// and the person is never one of the people a reply goes to. A forward
// quotes the last message and carries the files of the whole conversation
// (thread), each once (the copy in Sent and the one received are one file):
// the last message is often a reply without them.
function draftFor(mode, email, box, thread = [email]) {
  const sendAsList = box.sendAs ? box.sendAs() : []
  const msgAddrs = [...(email.to || []), ...(email.cc || []), ...(email.from || [])].map((a) => a.email?.toLowerCase()).filter(Boolean)
  const matchedSendAs = sendAsList.find((sa) => msgAddrs.includes(sa.email.toLowerCase()))
  const from = box.maySend() ? (matchedSendAs ? `${box.group?.id || ''}|${matchedSendAs.email}` : box.group?.id || '') : ''
  const mine = (a) => [box.address(), own.address(), ...sendAsList.map((sa) => sa.email)].some((m) => m && a.email?.toLowerCase() === m.toLowerCase())
  const re = (p, s = '') => (new RegExp('^' + p + ':', 'i').test(s) ? s : `${p}: ${s}`)
  const refs = [...(email.references || []), ...(email.messageId || [])]
  if (mode === 'forward') {
    const files = [...new Map(thread.flatMap(shownFiles).map((a) => [a.name + '|' + a.size + '|' + a.type, a])).values()]
    // Like a reply it names the message it forwards, so it joins the
    // conversation (Inbox shows it there, not only Sent), as in Gmail.
    return { ...blank(from), subject: re('Fwd', email.subject), html: quote(email), attachments: files, box, inReplyTo: email.messageId, references: refs, threadId: email.threadId }
  }
  const sentByMe = (email.from || []).some(mine)
  const to = (sentByMe ? email.to || [] : email.replyTo?.length ? email.replyTo : email.from || []).filter((a) => !mine(a))
  const all = mode === 'all' ? [...(sentByMe ? [] : email.to || []), ...(email.cc || [])].filter((a) => !mine(a) && !to.find((r) => r.email === a.email)) : []
  return { ...blank(from), to: addrList(to), cc: addrList(all), subject: re('Re', email.subject), html: quote(email), inReplyTo: email.messageId, references: refs, answers: email.id, threadId: email.threadId }
}

// resumeOf turns a saved draft back into what Compose starts from.
function resumeOf(d, box, thread) {
  const part = d.htmlBody?.[0]
  const tp = d.textBody?.[0]
  const html = (part?.type === 'text/html' && d.bodyValues?.[part.partId]?.value) || escapeHtml((tp && d.bodyValues?.[tp.partId]?.value) || '').replace(/\n/g, '<br>')
  const answered = d.inReplyTo?.length && thread.find((e) => e.id !== d.id && e.messageId?.[0] === d.inReplyTo[0])
  return {
    ...blank(box.group?.id || ''),
    to: addrList(d.to), cc: addrList(d.cc), bcc: addrList(d.bcc), subject: d.subject || '',
    html,
    inReplyTo: d.inReplyTo, references: d.references, answers: answered?.id,
    attachments: d.attachments || [], box,
    draftId: d.id, email: d, again: (newer) => resumeOf(newer, box, thread),
    threadId: isLocal(d.threadId) ? undefined : d.threadId,
  }
}

// --- the mail screen -----------------------------------------------------

// The mailbox and folder on screen outlive a reload of the tab.
const PLACE = 'os:mail-place'
const placeSaved = () => {
  try {
    return JSON.parse(sessionStorage.getItem(PLACE)) || {}
  } catch {
    return {}
  }
}

// How the mail screen is laid out on this device: where the conversation
// shows (beside the list, below it, or in its place), the size of the list
// (dragged), and how much room each row takes.
const mailView = stored('os:mail-view')
const viewOf = () => ({ pane: 'right', density: 'spacious', swipeRight: 'archive', swipeLeft: 'delete', ...mailView.value })
const setView = (patch) => (mailView.value = { ...viewOf(), ...patch })
const narrowScreen = () => matchMedia('(max-width: 760px)').matches

const SWIPE_ACTIONS = [
  ['archive', 'Archive', Archive],
  ['delete', 'Delete', Trash2],
  ['read', 'Mark read / unread', MailOpen],
  ['star', 'Star / unstar', Star],
  ['none', 'Off', X],
]

// MailRow renders one conversation row with desktop checkbox selection, mobile
// long-press to enter selection mode, and configurable left/right touch swipe.
function MailRow({ r, idx, who, count, sentView, isSelected, selecting, isActive, showBox, swipeRight, swipeLeft, onOpen, onToggleSelect, onLongPress, onSwipeAction }) {
  const { e, b } = r
  const fgRef = useRef()
  const bgRef = useRef()
  const gRef = useRef(null)
  const longFired = useRef(false)

  const clearTimer = () => {
    if (gRef.current?.timer) {
      clearTimeout(gRef.current.timer)
      gRef.current.timer = null
    }
  }

  const onTouchStart = (ev) => {
    if (ev.touches.length !== 1) return
    const t = ev.touches[0]
    longFired.current = false
    const g = { x: t.clientX, y: t.clientY, dx: 0, swiping: false, timer: null }
    g.timer = setTimeout(() => {
      g.timer = null
      if (!g.swiping) {
        longFired.current = true
        try { navigator.vibrate?.(15) } catch {}
        onLongPress(r, idx)
      }
    }, 450)
    gRef.current = g
  }

  const onTouchMove = (ev) => {
    const g = gRef.current
    if (!g || ev.touches.length !== 1) return
    const t = ev.touches[0]
    const dx = t.clientX - g.x
    const dy = t.clientY - g.y
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) clearTimer()
    if (selecting || !b.maySend()) return
    if (!g.swiping) {
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        const act = dx > 0 ? swipeRight : swipeLeft
        if (!act || act === 'none') return
        g.swiping = true
      } else {
        return
      }
    }
    const act = dx > 0 ? swipeRight : swipeLeft
    if (!act || act === 'none') {
      g.dx = 0
      if (fgRef.current) fgRef.current.style.transform = ''
      return
    }
    ev.preventDefault()
    const max = 140
    g.dx = Math.max(-max, Math.min(max, dx))
    if (fgRef.current) {
      fgRef.current.style.transition = 'none'
      fgRef.current.style.transform = `translate3d(${g.dx}px, 0, 0)`
    }
    if (bgRef.current) {
      bgRef.current.dataset.side = g.dx > 0 ? 'right' : 'left'
      bgRef.current.dataset.action = act
      bgRef.current.style.opacity = String(Math.min(1, Math.abs(g.dx) / 72))
    }
  }

  const finishTouch = () => {
    const g = gRef.current
    clearTimer()
    gRef.current = null
    if (!g?.swiping) return
    const width = fgRef.current?.offsetWidth || 320
    const threshold = Math.min(96, width * 0.28)
    const act = g.dx > 0 ? swipeRight : swipeLeft
    if (fgRef.current) {
      fgRef.current.style.transition = 'transform .18s ease-out'
      fgRef.current.style.transform = ''
    }
    if (bgRef.current) {
      bgRef.current.style.opacity = '0'
      delete bgRef.current.dataset.action
    }
    if (Math.abs(g.dx) >= threshold && act && act !== 'none') {
      onSwipeAction(r, act)
    }
  }

  const handleClick = (ev) => {
    if (longFired.current) {
      longFired.current = false
      ev.preventDefault()
      return
    }
    if (selecting || ev.shiftKey) {
      ev.preventDefault()
      onToggleSelect(r, idx, ev.shiftKey)
      return
    }
    onOpen(r)
  }

  const rightMeta = SWIPE_ACTIONS.find(([k]) => k === swipeRight)
  const leftMeta = SWIPE_ACTIONS.find(([k]) => k === swipeLeft)
  const RIcon = rightMeta?.[2]
  const LIcon = leftMeta?.[2]

  return (
    <div class={cx('mrow-wrap', isSelected && 'selected', selecting && 'selecting')}>
      <div class="mrow-swipe-bg" ref={bgRef} aria-hidden="true">
        <span class="mrow-swipe-r">{RIcon && <RIcon size={18} />}<span>{rightMeta?.[1]}</span></span>
        <span class="mrow-swipe-l"><span>{leftMeta?.[1]}</span>{LIcon && <LIcon size={18} />}</span>
      </div>
      <div
        ref={fgRef}
        role="button"
        tabIndex={0}
        class={cx('mrow', !e.keywords?.$seen && 'unread', isActive && 'on', isSelected && 'selected')}
        onClick={handleClick}
        onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); handleClick(ev) } }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={finishTouch}
        onTouchCancel={finishTouch}
      >
        <button
          type="button"
          class={cx('mrow-check', isSelected && 'on')}
          aria-label={isSelected ? 'Deselect conversation' : 'Select conversation'}
          aria-pressed={isSelected}
          onClick={(ev) => { ev.stopPropagation(); onToggleSelect(r, idx, ev.shiftKey) }}
        >
          {isSelected && <Check size={12} strokeWidth={3} />}
        </button>
        <div class="top">
          <span class="who ellipsis">{who}{count > 1 && <span class="muted" style={{ fontWeight: 400 }}> {count}</span>}</span>
          <span class="marks">
            {showBox && b.group && <span class="mrow-in ellipsis">{shortName(b.group)}</span>}
            {e.keywords?.[undeliveredMark] && <span class="dl-mark" title="Not delivered" aria-label="Not delivered"><MailX size={13} /></span>}
            {e.keywords?.$answered && b.group && <CornerUpLeft size={13} />}
            {e.keywords?.$flagged && <Star size={13} class="star" fill="currentColor" aria-label="Starred" />}
            {e.hasAttachment && <Paperclip size={13} />}
          </span>
          <span class="date">{when(new Date(e.receivedAt).getTime())}</span>
        </div>
        <div class="subj ellipsis">{topic(e.subject)}</div>
        <div class="prev ellipsis">{e.preview}</div>
        <Wait k={draftKey(e.id)} />
      </div>
    </div>
  )
}

// The wait for a draft whose text is not on the device, shown in its row.
const draftKey = (id) => 'draft:' + id

// Splitter is the edge between the list and the conversation. Dragging it
// moves the edge with the pointer (a style change, no redraw) and keeps the
// size when let go; the arrow keys move it too, and a double click puts it
// back.
function Splitter({ mail, below }) {
  const prop = below ? '--list-h' : '--list-w'
  const key = below ? 'listH' : 'listW'
  const limits = () => {
    const m = mail.current.getBoundingClientRect()
    const r = mail.current.querySelector('.mail-list').getBoundingClientRect()
    return below ? { at: r.height, min: 120, max: m.height - 160 } : { at: r.width, min: 260, max: m.right - r.left - 360 }
  }
  const fit = (v, l) => Math.round(Math.max(l.min, Math.min(l.max, v)))
  const down = (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const l = limits()
    const start = below ? e.clientY : e.clientX
    let size = null
    const move = (ev) => {
      size = fit(l.at + (below ? ev.clientY : ev.clientX) - start, l)
      mail.current.style.setProperty(prop, size + 'px')
    }
    // A press that did not move (one half of a double click) keeps no size.
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      mail.current.classList.remove('resizing')
      if (size != null) setView({ [key]: size })
    }
    mail.current.classList.add('resizing')
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  const keys = (e) => {
    const by = (below ? { ArrowUp: -20, ArrowDown: 20 } : { ArrowLeft: -20, ArrowRight: 20 })[e.key]
    if (!by) return
    e.preventDefault()
    const l = limits()
    setView({ [key]: fit(l.at + by, l) })
  }
  return <div class="mail-split" role="separator" tabIndex={0} aria-orientation={below ? 'horizontal' : 'vertical'} aria-label="Resize the message list" onPointerDown={down} onKeyDown={keys} onDblClick={() => setView({ [key]: undefined })} />
}

// MobileFolderSheet is a two-step themed picker for phones: pick a mailbox at
// the top (when the person belongs to groups or shared mailboxes), then pick
// one of its folders below — keeping the list short even with many groups.
function MobileFolderSheet({ groupId, current, words, onPick, onSettings, onClose }) {
  useBack(true, onClose)
  const [picked, setPicked] = useState(groupId || '')
  const all = [null, ...myGroups.value]
  const g = myGroups.value.find((x) => x.id === picked) || null
  const gb = boxFor(g)
  const list = gb.mailboxes.value
  return (
    <div class="mail-sheet-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="mail-sheet" role="dialog" aria-modal="true" aria-label="Choose mailbox and folder">
        <header class="mail-sheet-head">
          <h2>Mailboxes</h2>
          <IconButton icon={X} label="Close" onClick={onClose} />
        </header>
        {all.length > 1 && (
          <div class="mail-sheet-boxes" role="tablist" aria-label="Mailbox">
            {all.map((mb) => {
              const id = mb?.id || ''
              const b = boxFor(mb)
              const n = b.byRole('inbox')?.unreadEmails || 0
              const Icon = !mb ? MailIcon : mb.person ? UserRound : Users
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={picked === id}
                  class={cx('mail-sheet-box', picked === id && 'on')}
                  onClick={() => setPicked(id)}
                >
                  <Icon size={15} />
                  <span class="ellipsis">{mb ? shortName(mb) : 'My mail'}</span>
                  {n > 0 && <span class="n">{n}</span>}
                </button>
              )
            })}
          </div>
        )}
        <div class="mail-sheet-folders">
          {list.flatMap((m) => {
            const Icon = folderIcon[m.role] || Folder
            const n = m.role === 'drafts' ? m.totalEmails : m.unreadEmails
            const active = (groupId || '') === picked && current === m.id && !words
            const row = (
              <button key={m.id} type="button" class={cx('folder', active && 'on')} onClick={() => { onPick(g, m.id); onClose() }}>
                <Icon size={17} /><span class="label">{label(m)}</span>{n > 0 && <span class="n">{n}</span>}
              </button>
            )
            if (!g && m.role === 'inbox') {
              return [
                row,
                <button key={STARRED} type="button" class={cx('folder', !groupId && current === STARRED && !words && 'on')} onClick={() => { onPick(null, STARRED); onClose() }}>
                  <Star size={17} /><span class="label">Starred</span>
                </button>,
                <button key={UNREAD} type="button" class={cx('folder', !groupId && current === UNREAD && !words && 'on')} onClick={() => { onPick(null, UNREAD); onClose() }}>
                  <MailIcon size={17} /><span class="label">Unread</span>
                </button>,
              ]
            }
            return [row]
          })}
          {g && !g.person && mayManage(g) && (
            <button type="button" class="folder" onClick={() => { onClose(); onSettings(g.id) }}>
              <Settings2 size={17} /><span class="label">Group settings</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// The keys are Gmail's, so people coming from it need learn nothing.
const shortcuts = [
  ['c', 'Write a message'], ['j / k', 'Next / previous conversation'], ['o', 'Open the first conversation'], ['u or Esc', 'Back to the list'],
  ['r / a', 'Reply all'], ['f', 'Forward'], ['e', 'Archive'], ['#', 'Delete'], ['!', 'Move to Spam'], ['s', 'Star or unstar'],
  ['Shift + I', 'Mark read'], ['Shift + U', 'Mark unread'], ['/', 'Search everything'],
  ['g then i', 'Go to Inbox'], ['g then s', 'Go to Starred'], ['g then u', 'Go to Unread'], ['g then t', 'Go to Sent'], ['g then d', 'Go to Drafts'], ['g then a', 'Go to Archive'],
  ['Ctrl/⌘ + Enter', 'Send (while writing)'], ['Ctrl/⌘ + Shift + C', 'Add Cc (while writing)'], ['Ctrl/⌘ + Shift + B', 'Add Bcc (while writing)'],
  ['Ctrl/⌘ + Shift + F', 'Change From (while writing)'], ['Ctrl/⌘ + Shift + 7 / 8', 'Numbered / bulleted list (while writing)'],
  ['?', 'These shortcuts'],
]
let composeSeq = 0
let goAt = 0 // when g was pressed, for "g then a letter"
const READING = 'mail-read' // the history layer of an open conversation
// shownAs keeps how each recent conversation was shown (messages expanded,
// and those unread when it was opened, which stay expanded), in memory.
const shownMap = new Map()
// thread: a mailbox and a conversation in it (threadKey).
const threadKey = (group, thread) => (group?.id || '') + ':' + thread
function shownAs(thread) {
  let s = shownMap.get(thread)
  if (!s) {
    s = { expanded: {}, unread: new Set() }
    shownMap.set(thread, s)
    if (shownMap.size > 30) shownMap.delete(shownMap.keys().next().value)
  }
  return s
}

export function Mail() {
  const params = new URLSearchParams(query.value)
  // The mailbox whose folder is listed (home), and the one the open
  // conversation is in (box): they differ when a search across mailboxes
  // opened it.
  const [groupId, setGroupId] = useState(() => (params.get('open') ? params.get('group') || '' : placeSaved().group || ''))
  // The one group or shared mailbox in the side menu whose folders show, or
  // none (''). Going to another mailbox shows that one's; its arrow, or its
  // name when its inbox is already listed, folds and unfolds it in place.
  const [unfolded, setUnfolded] = useState(() => (params.get('open') ? groupId : placeSaved().unfolded ?? groupId))
  const fold = (id) => setUnfolded(unfolded === id ? '' : id)
  const groupOf = (id) => myGroups.value.find((g) => g.id === id) || null
  const home = boxFor(groupOf(groupId))
  // The open conversation is a history step (a layer, lib/router.js): Back
  // and Escape close it, and coming back to Mail from another screen (Back
  // from an attachment opened in Docs) reopens it where it was scrolled to.
  const reading = layer(READING)
  const openId = params.get('open') || reading?.thread || null
  const group = groupOf(params.get('open') ? params.get('group') || '' : openId ? reading.group ?? groupId : groupId)
  const box = boxFor(group)
  const read = (id, g) => (id ? openLayer(READING, { thread: id, group: g?.id || '' }) : closeLayer(READING))
  const inbox = home.byRole('inbox')
  const [boxId, setBoxId] = useState(() => (params.get('open') ? null : placeSaved().folder || null))
  const [help, setHelp] = useState(false)
  useEffect(() => idle(loadParts), [])
  const [forever, setForever] = useState(null) // the messages "Delete for ever" asks about
  const [scope, setScope] = useState(null) // the one mailbox a search shows (a group's id, '' for the person's own); null: all
  // A search shows what matches on the device as it is typed; the server is
  // asked once typing pauses, and its answer replaces that. An emptied box
  // goes straight back to the folder.
  const [search, setSearch] = useState('') // what the server was last asked for
  const [answered, setAnswered] = useState('') // the search every mailbox has answered, or failed to
  const [missed, setMissed] = useState('') // the list (listKey) that could not be asked for
  const [unread, setUnread] = useState(null) // { thread, why }: the conversation that could not be
  const [tries, setTries] = useState(0) // Retry was pressed
  const retry = () => setTries((n) => n + 1)
  const [typed, setTyped] = useState('')
  const words = typed.trim()
  useEffect(() => {
    if (!words) {
      setScope(null)
      return setSearch('')
    }
    const t = setTimeout(() => setSearch(words), 250)
    return () => clearTimeout(t)
  }, [words])
  const readEl = useRef()
  const rowsEl = useRef()
  const mailEl = useRef()
  const view = viewOf()
  const [, redraw] = useState(0)
  const [compose, setCompose] = useState(null)
  const [settings, setSettings] = useState(null) // the group whose settings are open
  const [pickerOpen, setPickerOpen] = useState(false)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [selected, setSelected] = useState(() => new Set())
  const lastSelIdx = useRef(-1)
  const clearSelected = () => { setSelected(new Set()); lastSelIdx.current = -1 }
  useBack(selected.size > 0, clearSelected)
  // A folder that is gone (or a group's, kept from before) gives the inbox.
  const current = (boxId && (boxId === STARRED || boxId === UNREAD || home.mailboxes.value.some((m) => m.id === boxId)) ? boxId : null) || inbox?.id
  // The rows are { e, b }: a conversation's message and its mailbox. A search
  // goes through every mailbox the person can open, or the one picked above
  // the results, newest first; each shows what is on the device until its
  // server has answered.
  const boxes = words ? allBoxes() : [home]
  const inScope = words && scope !== null ? boxes.filter((b) => (b.group?.id || '') === scope) : boxes
  const key = listKey(current, words)
  const lists = inScope.map((b) => b.lists.value[key])
  const listed = lists.every(Boolean) || (!!words && answered === words)
  const more = lists.some((l) => l && l.ids.length < l.total)
  const rawRows = useMemo(() => {
    const parts = inScope.map((b, i) => (lists[i] ? lists[i].ids.map((id) => b.emails.value[id]).filter(Boolean) : words ? b.localSearch(words) : []).map((e) => ({ e, b })))
    if (parts.length === 1) return parts[0]
    // Where a mailbox has more than the pages fetched, nothing older than
    // its last row is shown yet: its own older ones belong in between.
    const from = parts.reduce((at, p, i) => (lists[i] && lists[i].ids.length < lists[i].total && p.length && p[p.length - 1].e.receivedAt > at ? p[p.length - 1].e.receivedAt : at), '')
    return parts.flat().filter((r) => r.e.receivedAt >= from).sort((a, b) => (a.e.receivedAt < b.e.receivedAt ? 1 : a.e.receivedAt > b.e.receivedAt ? -1 : 0))
  }, [key, scope, ...inScope.flatMap((b, i) => [b, lists[i], b.emails.value])])
  const loadMore = () => during('more:' + key, { doing: 'Loading more' }, () =>
    Promise.all(inScope.map((b, i) => lists[i] && lists[i].ids.length < lists[i].total && b.loadList(current, { search: words, more: true, warm: !words }))))
  const rows = useMemo(() => (unreadOnly && current !== UNREAD ? rawRows.filter((r) => !r.e.keywords?.$seen) : rawRows), [rawRows, unreadOnly, current])
  const rowKey = (r) => (r.b.group?.id || '') + ':' + r.e.id
  useEffect(() => { clearSelected() }, [groupId, current, words, scope])
  const total = (b) => b.lists.value[key]?.total || 0
  const folder = words ? null : home.mailboxes.value.find((m) => m.id === current)
  const writer = box.maySend()
  useEffect(() => {
    sessionStorage.setItem(PLACE, JSON.stringify({ group: groupId, folder: boxId, unfolded }))
  }, [groupId, boxId, unfolded])

  useEffect(() => {
    if (params.get('compose')) {
      // A link may name the recipient (from search or Contacts).
      // or carry what another app shared (apps/share.jsx).
      const s = params.get('compose') === 'shared' && takeMailShared()
      startCompose({ ...blank(), to: params.get('to') || '', ...(s && { subject: s.subject, files: s.files, html: s.text ? '<div>' + escapeHtml(s.text).replace(/\n/g, '<br>') + '</div>' : '' }) })
      navigate('/mail', { replace: true })
    } else if (params.get('open')) {
      // A link to a conversation (a search result, a toast): it opens in
      // this step, so Back returns to where the link was.
      setGroupId(params.get('group') || '')
      setUnfolded(params.get('group') || '')
      openLayer(READING, { thread: params.get('open'), group: params.get('group') || '' }, { push: false })
      navigate('/mail', { replace: true })
    }
  }, [query.value])

  useEffect(() => {
    setMissed('')
    if (!current || search) return
    let live = true
    home.loadList(current).catch(() => live && setMissed(listKey(current, '')))
    return () => { live = false }
  }, [home, current, search, tries])
  // Every mailbox is asked, also with one picked, so each says what it has;
  // then the conversations at the top of the results are fetched whole.
  const top = useRef()
  top.current = rows
  useEffect(() => {
    if (!search) return
    let live = true
    Promise.allSettled(allBoxes().map((b) => b.loadList(null, { search, warm: false }))).then((asked) => {
      if (!live) return
      setAnswered(search)
      if (asked.some((a) => a.status === 'rejected')) setMissed(listKey(null, search))
      const first = top.current.slice(0, 8)
      for (const b of new Set(first.map((r) => r.b))) b.warm(first.filter((r) => r.b === b).map((r) => r.e.id))
    })
    return () => { live = false }
  }, [search, myGroups.value.length, tries])

  const threadIds = openId ? box.threads.value[openId] || [] : []
  const thread = threadIds.map((id) => box.emails.value[id]).filter(Boolean)
  // Drafts written in a conversation show in it but are not what a reply or
  // a star is about.
  const said = thread.filter((e) => !e.keywords?.$draft)
  const last = said[said.length - 1]
  useKeepScroll(readEl, 'read:' + threadKey(group, openId), { deps: [openId, !!last] })
  useKeepScroll(rowsEl, 'rows:' + groupId + current + words + (scope ?? ' all'), { page: true, deps: [groupId, current, words, scope, listed] })
  const starred = said.some((e) => e.keywords?.$flagged)
  // across: the conversation was not opened from one folder (a search, also
  // one emptied since, or Starred/Unread).
  const across = !!words || current === STARRED || current === UNREAD || box !== home
  const inTrash = !across && folder?.role === 'trash'
  // here: the messages of the open conversation that Archive, Delete and
  // Move act on. In a folder, those in it, so a reply in Sent stays there;
  // across folders, all but the ones in Sent and Drafts, unless that is all.
  const here = () => {
    const role = (e, r) => e.mailboxIds?.[box.byRole(r)?.id]
    const away = said.filter((e) => !role(e, 'sent') && !role(e, 'drafts'))
    return (across ? (away.length ? away : said) : said.filter((e) => e.mailboxIds?.[current])).map((e) => e.id)
  }

  // Also when a message joins the open conversation (a push), for its body.
  const readThread = () => {
    setUnread(null)
    box.loadThread(openId).then(() => box.freshDeliveries(openId).catch(() => {}), (e) => setUnread({ thread: openId, why: e.message }))
  }
  useEffect(() => { if (openId) readThread() }, [box, openId, threadIds.length])
  const notRead = unread?.thread === openId ? unread : null

  // A sent message still on its way is looked at again while it is on
  // screen; the engine pushes nothing when a delivery attempt ends. A failure
  // marked by the server (a push) is read at once.
  const deliveries = box.deliveries.value
  const waiting = thread.some((e) => deliveries[e.id] && !settled(deliveries[e.id]))
  const marked = thread.filter((e) => e.keywords?.[undeliveredMark] && deliveries[e.id]?.state !== 'failed').length
  useEffect(() => {
    if (!openId || !waiting) return
    const t = setInterval(() => box.loadDeliveries(openId).catch(() => {}), 10000)
    return () => clearInterval(t)
  }, [box, openId, waiting])
  useEffect(() => {
    if (openId && marked) box.freshDeliveries(openId).catch(() => {})
  }, [box, openId, marked])

  // What was unread when the conversation was opened stays expanded once
  // opening it has marked it read.
  // Which messages are expanded outlives the screen, so Back from an
  // attachment opened in Docs shows the conversation as it was.
  const shown = useMemo(() => shownAs(threadKey(group, openId)), [box, openId])
  const unreadAtOpen = shown.unread
  for (const e of thread) if (!e.keywords?.$seen) unreadAtOpen.add(e.id)

  // Opening a conversation marks it read (in a group, as read by me) before
  // the first paint, so "Read by you" is there from the start. So does
  // clicking it again once someone has marked it unread.
  const markSeen = () => {
    const mark = readMark(user.value.id)
    const unseen = said.filter((e) => !e.keywords?.$seen || (group && !group.person && !e.keywords?.[mark])).map((e) => e.id)
    if (unseen.length) box.markRead(unseen).catch(() => {})
  }
  useLayoutEffect(markSeen, [box, openId, thread.length])

  const choose = (g, folderId = null) => {
    if ((g?.id || '') !== groupId) setUnfolded(g?.id || '')
    setGroupId(g?.id || '')
    setBoxId(folderId)
    setUnreadOnly(false)
    setTyped('')
    setSearch('')
    setScope(null)
    clearSelected()
    read(null)
  }

  // Thread message IDs for a list row (used by bulk actions and mobile swipes).
  const rowMsgIds = (r) => {
    const ids = r.b.threads.value[r.e.threadId] || [r.e.id]
    const msgs = ids.map((id) => r.b.emails.value[id]).filter((m) => m && !m.keywords?.$draft)
    if (!msgs.length) return [r.e.id]
    const isAcross = !!words || current === STARRED || current === UNREAD || r.b !== home
    const role = (m, rl) => m.mailboxIds?.[r.b.byRole(rl)?.id]
    const away = msgs.filter((m) => !role(m, 'sent') && !role(m, 'drafts'))
    return (isAcross ? (away.length ? away : msgs) : msgs.filter((m) => m.mailboxIds?.[current])).map((m) => m.id)
  }

  const toggleSelect = (r, idx, shift = false) => {
    const next = new Set(selected)
    if (shift && lastSelIdx.current >= 0) {
      const [lo, hi] = idx > lastSelIdx.current ? [lastSelIdx.current, idx] : [idx, lastSelIdx.current]
      for (let i = lo; i <= hi; i++) if (rows[i]) next.add(rowKey(rows[i]))
    } else {
      const k = rowKey(r)
      if (next.has(k)) next.delete(k)
      else next.add(k)
    }
    lastSelIdx.current = idx
    setSelected(next)
  }

  const selectedRows = useMemo(() => (selected.size ? rows.filter((r) => selected.has(rowKey(r))) : []), [rows, selected])

  // Run an action ('archive' | 'delete' | 'read' | 'unread' | 'star' | 'unstar') on one or many rows.
  const actOnRows = (targets, action) => {
    const writable = targets.filter((r) => r.b.maySend())
    if (!writable.length) return
    const byBox = new Map()
    for (const r of writable) {
      if (!byBox.has(r.b)) byBox.set(r.b, [])
      byBox.get(r.b).push(...rowMsgIds(r))
    }
    const undos = []
    for (const [b, rawIds] of byBox) {
      const ids = [...new Set(rawIds)]
      if (!ids.length) continue
      if (action === 'archive' || action === 'delete') {
        const destRole = action === 'delete' ? 'trash' : 'archive'
        const destName = action === 'delete' ? 'Trash' : 'Archive'
        const dest = b.byRole(destRole)?.id || b.ensureMailbox(destRole, destName)
        const { done, undo } = b.moveTo(ids, dest)
        done.catch((e) => toast(e.message, 'error'))
        undos.push(undo)
      } else if (action === 'read') {
        b.markRead(ids).catch((e) => toast(e.message, 'error'))
      } else if (action === 'unread') {
        b.markUnread(ids).catch((e) => toast(e.message, 'error'))
      } else if (action === 'star' || action === 'unstar') {
        b.setKeyword(ids, '$flagged', action === 'star').catch((e) => toast(e.message, 'error'))
      }
    }
    if (targets.some(isOpen) && (action === 'archive' || action === 'delete' || action === 'unread')) read(null)
    if (selected.size) clearSelected()
    const n = writable.length
    if (action === 'archive') toast(n === 1 ? 'Archived.' : `Archived ${n} conversations.`, 'info', { label: 'Undo', run: () => undos.forEach((u) => u().catch(() => {})) })
    else if (action === 'delete') toast(n === 1 ? 'Moved to Trash.' : `Moved ${n} conversations to Trash.`, 'info', { label: 'Undo', run: () => undos.forEach((u) => u().catch(() => {})) })
    else if (action === 'read') toast(n === 1 ? 'Marked read.' : `Marked ${n} read.`)
    else if (action === 'unread') toast(n === 1 ? 'Marked unread.' : `Marked ${n} unread.`)
    else if (action === 'star') toast(n === 1 ? 'Starred.' : `Starred ${n} conversations.`)
    else if (action === 'unstar') toast(n === 1 ? 'Removed star.' : `Unstarred ${n} conversations.`)
  }

  const swipeRow = (r, act) => {
    if (act === 'read') actOnRows([r], r.e.keywords?.$seen ? 'unread' : 'read')
    else if (act === 'star') actOnRows([r], r.e.keywords?.$flagged ? 'unstar' : 'star')
    else actOnRows([r], act)
  }
  // resume opens a saved draft for writing, at once when its body is on the
  // device (the top of Drafts is fetched ahead).
  const resume = async (e, b = box) => {
    // One this device is still saving goes on from what it has.
    const mine = b.drafts.find(e.id)
    if (mine?.m) return startCompose({ draft: mine, box: b })
    const write = () => {
      const d = b.emails.value[e.id]
      if (!d?.bodyValues) return false
      startCompose(resumeOf(d, b, (b.threads.value[e.threadId] || []).map((id) => b.emails.value[id]).filter(Boolean)))
      return true
    }
    if (write()) return
    await during(draftKey(e.id), { doing: 'Opening' }, async () => {
      await b.loadThread(e.threadId).catch((err) => {
        throw err.status === 0 ? new Error("This draft was written on another device and isn't on this one yet. It opens once you're back online.") : err
      })
      if (!write()) throw new Error('This draft is no longer here. It may have been sent or discarded.')
    })
  }
  const isOpen = (r) => r.e.threadId === openId && r.b === box
  const open = (r) => {
    const { e, b } = r
    if (folder?.role === 'drafts') return resume(e, b)
    if (isOpen(r)) {
      // Clicked again: anything that did not load is asked for again.
      readThread()
      return markSeen()
    }
    shownMap.delete(threadKey(b.group, e.threadId)) // opened afresh from the list
    read(e.threadId, b.group)
  }
  // step moves through the list and stops at its ends.
  const step = (d) => {
    const next = rows[rows.findIndex(isOpen) + d]
    if (next) open(next)
  }
  // Once a conversation leaves the list, the next one opens (the one before
  // at the end of the list).
  const onward = () => {
    const i = rows.findIndex(isOpen)
    const next = rows[i + 1] || rows[i - 1]
    if (next) open(next)
    else read(null)
  }
  const moveHere = (dest, words) => {
    const ids = here()
    if (!ids.length) return
    onward()
    const { done, undo } = box.moveTo(ids, dest)
    done.catch((e) => toast(e.message, 'error'))
    toast(words, 'info', { label: 'Undo', run: () => undo().catch((e) => toast(e.message, 'error')) })
  }
  const fileAway = (role, name) => moveHere(box.byRole(role)?.id || box.ensureMailbox(role, name), { trash: 'Moved to Trash.', junk: 'Moved to Spam.' }[role] || 'Archived.')
  const remove = () => {
    if (!inTrash) return fileAway('trash', 'Trash')
    const ids = here()
    if (ids.length) setForever(ids)
  }
  const destroy = () => {
    const ids = forever
    setForever(null)
    onward()
    box.destroy(ids).then(() => toast('Deleted for ever.'), (e) => toast(e.message, 'error'))
  }
  // A new message is from the person's own address, whichever mailbox is on
  // screen; only a reply to a group's mail goes from the group (draftFor).
  const startCompose = (init) => setCompose({ ...(init || blank()), n: ++composeSeq })
  // answer starts a reply or forward from the conversation as it is in the
  // store once complete, not as the screen last drew it: a copy drawn from
  // the list has no headers, and without messageId the answer would not name
  // what it answers, so it would start a conversation of its own.
  const answer = async (mode) => {
    const tid = openId
    await box.loadThread(tid).catch(() => {})
    const now = (box.threads.value[tid] || []).map((id) => box.emails.value[id]).filter((e) => e && !e.keywords?.$draft)
    const end = now[now.length - 1] || last
    startCompose(draftFor(mode, end, box, mode === 'forward' ? (now.length ? now : said) : [end]))
  }

  const onKeyRef = useRef(null)
  onKeyRef.current = (e) => {
    // defaultPrevented: the key was another's, as the viewer's Escape that
    // closed it a moment ago (and left pdfOpen empty). Escape itself is
    // lib/router.js's: it closes the conversation like Back.
    if (e.defaultPrevented || pdfOpen.value || help || forever || e.target.closest('input,textarea,select,[contenteditable],.modal') || e.metaKey || e.ctrlKey || e.altKey) return
    // g, then a letter: go to a folder (as in Gmail).
    if (Date.now() - goAt < 1500) {
      goAt = 0
      const to = { i: 'inbox', t: 'sent', d: 'drafts', a: 'archive' }[e.key]
      if (e.key === 's') return choose(null, STARRED)
      if (e.key === 'u') return choose(null, UNREAD)
      if (to && home.byRole(to)) return choose(home.group, home.byRole(to).id)
    }
    const reply = (mode) => { e.preventDefault(); answer(mode) }
    if (e.key === 'g') goAt = Date.now()
    else if (e.key === 'c') { e.preventDefault(); startCompose() }
    else if (e.key === '?') setHelp(true)
    else if (e.key === 'j') openId ? step(1) : rows[0] && open(rows[0])
    else if (e.key === 'k') openId && step(-1)
    else if (e.key === 'o') !openId && rows[0] && open(rows[0])
    else if (e.key === 'u') openId && read(null)
    else if (!last) return
    else if (e.key === 'f') reply('forward')
    else if (!writer) return
    else if (e.key === 'r' || e.key === 'a') reply('all')
    else if (e.key === 'e') fileAway('archive', 'Archive')
    else if (e.key === '#') remove()
    else if (e.key === '!') fileAway('junk', 'Spam')
    else if (e.key === 's') box.setKeyword(said.map((x) => x.id), '$flagged', !starred)
    else if (e.key === 'I') box.markRead(said.map((x) => x.id)).catch(() => {})
    else if (e.key === 'U') { box.markUnread(said.map((x) => x.id)); read(null) }
  }
  useEffect(() => {
    const onKey = (e) => onKeyRef.current?.(e)
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  if (!boot.value?.mail?.ready && !mailReady.value) {
    return <div class="page"><Empty icon={MailIcon} title="Your mailbox is being prepared" text="This takes a few seconds the first time. It will appear here on its own." /></div>
  }

  const folders = (b, list, sub) => list.map((m) => {
    const Icon = folderIcon[m.role] || Folder
    const n = m.role === 'drafts' ? m.totalEmails : m.unreadEmails
    return (
      <button key={m.id} class={cx('folder', sub && 'gr-sub', b === home && current === m.id && !words && 'on')} onClick={() => choose(b.group, m.id)} title={label(m)}>
        <Icon size={sub ? 15 : 17} /><span class="label">{label(m)}</span>{n > 0 && <span class="n">{n}</span>}
      </button>
    )
  })
  const sentView = folder?.role === 'sent' || folder?.role === 'drafts'
  const pick = (label, icon, on, patch) => ({ label, icon, active: on, onSelect: () => setView(patch) })
  const viewMenu = [
    // On a phone the conversation always takes the place of the list.
    !narrowScreen() && { heading: 'Reading pane' },
    !narrowScreen() && pick('Right of the list', PanelRight, view.pane === 'right', { pane: 'right' }),
    !narrowScreen() && pick('Below the list', PanelBottom, view.pane === 'below', { pane: 'below' }),
    !narrowScreen() && pick('Off', Square, view.pane === 'off', { pane: 'off' }),
    { heading: 'Density' },
    pick('Spacious', Rows3, view.density === 'spacious', { density: 'spacious' }),
    pick('Compact', Rows4, view.density === 'compact', { density: 'compact' }),
    { sep: true },
    { label: 'Mail settings', icon: Settings2, onSelect: () => navigate('/account') },
  ]
  const pickerLabel = current === STARRED ? 'Starred'
    : current === UNREAD ? 'Unread'
    : home.group && folder?.role === 'inbox' ? shortName(home.group)
    : folder ? (home.group ? `${shortName(home.group)} · ${label(folder)}` : label(folder))
    : 'Inbox'
  const PickerIcon = current === STARRED ? Star : current === UNREAD ? MailIcon : (folderIcon[folder?.role] || (home.group ? Users : Folder))
  const allSelectedRead = selectedRows.length > 0 && selectedRows.every((r) => r.e.keywords?.$seen)
  const sized = {}
  if (view.listW) sized['--list-w'] = view.listW + 'px'
  if (view.listH) sized['--list-h'] = view.listH + 'px'
  return (
    <div ref={mailEl} class={cx('mail', openId && 'reading', 'pane-' + view.pane, view.density === 'compact' && 'dense')} style={sized}>
      <aside class="mail-side">
        <Button kind="primary" icon={PenSquare} onClick={() => startCompose()}><span>Compose</span></Button>
        {folders(own, own.mailboxes.value.slice(0, 1), false)}
        <button class={cx('folder', home === own && current === STARRED && !words && 'on')} onClick={() => choose(null, STARRED)} title="Starred">
          <Star size={17} /><span class="label">Starred</span>
        </button>
        <button class={cx('folder', home === own && current === UNREAD && !words && 'on')} onClick={() => choose(null, UNREAD)} title="Unread">
          <MailIcon size={17} /><span class="label">Unread</span>
        </button>
        {folders(own, own.mailboxes.value.slice(1), false)}
        {/* Groups, then the mailboxes people have opened to this person (delegation). */}
        {[['Groups', myGroups.value.filter((g) => !g.person)], ['Shared with you', myGroups.value.filter((g) => g.person)]].map(([heading, list]) => list.length > 0 && [
          <div key={heading} class="gr-side">{heading}</div>,
          ...list.map((g) => {
            const gb = boxFor(g)
            const n = gb.byRole('inbox')?.unreadEmails || 0
            const shows = unfolded === g.id
            const here = home === gb && !words
            const atInbox = here && current === inbox?.id
            return (
              <div key={g.id}>
                {/* The name opens the mailbox and shows its folders; clicked
                    again at its inbox it folds them away. Its settings sit
                    with its folders, not beside every name. */}
                <button class={cx('folder', 'gr-name', (atInbox || (here && !shows)) && 'on')} aria-expanded={shows} onClick={() => (atInbox && !openId ? fold(g.id) : choose(g))} title={`${g.name} <${g.email}>`}>
                  {g.person ? <UserRound size={17} /> : <Users size={17} />}<span class="label">{shortName(g)}</span>{n > 0 && <span class="n">{n}</span>}
                </button>
                {shows && folders(gb, gb.mailboxes.value.filter((m) => m.role !== 'inbox'), true)}
                {shows && !g.person && mayManage(g) && (
                  <button class="folder gr-sub" onClick={() => setSettings(g.id)} title={'Settings for ' + g.name}>
                    <Settings2 size={15} /><span class="label">Group settings</span>
                  </button>
                )}
              </div>
            )
          }),
        ])}
      </aside>

      <section class="mail-list" aria-label="Messages">
        {/* On a phone the sidebar is hidden: a two-step themed mailbox/folder sheet sits beside Compose. */}
        <div class="mail-narrow">
          <button type="button" class="mail-picker-btn" aria-label="Choose mailbox or folder" onClick={() => setPickerOpen(true)}>
            <PickerIcon size={16} />
            <span class="ellipsis">{pickerLabel}</span>
            <ChevronDown size={15} class="muted" />
          </button>
          <Button kind="primary" icon={PenSquare} onClick={() => startCompose()}>Compose</Button>
        </div>
        <div class="mail-search">
          <Search size={15} />
          <input class="input" type="search" placeholder="Search mail" value={typed} onInput={(e) => setTyped(e.target.value)} />
          {current !== UNREAD && (
            <IconButton icon={Filter} label={unreadOnly ? 'Show all messages' : 'Show unread only'} active={unreadOnly} onClick={() => setUnreadOnly(!unreadOnly)} />
          )}
          <Menu align="right" class="mail-view" trigger={<IconButton icon={SlidersHorizontal} label="Layout" />} items={viewMenu} />
        </div>
        {selectedRows.length > 0 && (
          <div class="mail-bulk" role="toolbar" aria-label="Selected conversations">
            <IconButton icon={X} label="Clear selection" onClick={clearSelected} />
            <span class="mail-bulk-n">{selectedRows.length} selected</span>
            <IconButton
              icon={CheckSquare}
              label={selectedRows.length === rows.length ? 'Deselect all' : 'Select all'}
              active={selectedRows.length === rows.length}
              onClick={() => (selectedRows.length === rows.length ? clearSelected() : setSelected(new Set(rows.map(rowKey))))}
            />
            <span class="grow" />
            <IconButton icon={Archive} label="Archive selected" onClick={() => actOnRows(selectedRows, 'archive')} />
            <IconButton icon={Trash2} label="Delete selected" onClick={() => actOnRows(selectedRows, 'delete')} />
            <IconButton icon={allSelectedRead ? MailIcon : MailOpen} label={allSelectedRead ? 'Mark unread' : 'Mark read'} onClick={() => actOnRows(selectedRows, allSelectedRead ? 'unread' : 'read')} />
            <IconButton icon={Star} label="Star selected" onClick={() => actOnRows(selectedRows, 'star')} />
          </div>
        )}
        {view.pane !== 'off' && <Splitter mail={mailEl} below={view.pane === 'below'} />}
        {/* A search is of every mailbox; these narrow it to one and back. */}
        {words && boxes.length > 1 && (
          <div class="mail-scope" role="group" aria-label="Search in">
            <button class={cx(scope === null && 'on')} aria-pressed={scope === null} onClick={() => setScope(null)}>All</button>
            {boxes.map((b) => {
              const id = b.group?.id || ''
              const n = total(b)
              return (n > 0 || scope === id) && <button key={id} class={cx(scope === id && 'on')} aria-pressed={scope === id} onClick={() => setScope(id)}>{b.group ? shortName(b.group) : 'My mail'} <span class="n">{n}</span></button>
            })}
          </div>
        )}
        <div class="mail-rows" ref={rowsEl}>
          {missed === key && (!listed || words) && <Failed why={words ? (rows.length ? 'Only mail on this device was searched.' : "Your mail couldn't be searched.") : "This folder isn't on this device yet and couldn't be loaded."} onRetry={retry} />}
          {rows.length === 0 && !listed && missed !== key && <Loading doing={words ? 'Searching' : 'Loading'} name={words ? '' : 'mail'} />}
          {rows.length === 0 && listed && missed !== key && (words
            ? <Empty icon={Search} title="No results" text="Try different words or operators like from:, is:unread, before:2025." />
            : unreadOnly || current === UNREAD ? <Empty icon={MailOpen} title="No unread mail" text="Everything here has been read." />
            : current === STARRED ? <Empty icon={Star} title="Nothing starred" text="Star a conversation to find it here." />
            : <Empty icon={folderIcon[folder?.role] || (home.group ? Users : Folder)} title={folder?.role === 'inbox' ? 'Nothing here' : `${folder ? label(folder) : 'This folder'} is empty`} text={folder?.role === 'inbox' ? (home.group ? `Mail to ${home.group.email} arrives here.` : "You're all caught up.") : emptyText[folder?.role] || ''} />)}
          {rows.map((r, idx) => {
            const { e, b } = r
            const count = b.threads.value[e.threadId]?.length || 1
            const who = sentView ? 'To: ' + ((e.to || []).map(person).join(', ') || '(nobody)') : person(e.from?.[0])
            const k = rowKey(r)
            return (
              <MailRow
                key={k}
                r={r}
                idx={idx}
                who={who}
                count={count}
                sentView={sentView}
                isSelected={selected.has(k)}
                selecting={selected.size > 0}
                isActive={isOpen(r)}
                showBox={!!words && scope === null}
                swipeRight={view.swipeRight}
                swipeLeft={view.swipeLeft}
                onOpen={open}
                onToggleSelect={toggleSelect}
                onLongPress={(row, i) => toggleSelect(row, i, false)}
                onSwipeAction={swipeRow}
              />
            )
          })}
          {more && <div class="more-row">{waits.value['more:' + key] ? <Wait k={'more:' + key} /> : <Button onClick={loadMore}>Load more</Button>}</div>}
        </div>
      </section>

      <section class="mail-read" aria-label="Conversation">
        {openId && !last && !thread.length ? (
          <>
            <div class="read-bar"><IconButton icon={ArrowLeft} label="Back to list" class="read-back" onClick={() => read(null)} /></div>
            {notRead ? <Failed why={notRead.why} onRetry={readThread} /> : <Loading name="conversation" />}
          </>
        ) : !openId || !last ? (
          <Empty icon={MailOpen} title={openId ? '' : 'Select a conversation'} text={openId ? '' : group?.person ? `${group.name} lets you read their mail. You can't send from it or change it.` : group && !writer ? `You can read mail sent to ${group.name}. Only its members can reply.` : 'Press c to write, j and k to move through the list, ? for all shortcuts.'} />
        ) : (
          <>
            {(() => {
              const allActions = {
                ...(writer && { replyAll: { id: 'replyAll', icon: ReplyAll, label: 'Reply all (r)', menuLabel: 'Reply all', onSelect: () => answer('all') } }),
                ...(writer && { archive: { id: 'archive', icon: Archive, label: 'Archive (e)', menuLabel: 'Archive', onSelect: () => fileAway('archive', 'Archive') } }),
                ...(writer && { delete: { id: 'delete', icon: Trash2, label: inTrash ? 'Delete for ever' : 'Delete (#)', menuLabel: inTrash ? 'Delete for ever' : 'Delete', danger: true, onSelect: remove } }),
                forward: { id: 'forward', icon: Forward, label: 'Forward (f)', menuLabel: 'Forward', onSelect: () => answer('forward') },
                ...(writer && { star: { id: 'star', icon: Star, label: starred ? 'Unstar' : 'Star', menuLabel: starred ? 'Unstar' : 'Star', active: starred, onSelect: () => box.setKeyword(said.map((e) => e.id), '$flagged', !starred) } }),
                ...(writer && { unread: { id: 'unread', icon: MailIcon, label: 'Mark unread', menuLabel: 'Mark unread', onSelect: () => { box.markUnread(said.map((e) => e.id)); read(null) } } }),
                ...(writer && { reply: { id: 'reply', icon: Reply, label: 'Reply to sender only', menuLabel: 'Reply to sender only', onSelect: () => answer('reply') } }),
              }
              const { visible, overflow } = splitThreadActions(allActions, view.threadActions, view.threadCutoff)
              return (
                <div class="read-bar">
                  <IconButton icon={ArrowLeft} label="Back to list" class="read-back" onClick={() => read(null)} />
                  {visible.map((a) => <IconButton key={a.id} icon={a.icon} label={a.label} active={a.active} onClick={a.onSelect} />)}
                  {overflow.length > 0 && (
                    <Menu
                      align="left"
                      trigger={<IconButton icon={MoreVertical} label="More actions" />}
                      items={[
                        ...overflow.map((a) => ({ label: a.menuLabel, icon: a.icon, danger: a.danger, active: a.active, onSelect: a.onSelect })),
                        { divider: true },
                        { label: 'Customize toolbar…', icon: Settings2, onSelect: () => navigate('/account') },
                      ]}
                    />
                  )}
                  <span class="grow" />
                  {writer && <Menu align="right" trigger={<Button class="btn-ghost read-move" icon={Folder} aria-label="Move"><span>Move</span></Button>} items={box.mailboxes.value.filter((m) => m.id !== current).map((m) => ({
                    label: label(m), icon: folderIcon[m.role] || Folder, onSelect: () => moveHere(m.id, `Moved to ${label(m)}.`),
                  }))} />}
                </div>
              )
            })()}
            {/* Ids repeat between mailboxes: without the mailbox in the key, one's message kept the text of another's. */}
            <div class="read-scroll" key={threadKey(group, openId)} ref={readEl}>
              <h1>{topic(said[0].subject)}</h1>
              {group && !group.person && <Activity thread={said} />}
              {thread.map((e) => {
                if (e.keywords?.$draft) {
                  return (
                    <button key={e.id} class="msg-draft" onClick={() => resume(e)}>
                      <FileEdit size={15} /><span class="dl-state">Draft</span><span class="ellipsis muted">{e.preview || 'Continue writing'}</span>
                      <Wait k={draftKey(e.id)} />
                    </button>
                  )
                }
                const unfolded = shown.expanded[e.id] ?? (e === last || unreadAtOpen.has(e.id))
                // Opening a message whose text is not here yet asks for it again.
                const toggle = () => {
                  shown.expanded = { ...shown.expanded, [e.id]: !unfolded }
                  redraw((n) => n + 1)
                  if (!unfolded && !e.bodyValues) readThread()
                }
                return <Message key={e.id} email={e} notRead={notRead} onRetry={readThread} group={group} delivery={deliveries[e.id]} open={unfolded} onToggle={toggle} />
              })}
              <div class="row" style={{ marginTop: 6 }}>
                {writer && <Button kind="primary" icon={ReplyAll} onClick={() => answer('all')}>{group ? 'Reply all as ' + group.name : 'Reply all'}</Button>}
                <Button icon={Forward} onClick={() => answer('forward')}>Forward</Button>
                {writer && <Menu align="left" trigger={<IconButton icon={MoreVertical} label="More reply options" />} items={[
                  { label: group ? `Reply to sender only as ${group.name}` : 'Reply to sender only', icon: Reply, onSelect: () => answer('reply') },
                ]} />}
              </div>
            </div>
          </>
        )}
      </section>
      {pickerOpen && <MobileFolderSheet groupId={groupId} current={current} words={words} onPick={choose} onSettings={setSettings} onClose={() => setPickerOpen(false)} />}
      {compose && partsReady.value && <Compose key={compose.n} init={compose} onClose={() => setCompose(null)} onFail={startCompose} />}
      {settings && partsReady.value && <GroupSettings id={settings} onClose={() => setSettings(null)} />}
      {forever && (
        <Modal title="Delete for ever?" onClose={() => setForever(null)} footer={<><Button onClick={() => setForever(null)}>Cancel</Button><Button kind="danger" icon={Trash2} onClick={destroy}>Delete for ever</Button></>}>
          <p>{forever.length === 1 ? 'This message' : `These ${forever.length} messages`} will be deleted for good. This can't be undone.</p>
        </Modal>
      )}
      {help && (
        <Modal title="Keyboard shortcuts" onClose={() => setHelp(false)}>
          <dl class="mail-keys">{shortcuts.flatMap(([k, what]) => [<dt key={k}><kbd>{k}</kbd></dt>, <dd key={k + ':'}>{what}</dd>])}</dl>
        </Modal>
      )}
    </div>
  )
}

// ComposeWindow is a message popped out of the mail screen into a browser
// window of its own (/mail/compose?draft=…&thread=…&group=…): it resumes
// the saved draft and closes once the message is sent or saved. With no
// draft it starts a new message.
export function ComposeWindow() {
  const q = new URLSearchParams(query.value)
  const group = myGroups.value.find((g) => g.id === q.get('group')) || null
  const box = boxFor(group)
  const [init, setInit] = useState(null)
  const [done, setDone] = useState(false)
  const [gone, setGone] = useState(false)
  const [failed, setFailed] = useState('')
  const start = () => {
    setFailed('')
    const id = q.get('draft')
    const thread = q.get('thread')
    Promise.all([loadParts(), id && thread ? box.loadThread(thread, false, id) : null]).then(() => {
      const d = id && box.emails.value[id]
      // Never an empty message in place of one that was written.
      if (id && !d?.bodyValues) return setGone(true)
      const all = (box.threads.value[thread] || []).map((x) => box.emails.value[x]).filter(Boolean)
      setInit({ ...(d ? resumeOf(d, box, all) : blank(group?.id || '')), n: ++composeSeq })
    }, (e) => setFailed(e.message || "This message couldn't be opened."))
  }
  useEffect(start, [])
  // Drafts is where a save goes: the mailbox's folders come first.
  const ready = init && partsReady.value && box.byRole('drafts')
  return (
    <div class="compose-window">
      {gone ? <p class="muted">This draft is no longer here. It may have been sent or discarded.</p> : done ? null : ready ? <Compose key={init.n} init={init} popped onClose={() => setDone(true)} onFail={(next) => { setDone(false); setInit({ ...next, n: ++composeSeq }) }} /> : failed ? <Failed why={failed} onRetry={start} /> : <Loading name="message" />}
    </div>
  )
}

// prewarm draws the mail screen and a message once, off the page and out
// of sight, while the browser is idle, so the first real open (Mail from
// Home, a search result) runs on compiled code and warm style caches: cold,
// Enter on a mail result took 260 to 840 ms to the body on the demo, warm
// about 50. Effects never run (the copy is gone before the next frame); the
// layout effects that do find no conversation open, and the message is one
// without files, so nothing is fetched or marked. Once a page, in two idle
// moments (the screen, then the message), so neither holds up a click for long.
let warmed = false
export function prewarm() {
  if (warmed || path.value.startsWith('/mail')) return
  warmed = true
  loadParts()
  offPage(<Mail />)
  idle(() => {
    const e = Object.values(own.emails.value).find((x) => x.bodyValues && !x.hasAttachment && !isLocal(x.id))
    if (e && !path.value.startsWith('/mail')) offPage(<Message email={e} open group={null} />)
  })
}

function offPage(vnode) {
  const off = document.createElement('div')
  off.style.cssText = 'position:fixed;left:-20000px;top:0;width:1200px;height:800px;visibility:hidden;contain:strict'
  document.body.append(off)
  render(vnode, off)
  off.offsetHeight // style and layout now, not at the first real open
  render(null, off)
  off.remove()
}
