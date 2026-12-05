import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { render } from 'preact'
import { computed } from '@preact/signals'
import {
  Inbox, Send, FileEdit, Archive, Trash2, ShieldAlert, Folder, PenSquare, Search, Reply, ReplyAll, Forward, Star,
  MailOpen, Paperclip, X, ArrowLeft, Image as ImageIcon, Bold, Italic, List, Mail as MailIcon, FolderOpen,
  Users, Settings2, Eye, CornerUpLeft, CircleCheck, Clock, MailX,
} from 'lucide-preact'
import { attachFile, pickFromFiles } from '../lib/files.js'
import { pdfOpen } from '../lib/pdf.js'
import { Attachments } from './attachments.jsx'
import './mail.css'
import './groups.css'
import { toast, boot, user, peopleById } from '../lib/store.js'
import { query, navigate, path } from '../lib/router.js'
import { own, boxFor, myGroups, mailReady, listKey, readMark, replyMark, attachmentURL, undeliveredMark, settled, STARRED, notCalendar, isLocal } from '../lib/mail.js'
import { mayManage } from '../lib/groups.js'
import { cx, when, whenFull, bytes, escapeHtml } from '../lib/util.js'
import { Avatar, Button, Empty, IconButton, Menu, Modal } from '../ui.jsx'
import { Invitation } from './agenda.jsx'
import { GroupSettings } from './groups.jsx'
import { addressBook, suggest } from '../lib/contacts.js'

const folderIcon = { inbox: Inbox, sent: Send, drafts: FileEdit, archive: Archive, trash: Trash2, junk: ShieldAlert }
const folderName = { inbox: 'Inbox', sent: 'Sent', drafts: 'Drafts', archive: 'Archive', trash: 'Trash', junk: 'Spam' }
const emptyText = { drafts: 'Messages you start and close are kept here.', sent: 'Mail you send is kept here.', archive: 'Conversations you archive are kept here.', trash: 'Deleted conversations are kept here.', junk: 'Mail that looks like spam is kept here.' }
const label = (m) => folderName[m.role] || m.name
// Names come from the message, else from the address book, so a colleague
// typed as a bare address still shows by name.
const known = computed(() => Object.fromEntries(addressBook.value.filter((a) => a.name).map((a) => [a.email.toLowerCase(), a.name])))
const person = (a) => a?.name || known.value[a?.email?.toLowerCase()] || a?.email || ''
const addrList = (list) => (list || []).map((a) => (a.name && a.email ? `${a.name} <${a.email}>` : a.email || a.name)).filter(Boolean).join(', ')
const blobURL = attachmentURL
// topic is a conversation's subject without the Re: and Fwd: of replies, so
// the list row and the heading say the same.
const topic = (s) => (s || '').replace(/^\s*((re|fwd?|aw|wg|sv)\s*:\s*)+/i, '') || '(no subject)'

// parseAddrs reads an address field. A name with no address is the one
// person in the address book it matches.
function parseAddrs(text) {
  const out = []
  for (const raw of text.split(/[,;]/)) {
    const s = raw.trim()
    if (!s) continue
    const m = s.match(/^(.*)<([^>]+)>$/)
    const email = (m ? m[2] : s).trim()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      const found = suggest(s, [], 2)
      if (found.length !== 1) throw new Error(found.length ? `"${s}" matches more than one person. Pick one from the list.` : `"${s}" is not an email address.`)
      out.push(found[0].name ? { name: found[0].name, email: found[0].email } : { email: found[0].email })
      continue
    }
    out.push(m && m[1].trim() ? { name: m[1].trim().replace(/^"|"$/g, ''), email } : { email })
  }
  return out
}

// lastToken: the address being typed, after the last comma.
const lastToken = (v) => v.slice(Math.max(v.lastIndexOf(','), v.lastIndexOf(';')) + 1)
// inField: the addresses already in a field, left out of the suggestions.
const inField = (v) => v.split(/[,;]/).map((s) => (s.match(/<([^>]+)>/)?.[1] || s).trim()).filter((s) => s.includes('@'))

// AddressField completes the address being typed, after any already there.
function AddressField({ id, value, onValue, autofocus }) {
  const [pick, setPick] = useState(0)
  const [shown, setShown] = useState(false)
  const typed = lastToken(value).trim()
  const options = shown && typed && !typed.includes('<') ? suggest(typed, inField(value)) : []
  const add = (a) => {
    const head = value.slice(0, value.length - lastToken(value).length)
    onValue((head ? head.trimEnd() + ' ' : '') + (a.name ? `${a.name} <${a.email}>` : a.email) + ', ')
    setPick(0)
  }
  return (
    <span class="addr-field">
      <input id={id} autofocus={autofocus} value={value} autocomplete="off" role="combobox" aria-expanded={options.length > 0}
        onInput={(e) => { onValue(e.target.value); setShown(true); setPick(0) }}
        onBlur={() => setShown(false)}
        onKeyDown={(e) => {
          if (!options.length) return
          if (e.key === 'ArrowDown') { e.preventDefault(); setPick(Math.min(options.length - 1, pick + 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setPick(Math.max(0, pick - 1)) }
          else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); add(options[pick]) }
          else if (e.key === 'Escape') { e.stopPropagation(); setShown(false) }
        }} />
      {options.length > 0 && (
        <div class="menu menu-left suggest" role="listbox">
          {options.map((o, i) => (
            <button type="button" key={o.email} role="option" aria-selected={i === pick} class={cx('menu-item', i === pick && 'hot')} onPointerDown={(e) => { e.preventDefault(); add(o) }}>
              <Avatar name={o.name || o.email} id={o.email} size={22} />
              <span class="ellipsis">{o.name || o.email}</span>
              <span class="muted ellipsis">{o.name ? o.email : ''}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  )
}

// --- reading -------------------------------------------------------------

// buildFrame turns a message into a self-contained page for a script-less
// frame: active content is removed, inline images are wired to their
// attachments, and remote images load only when the reader asks.
function buildFrame(email, showRemote, group) {
  const part = email.htmlBody?.[0]
  const html = part && email.bodyValues?.[part.partId]?.value
  let body
  let blocked = 0
  if (html && part.type === 'text/html') {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    doc.querySelectorAll('script,iframe,object,embed,form,base,meta,link,frame,frameset,noscript').forEach((n) => n.remove())
    const cids = Object.fromEntries((email.attachments || []).filter((a) => a.cid).map((a) => [a.cid, a]))
    for (const el of doc.querySelectorAll('*')) {
      for (const attr of [...el.attributes]) {
        if (attr.name.startsWith('on') || (/^(href|src|action|background)$/.test(attr.name) && /^\s*(javascript|vbscript):/i.test(attr.value))) el.removeAttribute(attr.name)
      }
      if (el.tagName === 'A') {
        el.setAttribute('target', '_blank')
        el.setAttribute('rel', 'noopener noreferrer')
      }
      if (el.tagName === 'IMG') {
        const src = el.getAttribute('src') || ''
        if (src.startsWith('cid:')) {
          const a = cids[src.slice(4)]
          if (a) el.setAttribute('src', blobURL({ ...a, name: a.name || 'image' }, group))
        } else if (/^https?:/i.test(src) && !showRemote) {
          el.removeAttribute('src')
          el.removeAttribute('srcset')
          blocked++
        }
      }
    }
    body = doc.body.innerHTML
  } else {
    const tp = email.textBody?.[0]
    const text = (tp && email.bodyValues?.[tp.partId]?.value) || email.preview || ''
    body = '<div style="white-space:pre-wrap;word-break:break-word">' + escapeHtml(text).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>') + '</div>'
  }
  const csp = `default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:${showRemote ? ' https: http:' : ''}`
  const page = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>html{color-scheme:light}body{margin:0;padding:12px 4px;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#102033;background:#fff;overflow-wrap:anywhere}img{max-width:100%;height:auto}a{color:#1269e8}blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #cbd5e0;color:#617385}table{max-width:100%}pre{white-space:pre-wrap}</style>
</head><body>${body}</body></html>`
  return { page, blocked }
}

// MessageBody writes the message into its frame before the first paint and
// sizes the frame to it then, so a conversation appears whole in one frame
// (a srcdoc frame loads a task later, blank and at a default height until
// then). The frame stays sandboxed: no scripts run in it, and the page's own
// Content-Security-Policy applies as it is parsed.
function MessageBody({ email, group }) {
  const [remote, setRemote] = useState(false)
  const ref = useRef()
  const { page, blocked } = useMemo(() => buildFrame(email, remote, group), [email.id, !!email.bodyValues, remote])
  useLayoutEffect(() => {
    const f = ref.current
    const d = f.contentDocument
    d.open()
    d.write(page)
    d.close()
    const fit = () => (f.style.height = Math.max(40, d.documentElement.scrollHeight) + 'px')
    fit()
    // Pictures arriving later make it taller.
    const ro = new ResizeObserver(fit)
    ro.observe(d.body)
    return () => ro.disconnect()
  }, [page])
  return (
    <>
      {blocked > 0 && (
        <div class="msg-note">
          <ImageIcon size={15} />
          <span class="grow">Remote images are hidden to protect your privacy.</span>
          <Button class="btn-ghost" onClick={() => setRemote(true)}>Show images</Button>
        </div>
      )}
      <div class="msg-body">
        <iframe ref={ref} title="Message" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" />
      </div>
    </>
  )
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

function Message({ email, open, onToggle, group, delivery }) {
  const failed = delivery?.state === 'failed' || (!delivery && email.keywords?.[undeliveredMark])
  const from = email.from?.[0]
  const files = shownFiles(email)
  return (
    <article class="msg">
      <div class={cx('msg-head', 'fold')} onClick={onToggle}>
        <Avatar name={person(from)} email={from?.email} size={34} />
        <div class="meta">
          <div class="from ellipsis">{person(from)} {from?.name && <span class="muted" style={{ fontWeight: 400 }}>&lt;{from.email}&gt;</span>}</div>
          <div class="to ellipsis">{open ? 'to ' + addrList([...(email.to || []), ...(email.cc || [])]) : email.preview}</div>
        </div>
        {!open && failed && <span class="dl-badge"><MailX size={13} />Not delivered</span>}
        {!open && delivery?.state === 'delayed' && <span class="dl-badge dl-badge-wait"><Clock size={13} />Retrying</span>}
        <div class="date" title={whenFull(new Date(email.receivedAt).getTime())}>{when(new Date(email.receivedAt).getTime())}</div>
      </div>
      {open && <Delivery email={email} delivery={delivery} />}
      {open && !group && <Invitation email={email} />}
      {open && (email.bodyValues ? <MessageBody email={email} group={group} /> : <div class="msg-body muted">{email.preview}</div>)}
      {open && files.length > 0 && <Attachments list={files} group={group} from={person(from)} subject={email.subject} />}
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

// The mailboxes a person may send from: their own, and the groups where they
// are a user or a group admin.
const senders = () => [own, ...myGroups.value.filter((g) => g.role !== 'viewer').map(boxFor)]

// loose reads an address field for a draft: what is not an address yet is
// kept as a name, so a half-typed field comes back as it was.
const loose = (text) => (text || '').split(/[,;]/).map((s) => s.trim()).filter(Boolean).map((s) => {
  const m = s.match(/^(.*)<([^>]+)>$/)
  if (m) return { name: m[1].trim().replace(/^"|"$/g, '') || null, email: m[2].trim() }
  return s.includes('@') ? { email: s } : { name: s, email: '' }
})

// mailFile fetches an attachment of a message, to attach it from another
// mailbox (a forward from a group someone only views goes from their own).
async function mailFile(a, box) {
  const res = await fetch(attachmentURL(a, box.group, '&dl=1'), { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`"${a.name || 'attachment'}" could not be attached.`)
  return new File([await res.blob()], a.name || 'attachment', { type: a.type })
}

// Compose writes a message. It is kept in the Drafts folder of the mailbox
// it goes from while it is written: a moment after each change, at once when
// the window is closed, and when another message or another screen takes
// its place. init: the fields, plus attachments carried over from a message
// in box (a forward, a draft) and draftId when it resumes a draft. A send
// the server refused comes back with saving: the save of its draft, made
// whether or not the window is still wanted.
function Compose({ init, onClose, onFail }) {
  const [f, setF] = useState(init)
  const [showCc, setShowCc] = useState(!!(init.cc || init.bcc))
  const body = useRef()
  const fileInput = useRef()
  const from = senders().find((b) => (b.group?.id || '') === (f.from || '')) || own
  // Carried-over attachments are used as they are in their own mailbox.
  const [files, setFiles] = useState(() => (init.box === from ? (init.attachments || []).map((a) => ({ ...a, source: { mail: a, box: init.box } })) : []))
  // d.id is the saved copy in d.box; d.shown the copy on screen (a local id
  // while its save is on the way, then the saved one's).
  const draft = useRef({ id: init.draftId || null, box: init.draftId ? init.box : null, shown: init.draftId || init.shownId ? [init.box, init.draftId || init.shownId] : null, chain: Promise.resolve(), dirty: false, timer: 0, over: false, html: init.html || '', text: '' })
  const now = useRef()
  now.current = { f, files, from }
  // unshow takes this message's copy off the screen at once.
  const unshow = () => {
    const d = draft.current
    if (d.shown) d.shown[0].hide(d.shown[1])
    d.shown = null
  }

  // keep saves the message as it is now. Its row in Drafts is there at once,
  // in place of the copy saved before; the server's save follows any still
  // on its way and replaces that copy.
  const keep = () => {
    const d = draft.current
    clearTimeout(d.timer)
    if (!d.dirty) return d.chain
    d.dirty = false
    const { f, files, from } = now.current
    const m = { to: loose(f.to), cc: loose(f.cc), bcc: loose(f.bcc), subject: f.subject, html: d.html, text: d.text, attachments: files.filter((a) => !a.uploading), inReplyTo: f.inReplyTo, references: f.references, threadId: f.threadId }
    const had = !!d.shown
    unshow()
    const before = d.chain
    const { local, saved } = from.saveDraft(m, { replaces: before.then(() => (d.box === from ? d.id : null)), fresh: !had })
    d.shown = [from, local]
    d.chain = before.then(() => saved).then((id) => {
      if (d.id && d.box !== from) d.box.dropDraft(d.id).catch(() => {})
      d.id = id
      d.box = from
      if (d.shown?.[1] === local) d.shown = [from, id]
    }).catch((e) => toast(e.message, 'error'))
    return d.chain
  }
  const touch = () => {
    const d = draft.current
    d.dirty = true
    clearTimeout(d.timer)
    d.timer = setTimeout(keep, 2000)
  }

  // Before the first paint, so the window opens with its text (a reply's
  // quote, a resumed draft) rather than blank for a frame.
  useLayoutEffect(() => {
    if (init.saving) {
      const d = draft.current
      d.chain = init.saving.then((id) => id && Object.assign(d, { id, box: init.box, shown: !d.shown || d.shown[1] === init.shownId ? [init.box, id] : d.shown })).catch(() => {})
    }
    body.current.innerHTML = init.html || ''
    draft.current.text = body.current.innerText
    if (init.to) body.current.focus()
    if (init.box && init.box !== from) (init.attachments || []).forEach((a) => upload({ mail: a, box: init.box }, from))
    // Replaced by another message or left with the screen: kept in Drafts.
    return () => {
      if (draft.current.over || !draft.current.dirty) return
      keep()
      toast('Your unsent message is in Drafts.')
    }
  }, [])
  const set = (k) => (e) => {
    setF({ ...f, [k]: e.target.value })
    touch()
  }
  const setAddr = (k) => (v) => {
    setF({ ...f, [k]: v })
    touch()
  }
  const close = () => {
    keep()
    draft.current.over = true
    onClose()
  }
  const discard = () => {
    const d = draft.current
    clearTimeout(d.timer)
    d.over = true
    unshow()
    d.chain.then(() => d.id && d.box.dropDraft(d.id)).catch(() => {})
    onClose()
  }
  // Attachments live in the mailbox the message is sent from; each keeps
  // where it came from, so it can follow a change of sender.
  const upload = async (source, box) => {
    if (source.mail && source.box === box) return setFiles((x) => [...x, { ...source.mail, source }])
    const was = source.file || source.node || source.mail
    const tmp = { name: was.name, size: was.size, uploading: true, source }
    setFiles((x) => [...x, tmp])
    try {
      const up = source.file ? await box.uploadAttachment(source.file) : source.node ? await attachFile(source.node, box.group) : await box.uploadAttachment(await mailFile(source.mail, source.box))
      setFiles((x) => x.map((y) => (y === tmp ? { ...up, source } : y)))
    } catch (e) {
      setFiles((x) => x.filter((y) => y !== tmp))
      toast(e.message, 'error')
    }
  }
  const attach = (list) => [...list].forEach((file) => upload({ file }, from).then(touch))
  const attachFromFiles = async () => {
    const node = await pickFromFiles({ title: 'Attach from Files', action: 'Attach' })
    if (node) upload({ node }, from).then(touch)
  }
  const changeFrom = (e) => {
    const next = { ...f, from: e.target.value }
    setF(next)
    touch()
    const box = senders().find((b) => (b.group?.id || '') === next.from) || own
    const again = files.map((a) => a.source)
    setFiles([])
    again.forEach((source) => upload(source, box))
  }
  const submit = () => {
    let to, cc, bcc
    try {
      to = parseAddrs(f.to)
      cc = parseAddrs(f.cc || '')
      bcc = parseAddrs(f.bcc || '')
    } catch (e) {
      return toast(e.message, 'error')
    }
    if (!to.length && !cc.length && !bcc.length) return toast('Add at least one recipient.', 'error')
    if (files.some((x) => x.uploading)) return toast('Wait for attachments to finish uploading.', 'error')
    // The window closes at once and the message shows as being sent; if the
    // server refuses it, the window comes back as it was, with the reason.
    const d = draft.current
    clearTimeout(d.timer)
    d.dirty = false
    d.over = true
    const html = body.current.innerHTML
    const text = body.current.innerText
    // Only a reply sent from the group it came to marks who answered it.
    const answers = from.group && from.group.id === init.from ? init.answers : undefined
    // A save still on its way lands first, so the copy it makes is the one
    // the sent message replaces (box.send waits for it, not the screen).
    const old = d.chain.then(() => (d.box === from ? d.id : null))
    unshow()
    onClose()
    from.send({ to, cc, bcc, subject: f.subject, html: `<div>${html}</div>`, text, attachments: files, inReplyTo: f.inReplyTo, references: f.references, answers, threadId: f.threadId, replaces: old })
      .then(() => {
        if (d.id && d.box !== from) d.box.dropDraft(d.id).catch(() => {})
        toast('Sent')
      })
      .catch((e) => {
        toast(e.message, 'error')
        // The text is kept in Drafts, should Mail have been left meanwhile:
        // the copy the server stored, else a new save over the old draft.
        const kept = files.filter((a) => !a.uploading)
        const saving = e.draft ? null : old.then((was) => from.saveDraft({ to: loose(f.to), cc: loose(f.cc), bcc: loose(f.bcc), subject: f.subject, html, text, attachments: kept, inReplyTo: f.inReplyTo, references: f.references, threadId: f.threadId }, { replaces: was }).saved).catch(() => null)
        onFail({ ...f, html, box: from, attachments: kept, draftId: e.draft || null, saving })
      })
  }
  const cmd = (c) => () => {
    body.current.focus()
    document.execCommand(c)
  }
  const choices = senders()
  return (
    <div class="compose" role="dialog" aria-label="New message" onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === 'Enter' && submit()}>
      <header><span class="grow">{f.subject || 'New message'}</span><IconButton icon={X} label="Save and close" onClick={close} /></header>
      {choices.length > 1 && (
        <div class="line">
          <label for="c-from">From</label>
          <select id="c-from" class="gr-from" value={from.group?.id || ''} onChange={changeFrom}>
            {choices.map((b) => <option key={b.group?.id || ''} value={b.group?.id || ''}>{b.group ? `${b.group.name} <${b.group.email}>` : `${user.value.name} <${b.address()}>`}</option>)}
          </select>
        </div>
      )}
      <div class="line">
        <label for="c-to">To</label>
        <AddressField id="c-to" autofocus={!init.to} value={f.to} onValue={setAddr('to')} />
        {!showCc && <button onClick={() => setShowCc(true)}>Cc Bcc</button>}
      </div>
      {showCc && <div class="line"><label for="c-cc">Cc</label><AddressField id="c-cc" value={f.cc} onValue={setAddr('cc')} /></div>}
      {showCc && <div class="line"><label for="c-bcc">Bcc</label><AddressField id="c-bcc" value={f.bcc} onValue={setAddr('bcc')} /></div>}
      <div class="line"><label for="c-subj">Subject</label><input id="c-subj" value={f.subject} onInput={set('subject')} /></div>
      <div class="compose-body" ref={body} contentEditable role="textbox" aria-multiline="true" aria-label="Message"
        onInput={() => {
          draft.current.html = body.current.innerHTML
          draft.current.text = body.current.innerText
          touch()
        }}
        onDrop={(e) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); attach(e.dataTransfer.files) } }} />
      {files.length > 0 && (
        <div class="atts" style={{ paddingTop: 10 }}>
          {files.map((a, i) => (
            <span class="att" key={i}>
              <Paperclip size={14} /><span class="ellipsis">{a.name}</span><span class="muted">{a.uploading ? 'Uploading' : bytes(a.size)}</span>
              <button class="x" aria-label="Remove" onClick={() => { setFiles(files.filter((x) => x !== a)); touch() }}><X size={14} /></button>
            </span>
          ))}
        </div>
      )}
      <footer>
        <Button kind="primary" icon={Send} onClick={submit}>Send</Button>
        <IconButton icon={Bold} label="Bold" onClick={cmd('bold')} />
        <IconButton icon={Italic} label="Italic" onClick={cmd('italic')} />
        <IconButton icon={List} label="Bulleted list" onClick={cmd('insertUnorderedList')} />
        <IconButton icon={Paperclip} label="Attach files" onClick={() => fileInput.current.click()} />
        <IconButton icon={FolderOpen} label="Attach from Files" onClick={attachFromFiles} />
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { attach(e.target.files); e.target.value = '' }} />
        <span class="grow" />
        <IconButton icon={Trash2} label="Discard" onClick={discard} />
      </footer>
    </div>
  )
}

function quote(email) {
  const part = email.htmlBody?.[0]
  const html = part && email.bodyValues?.[part.partId]?.value
  const tp = email.textBody?.[0]
  const text = tp && email.bodyValues?.[tp.partId]?.value
  const inner = inert(html ? new DOMParser().parseFromString(html, 'text/html').body.innerHTML : escapeHtml(text || '').replace(/\n/g, '<br>'))
  return `<br><br><div>On ${whenFull(new Date(email.receivedAt).getTime())}, ${escapeHtml(person(email.from?.[0]))} wrote:</div><blockquote>${inner}</blockquote>`
}

// inert: mail's HTML made safe to edit inside our own page (a quote, a
// resumed draft): anything active is stripped.
function inert(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  doc.querySelectorAll('script,style,iframe,object,embed,form,link,meta,img').forEach((n) => n.remove())
  doc.querySelectorAll('*').forEach((el) => [...el.attributes].forEach((a) => (a.name.startsWith('on') || a.name === 'style' || /^\s*javascript:/i.test(a.value)) && el.removeAttribute(a.name)))
  return doc.body.innerHTML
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
  const from = box.maySend() ? box.group?.id || '' : ''
  const mine = (a) => [box.address(), own.address()].some((m) => m && a.email?.toLowerCase() === m.toLowerCase())
  const re = (p, s = '') => (new RegExp('^' + p + ':', 'i').test(s) ? s : `${p}: ${s}`)
  const refs = [...(email.references || []), ...(email.messageId || [])]
  if (mode === 'forward') {
    const files = [...new Map(thread.flatMap(shownFiles).map((a) => [a.name + '|' + a.size + '|' + a.type, a])).values()]
    return { ...blank(from), subject: re('Fwd', email.subject), html: quote(email), attachments: files, box }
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
  const html = (part && d.bodyValues?.[part.partId]?.value) || escapeHtml((tp && d.bodyValues?.[tp.partId]?.value) || '').replace(/\n/g, '<br>')
  const answered = d.inReplyTo?.length && thread.find((e) => e.id !== d.id && e.messageId?.[0] === d.inReplyTo[0])
  // A draft whose save is still on its way is continued from that save.
  const local = isLocal(d.id)
  return {
    ...blank(box.group?.id || ''),
    to: addrList(d.to), cc: addrList(d.cc), bcc: addrList(d.bcc), subject: d.subject || '',
    html: inert(html),
    inReplyTo: d.inReplyTo, references: d.references, answers: answered?.id,
    attachments: d.attachments || [], box,
    ...(local ? { shownId: d.id, saving: box.pending(d.id) } : { draftId: d.id }),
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

const shortcuts = [['c', 'Write a message'], ['j / k', 'Next / previous conversation'], ['Esc', 'Back to the list'], ['r', 'Reply'], ['e', 'Archive'], ['#', 'Delete'], ['?', 'These shortcuts']]
let composeSeq = 0

export function Mail() {
  const params = new URLSearchParams(query.value)
  const [groupId, setGroupId] = useState(() => (params.get('open') ? '' : placeSaved().group || ''))
  const group = myGroups.value.find((g) => g.id === groupId) || null
  const box = boxFor(group)
  const inbox = box.byRole('inbox')
  const [boxId, setBoxId] = useState(() => (params.get('open') ? null : placeSaved().folder || null))
  const [help, setHelp] = useState(false)
  const [forever, setForever] = useState(null) // the messages "Delete for ever" asks about
  const [elsewhere, setElsewhere] = useState([]) // [{ group, n }]: a search's matches in the person's groups
  // A search shows what matches on the device as it is typed; the server is
  // asked once typing pauses, and its answer replaces that. An emptied box
  // goes straight back to the folder.
  const [search, setSearch] = useState('') // what the server was last asked for
  const [typed, setTyped] = useState('')
  const words = typed.trim()
  useEffect(() => {
    if (!words) return setSearch('')
    const t = setTimeout(() => setSearch(words), 250)
    return () => clearTimeout(t)
  }, [words])
  const [openId, setOpenId] = useState(params.get('open'))
  const [expanded, setExpanded] = useState({})
  const [compose, setCompose] = useState(null)
  const [settings, setSettings] = useState(null) // the group whose settings are open
  // A folder that is gone (or a group's, kept from before) gives the inbox.
  const current = (boxId && (boxId === STARRED || box.mailboxes.value.some((m) => m.id === boxId)) ? boxId : null) || inbox?.id
  const list = box.lists.value[listKey(current, words)]
  const found = useMemo(() => (words && !list ? box.localSearch(words) : null), [box, words, !list, box.emails.value])
  const folder = box.mailboxes.value.find((m) => m.id === current)
  const writer = box.maySend()
  useEffect(() => {
    sessionStorage.setItem(PLACE, JSON.stringify({ group: groupId, folder: boxId }))
  }, [groupId, boxId])

  useEffect(() => {
    if (params.get('compose')) {
      // A link may name the recipient (from search or Contacts).
      startCompose({ ...blank(), to: params.get('to') || '' })
      navigate('/mail', { replace: true })
    } else if (params.get('open')) {
      setGroupId('')
      setOpenId(params.get('open'))
      navigate('/mail', { replace: true })
    }
  }, [query.value])

  useEffect(() => {
    if (current) box.loadList(current, { search }).catch(() => {})
  }, [box, current, search])

  // A search in the person's own mail says where else it finds something:
  // the groups they read, each a click away.
  useEffect(() => {
    setElsewhere([])
    if (!search || group) return
    let live = true
    Promise.all(myGroups.value.map((g) => boxFor(g).countMatches(search).then((n) => ({ group: g, n }), () => ({ group: g, n: 0 }))))
      .then((all) => live && setElsewhere(all.filter((x) => x.n > 0)))
    return () => { live = false }
  }, [search, group])

  const rows = found || (list?.ids || []).map((id) => box.emails.value[id]).filter(Boolean)
  const threadIds = openId ? box.threads.value[openId] || [] : []
  const thread = threadIds.map((id) => box.emails.value[id]).filter(Boolean)
  // Drafts written in a conversation show in it but are not what a reply or
  // a star is about.
  const said = thread.filter((e) => !e.keywords?.$draft)
  const last = said[said.length - 1]
  const starred = said.some((e) => e.keywords?.$flagged)
  // across: a list that is not one folder (a search, Starred).
  const across = !!words || current === STARRED
  // here: the messages of the open conversation that Archive, Delete and
  // Move act on. In a folder, those in it, so a reply in Sent stays there;
  // across folders, all but the ones in Sent and Drafts, unless that is all.
  const here = () => {
    const role = (e, r) => e.mailboxIds?.[box.byRole(r)?.id]
    const away = said.filter((e) => !role(e, 'sent') && !role(e, 'drafts'))
    return (across ? (away.length ? away : said) : said.filter((e) => e.mailboxIds?.[current])).map((e) => e.id)
  }

  // Also when a message joins the open conversation (a push), for its body.
  useEffect(() => {
    if (!openId) return
    box.loadThread(openId).then(() => box.freshDeliveries(openId)).catch((e) => toast(e.message, 'error'))
  }, [box, openId, threadIds.length])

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
  const unreadAtOpen = useMemo(() => new Set(), [box, openId])
  for (const e of thread) if (!e.keywords?.$seen) unreadAtOpen.add(e.id)

  // Opening a conversation marks it read (in a group, as read by me) before
  // the first paint, so "Read by you" is there from the start. So does
  // clicking it again once someone has marked it unread.
  const markSeen = () => {
    const mark = readMark(user.value.id)
    const unseen = said.filter((e) => !e.keywords?.$seen || (group && !e.keywords?.[mark])).map((e) => e.id)
    if (unseen.length) box.markRead(unseen).catch(() => {})
  }
  useLayoutEffect(markSeen, [box, openId, thread.length])

  const choose = (g, folderId = null, keep = '') => {
    setGroupId(g?.id || '')
    setBoxId(folderId)
    setTyped(keep)
    setSearch(keep)
    setOpenId(null)
  }
  // resume opens a saved draft for writing, at once when its body is on the
  // device (the top of Drafts is fetched ahead).
  const resume = async (e) => {
    if (!box.emails.value[e.id]?.bodyValues) await box.loadThread(e.threadId).catch((err) => toast(err.message, 'error'))
    const d = box.emails.value[e.id]
    if (d?.bodyValues) startCompose(resumeOf(d, box, (box.threads.value[e.threadId] || []).map((id) => box.emails.value[id]).filter(Boolean)))
  }
  const open = (e) => {
    if (folder?.role === 'drafts' && !words) return resume(e)
    if (e.threadId === openId) return markSeen()
    setOpenId(e.threadId)
    setExpanded({})
  }
  // step moves through the list and stops at its ends.
  const step = (d) => {
    const next = rows[rows.findIndex((e) => e.threadId === openId) + d]
    if (next) open(next)
  }
  // Once a conversation leaves the list, the next one opens (the one before
  // at the end of the list).
  const onward = () => {
    const i = rows.findIndex((e) => e.threadId === openId)
    const next = rows[i + 1] || rows[i - 1]
    if (next) open(next)
    else setOpenId(null)
  }
  const moveHere = (dest, words) => {
    const ids = here()
    if (!ids.length) return
    onward()
    const { done, undo } = box.moveTo(ids, dest)
    done.catch((e) => toast(e.message, 'error'))
    toast(words, 'info', { label: 'Undo', run: () => undo().catch((e) => toast(e.message, 'error')) })
  }
  const fileAway = (role, name) => moveHere(box.byRole(role)?.id || box.ensureMailbox(role, name), role === 'trash' ? 'Moved to Trash.' : 'Archived.')
  const remove = () => {
    if (folder?.role !== 'trash') return fileAway('trash', 'Trash')
    const ids = here()
    if (ids.length) setForever(ids)
  }
  const destroy = () => {
    const ids = forever
    setForever(null)
    onward()
    box.destroy(ids).then(() => toast('Deleted for ever.'), (e) => toast(e.message, 'error'))
  }
  const startCompose = (init) => setCompose({ ...(init || blank(writer ? group?.id || '' : '')), n: ++composeSeq })

  useEffect(() => {
    const onKey = (e) => {
      if (pdfOpen.value || help || forever || e.target.closest('input,textarea,select,[contenteditable],.modal') || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'c') { e.preventDefault(); startCompose() }
      else if (e.key === '?') setHelp(true)
      else if (e.key === 'Escape' && openId) setOpenId(null)
      else if (e.key === 'j') openId ? step(1) : rows[0] && open(rows[0])
      else if (e.key === 'k') openId && step(-1)
      else if (!last || !writer) return
      else if (e.key === 'e') fileAway('archive', 'Archive')
      else if (e.key === '#') remove()
      else if (e.key === 'r') { e.preventDefault(); startCompose(draftFor('reply', last, box)) }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })

  if (!boot.value?.mail?.ready && !mailReady.value) {
    return <div class="page"><Empty icon={MailIcon} title="Your mailbox is being prepared" text="This takes a few seconds the first time. It will appear here on its own." /></div>
  }

  const folders = (b, list, sub) => list.map((m) => {
    const Icon = folderIcon[m.role] || Folder
    const n = m.role === 'drafts' ? m.totalEmails : m.unreadEmails
    return (
      <button key={m.id} class={cx('folder', sub && 'gr-sub', b === box && current === m.id && !words && 'on')} onClick={() => choose(b.group, m.id)} title={label(m)}>
        <Icon size={sub ? 15 : 17} /><span class="label">{label(m)}</span>{n > 0 && <span class="n">{n}</span>}
      </button>
    )
  })
  const sentView = folder?.role === 'sent' || folder?.role === 'drafts'
  return (
    <div class={cx('mail', openId && 'reading')}>
      <aside class="mail-side">
        <Button kind="primary" icon={PenSquare} onClick={() => startCompose()}><span>Compose</span></Button>
        {folders(own, own.mailboxes.value.slice(0, 1), false)}
        <button class={cx('folder', box === own && current === STARRED && !words && 'on')} onClick={() => choose(null, STARRED)} title="Starred">
          <Star size={17} /><span class="label">Starred</span>
        </button>
        {folders(own, own.mailboxes.value.slice(1), false)}
        {myGroups.value.length > 0 && <div class="gr-side">Groups</div>}
        {myGroups.value.map((g) => {
          const gb = boxFor(g)
          const n = gb.byRole('inbox')?.unreadEmails || 0
          return (
            <div key={g.id}>
              <div class="gr-box">
                <button class={cx('folder', box === gb && !boxId && !words && 'on')} onClick={() => choose(g)} title={`${g.name} <${g.email}>`}>
                  <Users size={17} /><span class="label">{g.name}</span>{n > 0 && <span class="n">{n}</span>}
                </button>
                {mayManage(g) && <IconButton icon={Settings2} size={15} label={'Manage ' + g.name} onClick={() => setSettings(g.id)} />}
              </div>
              {box === gb && folders(gb, gb.mailboxes.value.filter((m) => m.role !== 'inbox'), true)}
            </div>
          )
        })}
      </aside>

      <section class="mail-list" aria-label="Messages">
        {/* On a phone the sidebar is hidden: every folder of every mailbox is in one picker, beside Compose. */}
        <div class="mail-narrow">
          <select class="select" aria-label="Folder" value={groupId + ' ' + current} onChange={(e) => {
            const [g, id] = e.target.value.split(' ')
            choose(myGroups.value.find((x) => x.id === g), id)
          }}>
            {[null, ...myGroups.value].map((g) => (
              <optgroup key={g?.id || ''} label={g ? g.name : 'My mail'}>
                {boxFor(g).mailboxes.value.flatMap((m) => {
                  const n = m.role === 'drafts' ? m.totalEmails : m.unreadEmails
                  const row = <option key={m.id} value={(g?.id || '') + ' ' + m.id}>{(g && m.role === 'inbox' ? g.name : label(m)) + (n > 0 ? ` (${n})` : '')}</option>
                  // Starred sits under the person's own Inbox, as in the sidebar.
                  return !g && m.role === 'inbox' ? [row, <option key={STARRED} value={' ' + STARRED}>Starred</option>] : [row]
                })}
              </optgroup>
            ))}
          </select>
          <Button kind="primary" icon={PenSquare} onClick={() => startCompose()}>Compose</Button>
        </div>
        <div class="mail-search">
          <Search size={15} />
          <input class="input" type="search" placeholder={group ? 'Search ' + group.name : 'Search mail'} value={typed} onInput={(e) => setTyped(e.target.value)} />
        </div>
        <div class="mail-rows">
          {words && elsewhere.length > 0 && (
            <div class="mail-else">
              <span class="muted">Also found in</span>
              {elsewhere.map((x) => <Button key={x.group.id} class="btn-ghost" icon={Users} onClick={() => choose(x.group, null, search)}>{x.group.name} ({x.n})</Button>)}
            </div>
          )}
          {rows.length === 0 && list && (words
            ? <Empty icon={Search} title="No results" text={elsewhere.length ? '' : 'Try different words.'} />
            : current === STARRED ? <Empty icon={Star} title="Nothing starred" text="Star a conversation to find it here." />
            : <Empty icon={folderIcon[folder?.role] || (group ? Users : Folder)} title={folder?.role === 'inbox' ? 'Nothing here' : `${folder ? label(folder) : 'This folder'} is empty`} text={folder?.role === 'inbox' ? (group ? `Mail to ${group.email} arrives here.` : "You're all caught up.") : emptyText[folder?.role] || ''} />)}
          {rows.map((e) => {
            const count = box.threads.value[e.threadId]?.length || 1
            const who = sentView ? 'To: ' + ((e.to || []).map(person).join(', ') || '(nobody)') : person(e.from?.[0])
            return (
              <button key={e.id} class={cx('mrow', !e.keywords?.$seen && 'unread', openId === e.threadId && 'on')} onClick={() => open(e)}>
                <div class="top">
                  <span class="who ellipsis">{who}{count > 1 && <span class="muted" style={{ fontWeight: 400 }}> {count}</span>}</span>
                  <span class="marks">
                    {e.keywords?.[undeliveredMark] && <span class="dl-mark" title="Not delivered" aria-label="Not delivered"><MailX size={13} /></span>}
                    {e.keywords?.$answered && group && <CornerUpLeft size={13} />}
                    {e.keywords?.$flagged && <Star size={13} class="star" fill="currentColor" aria-label="Starred" />}
                    {e.hasAttachment && <Paperclip size={13} />}
                  </span>
                  <span class="date">{when(new Date(e.receivedAt).getTime())}</span>
                </div>
                <div class="subj ellipsis">{topic(e.subject)}</div>
                <div class="prev ellipsis">{e.preview}</div>
              </button>
            )
          })}
          {list && list.ids.length < list.total && <div class="more-row"><Button onClick={() => box.loadList(current, { search: words, more: true })}>Load more</Button></div>}
        </div>
      </section>

      <section class="mail-read" aria-label="Conversation">
        {!openId || !last ? (
          <Empty icon={MailOpen} title={openId ? '' : 'Select a conversation'} text={openId ? '' : group && !writer ? `You can read mail sent to ${group.name}. Only its members can reply.` : 'Press c to write, j and k to move through the list, ? for all shortcuts.'} />
        ) : (
          <>
            <div class="read-bar">
              <IconButton icon={ArrowLeft} label="Back to list" class="only-narrow" onClick={() => setOpenId(null)} />
              {writer && <IconButton icon={Reply} label="Reply (r)" onClick={() => startCompose(draftFor('reply', last, box))} />}
              {writer && <IconButton icon={ReplyAll} label="Reply all" onClick={() => startCompose(draftFor('all', last, box))} />}
              <IconButton icon={Forward} label="Forward" onClick={() => startCompose(draftFor('forward', last, box, said))} />
              {writer && <span class="sep" style={{ width: 1, height: 20, background: 'var(--line)', margin: '0 6px' }} />}
              {writer && <IconButton icon={Archive} label="Archive (e)" onClick={() => fileAway('archive', 'Archive')} />}
              {writer && <IconButton icon={Trash2} label={folder?.role === 'trash' ? 'Delete for ever' : 'Delete (#)'} onClick={remove} />}
              {writer && <IconButton icon={Star} label={starred ? 'Unstar' : 'Star'} active={starred} onClick={() => box.setKeyword(said.map((e) => e.id), '$flagged', !starred)} />}
              {/* A group's read state is shared; only those who answer its mail change it back. */}
              {writer && <IconButton icon={MailIcon} label="Mark unread" onClick={() => { box.markUnread(said.map((e) => e.id)); setOpenId(null) }} />}
              <span class="grow" />
              {writer && <Menu align="right" trigger={<Button class="btn-ghost" icon={Folder}>Move</Button>} items={box.mailboxes.value.filter((m) => m.id !== current).map((m) => ({
                label: label(m), icon: folderIcon[m.role] || Folder, onSelect: () => moveHere(m.id, `Moved to ${label(m)}.`),
              }))} />}
            </div>
            <div class="read-scroll" key={openId}>
              <h1>{topic(said[0].subject)}</h1>
              {group && <Activity thread={said} />}
              {thread.map((e) => {
                if (e.keywords?.$draft) {
                  return (
                    <button key={e.id} class="msg-draft" onClick={() => resume(e)}>
                      <FileEdit size={15} /><span class="dl-state">Draft</span><span class="ellipsis muted">{e.preview || 'Continue writing'}</span>
                    </button>
                  )
                }
                const isOpen = expanded[e.id] ?? (e === last || unreadAtOpen.has(e.id))
                return <Message key={e.id} email={e} group={group} delivery={deliveries[e.id]} open={isOpen} onToggle={() => setExpanded({ ...expanded, [e.id]: !isOpen })} />
              })}
              <div class="row" style={{ marginTop: 6 }}>
                {writer && <Button icon={Reply} onClick={() => startCompose(draftFor('reply', last, box))}>{group ? 'Reply as ' + group.name : 'Reply'}</Button>}
                <Button icon={Forward} onClick={() => startCompose(draftFor('forward', last, box, said))}>Forward</Button>
              </div>
            </div>
          </>
        )}
      </section>
      {compose && <Compose key={compose.n} init={compose} onClose={() => setCompose(null)} onFail={startCompose} />}
      {settings && <GroupSettings id={settings} onClose={() => setSettings(null)} />}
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

// prewarm draws the mail screen and a message once, off the page and out
// of sight, while the browser is idle, so the first real open (Mail from
// Home, a search result) runs on compiled code and warm style caches: cold,
// Enter on a mail result took 260 to 840 ms to the body on the demo, warm
// about 50. Effects never run (the copy is gone before the next frame); the
// layout effects that do find no conversation open, and the message is one
// without files, so nothing is fetched or marked.
export function prewarm() {
  if (path.value.startsWith('/mail')) return
  const off = document.createElement('div')
  off.style.cssText = 'position:fixed;left:-20000px;top:0;width:1200px;height:800px;visibility:hidden;contain:strict'
  document.body.append(off)
  const e = Object.values(own.emails.value).find((x) => x.bodyValues && !x.hasAttachment && !isLocal(x.id))
  render(<><Mail />{e && <Message email={e} open group={null} />}</>, off)
  off.offsetHeight // style and layout now, not at the first real open
  render(null, off)
  off.remove()
}
