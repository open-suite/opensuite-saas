// The window for writing a message. Reading mail does not need it, so it is
// a chunk of its own, fetched as soon as the mail screen is up (or while the
// browser is idle) and kept out of the code every first visit downloads.
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Send, Paperclip, X, Bold, Italic, List, FolderOpen, Trash2, Minus, Maximize2, Minimize2, ExternalLink } from 'lucide-preact'
import { attachFile, pickFromFiles } from '../lib/files.js'
import { demoOutside, toast, user } from '../lib/store.js'
import { own, boxFor, myGroups, attachmentURL, splitAddrs, addrText } from '../lib/mail.js'
import { cx, bytes } from '../lib/util.js'
import { mailNodes } from '../lib/mail-html.js'
import { Avatar, Button, IconButton } from '../ui.jsx'
import { suggest } from '../lib/contacts.js'
import { useBack } from '../lib/router.js'
import { beforeUpdate } from '../lib/update.js'

// parseAddrs reads an address field. A name with no address is the one
// person in the address book it matches.
function parseAddrs(text) {
  const out = []
  for (const s of splitAddrs(text)) {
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

// lastToken: the address being typed, after the last comma or address.
const lastToken = (v) => v.slice(Math.max(v.lastIndexOf(','), v.lastIndexOf(';')) + 1).replace(/^.*@\S*\s+/, '')
// inField: the addresses already in a field, left out of the suggestions.
const inField = (v) => splitAddrs(v).map((s) => (s.match(/<([^>]+)>/)?.[1] || s).trim()).filter((s) => s.includes('@'))

// AddressField completes the address being typed, after any already there.
function AddressField({ id, value, onValue, autofocus }) {
  const [pick, setPick] = useState(0)
  const [shown, setShown] = useState(false)
  const typed = lastToken(value).trim()
  const options = shown && typed && !typed.includes('<') ? suggest(typed, inField(value)) : []
  const add = (a) => {
    const head = value.slice(0, value.length - lastToken(value).length).trimEnd()
    onValue((head ? head.replace(/[^,;]$/, '$&,') + ' ' : '') + addrText(a) + ', ')
    setPick(0)
  }
  return (
    <span class="addr-field">
      <input id={id} autofocus={autofocus} value={value} autocomplete="off" role="combobox" aria-expanded={options.length > 0}
        onInput={(e) => { onValue(e.target.value); setShown(true); setPick(0) }}
        onBlur={() => setShown(false)}
        onPaste={(e) => {
          // A pasted list of one address per line keeps its line breaks as
          // commas; the field itself would run the lines together.
          const t = e.clipboardData.getData('text')
          if (!/[\r\n]/.test(t)) return
          e.preventDefault()
          document.execCommand('insertText', false, t.trim().replace(/\s*[\r\n]+\s*/g, ', '))
        }}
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

// The mailboxes and synced external addresses a person may send from: their
// own, and the groups where they are a user or a group admin.
const senders = () => {
  const meName = user.value?.name || ''
  const out = [{ key: '', box: own, email: own.address(), name: meName, label: `${meName} <${own.address()}>` }]
  for (const sa of own.sendAs()) {
    const nm = sa.name || meName
    out.push({ key: `|${sa.email}`, box: own, email: sa.email, name: nm, label: `${nm} <${sa.email}>` })
  }
  for (const g of myGroups.value.filter((g) => g.role !== 'viewer')) {
    const b = boxFor(g)
    out.push({ key: g.id, box: b, email: g.email, name: g.name, label: `${g.name} <${g.email}>` })
    for (const sa of g.sendAs || []) {
      const nm = sa.name || g.name
      out.push({ key: `${g.id}|${sa.email}`, box: b, email: sa.email, name: nm, label: `${nm} <${sa.email}>` })
    }
  }
  return out
}

// loose reads an address field for a draft: what is not an address yet is
// kept as a name, so a half-typed field comes back as it was.
const loose = (text) => splitAddrs(text).map((s) => {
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
// whether or not the window is still wanted. One whose answer never came
// waits in the outbox (box.send) and the window stays closed.
//
// The window can be minimised to its title bar, made full screen, or popped
// out into a browser window of its own (popOut): the message is saved and
// that window resumes it from Drafts. popped: this is that window, which
// closes itself once the message is sent or saved.
// useKeyboardFit keeps the window's --vv-top and --vv-h at the part of the
// screen the keyboard leaves (the visual viewport). mail.css uses them on
// phones only, so compose, Send included, always sits above the keyboard.
function useKeyboardFit(root) {
  useLayoutEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const fit = () => {
      root.current?.style.setProperty('--vv-top', vv.offsetTop + 'px')
      root.current?.style.setProperty('--vv-h', vv.height + 'px')
    }
    fit()
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    return () => {
      vv.removeEventListener('resize', fit)
      vv.removeEventListener('scroll', fit)
    }
  }, [])
}

export function Compose({ init, onClose, onFail, popped = false }) {
  const [f, setF] = useState(init)
  const [size, setSize] = useState('normal') // normal | min | max
  const [leaving, setLeaving] = useState(false) // popping out: hidden until saved
  const [showCc, setShowCc] = useState(!!(init.cc || init.bcc))
  const body = useRef()
  const fileInput = useRef()
  const choices = senders()
  const sender = choices.find((c) => c.key === (f.from || '')) || choices[0]
  const from = sender.box
  // Carried-over attachments are used as they are in their own mailbox.
  const [files, setFiles] = useState(() => (init.box === from ? (init.attachments || []).map((a) => ({ ...a, source: { mail: a, box: init.box } })) : []))
  // d.id is the saved copy in d.box; d.shown the copy on screen (a local id
  // while its save is on the way, then the saved one's).
  const draft = useRef({ id: init.draftId || null, box: init.draftId ? init.box : null, shown: init.draftId || init.shownId ? [init.box, init.draftId || init.shownId] : null, chain: Promise.resolve(), dirty: false, timer: 0, over: false, html: '', text: '' })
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
  // on its way and replaces that copy. It resolves to the saved copy's id
  // (null if the save failed).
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
      return id
    }).catch((e) => {
      // Offline the text stays here and the offline bar says so already.
      if (e.status !== 0) toast(e.message, 'error')
      return null
    })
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
    // What it starts with may be a stranger's markup (a quote, a draft made
    // elsewhere), so it comes in as nodes built from an allow-list and is
    // never given to this page as HTML to parse.
    body.current.replaceChildren(mailNodes(init.html || ''))
    draft.current.html = body.current.innerHTML
    draft.current.text = body.current.innerText
    if (init.to) body.current.focus()
    if (init.box && init.box !== from) (init.attachments || []).forEach((a) => upload({ mail: a, box: init.box }, from))
    for (const file of init.files || []) upload({ file }, from).then(touch) // shared from another app
    // Switching to a new build of the app waits for it to be in Drafts; if a
    // dirty draft cannot be saved (offline), return false so applyUpdate stays put.
    const unhold = beforeUpdate(async () => {
      const wasDirty = draft.current.dirty
      const id = await keep()
      return !wasDirty || !!id
    })
    // A popped-out window closed by the browser: the last changes are saved,
    // and the browser asks first if they might not be yet.
    const leave = (e) => {
      if (draft.current.over || !draft.current.dirty) return
      keep()
      e.preventDefault()
    }
    if (popped) addEventListener('beforeunload', leave)
    // Replaced by another message or left with the screen: kept in Drafts.
    return () => {
      unhold()
      removeEventListener('beforeunload', leave)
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
  // A popped-out window stays open until what it asked the server is done.
  const shut = (work) => (popped ? work.finally(() => window.close()) : work)
  const close = () => {
    shut(keep())
    draft.current.over = true
    onClose()
  }
  // Back and Escape close the window, keeping the message in Drafts. A
  // minimised one leaves them to the page under it, as does one on its way
  // to a window of its own (popOut closes it once its draft is saved).
  useBack(size !== 'min' && !popped && !leaving, close)
  const discard = () => {
    const d = draft.current
    clearTimeout(d.timer)
    d.over = true
    unshow()
    shut(d.chain.then(() => d.id && d.box.dropDraft(d.id)).catch(() => {}))
    onClose()
  }
  // popOut saves the message and opens it in a window of its own. The
  // window is opened at once (a browser lets a click open one, not a save
  // that follows it) and pointed at the draft once it is saved; should the
  // save fail, the message stays here.
  const popOut = () => {
    const w = window.open('', '', 'popup,width=720,height=780')
    if (!w) return toast('Allow pop-ups for this site to open the message in its own window.', 'error')
    const d = draft.current
    d.dirty = true
    setLeaving(true)
    keep().then((id) => {
      const e = id && d.box.emails.value[id]
      if (!e) {
        w.close()
        setLeaving(false)
        return
      }
      const q = new URLSearchParams({ draft: id, thread: e.threadId })
      if (d.box.group) q.set('group', d.box.group.id)
      w.location.href = '/mail/compose?' + q
      d.over = true
      onClose()
    })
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
    const nextSender = senders().find((c) => c.key === next.from) || senders()[0]
    if (nextSender.box === from) return
    const again = files.map((a) => a.source)
    setFiles([])
    again.forEach((source) => upload(source, nextSender.box))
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
    const initGroup = String(init.from || '').split('|')[0]
    const answers = from.group && from.group.id === initGroup ? init.answers : undefined
    // A save still on its way lands first, so the copy it makes is the one
    // the sent message replaces (box.send waits for it, not the screen).
    const old = d.chain.then(() => (d.box === from ? d.id : null))
    unshow()
    onClose()
    from.send({ fromEmail: sender.email, fromName: sender.name, to, cc, bcc, subject: f.subject, html: `<div>${html}</div>`, text, attachments: files, inReplyTo: f.inReplyTo, references: f.references, answers, threadId: f.threadId, replaces: old })
      .then(({ queued }) => {
        if (d.id && d.box !== from) d.box.dropDraft(d.id).catch(() => {})
        // Offline, it waits in Sent and goes by itself once back online.
        toast(queued ? "You're offline. It will send when you're back online." : 'Sent')
        if (popped && !queued) window.close()
      })
      .catch((e) => {
        const kept = files.filter((a) => !a.uploading)
        toast(e.message, 'error')
        // Refused, so not sent. The text is kept in Drafts, should Mail have
        // been left meanwhile: the copy the server stored, else a new save
        // over the old draft.
        const saving = e.draft ? null : old.then((was) => from.saveDraft({ to: loose(f.to), cc: loose(f.cc), bcc: loose(f.bcc), subject: f.subject, html, text, attachments: kept, inReplyTo: f.inReplyTo, references: f.references, threadId: f.threadId }, { replaces: was }).saved).catch(() => null)
        onFail({ ...f, html, box: from, attachments: kept, draftId: e.draft || null, saving })
      })
  }
  const cmd = (c) => () => {
    body.current.focus()
    document.execCommand(c)
  }
  // Gmail's compose keys, with Ctrl or Cmd: Enter sends; Shift with C, B
  // or F goes to Cc, Bcc or From (showing them first); Shift with 7 or 8
  // makes a numbered or bulleted list. Bold, italic and underline (B, I, U)
  // are the browser's own in the message.
  const root = useRef()
  useKeyboardFit(root)
  const [goTo, setGoTo] = useState(null)
  useLayoutEffect(() => {
    if (!goTo) return
    root.current.querySelector(goTo)?.focus()
    setGoTo(null)
  }, [goTo])
  const onKey = (e) => {
    if (!e.metaKey && !e.ctrlKey) return
    if (e.key === 'Enter') {
      e.preventDefault()
      return submit()
    }
    if (!e.shiftKey || e.altKey) return
    const field = { KeyC: '#c-cc', KeyB: '#c-bcc', KeyF: choices.length > 1 && '#c-from' }[e.code]
    const list = { Digit7: 'insertOrderedList', Digit8: 'insertUnorderedList' }[e.code]
    if (field) {
      e.preventDefault()
      setShowCc(true)
      if (size === 'min') setSize('normal')
      setGoTo(field)
    } else if (list) {
      e.preventDefault()
      cmd(list)()
    }
  }
  const title = f.subject || 'New message'
  useLayoutEffect(() => {
    if (popped) document.title = title
  }, [title])
  const min = size === 'min'
  // The title bar of a minimised window restores it; of an open one, minimises it.
  const toggleMin = () => setSize(min ? 'normal' : 'min')
  // A click on one of the bar's buttons is the button's. Asked of the
  // event's path, not of its target: the button's redraw (Full screen swaps
  // its icon) runs before the click reaches the bar and takes the target
  // off the page.
  const onBar = (e) => !popped && !e.composedPath().some((n) => n.tagName === 'BUTTON') && toggleMin()
  return (
    <>
      {size === 'max' && !leaving && <div class="compose-scrim" onClick={() => setSize('normal')} />}
      <div ref={root} class={cx('compose', min && 'compose-min', size === 'max' && 'compose-max', popped && 'compose-popped', leaving && 'compose-leaving')} role="dialog" aria-label={title} onKeyDown={onKey}>
        <header onClick={onBar}>
          <span class="grow ellipsis">{title}</span>
          {!popped && <IconButton icon={Minus} label={min ? 'Restore' : 'Minimise'} onClick={toggleMin} />}
          {!popped && !min && <IconButton icon={size === 'max' ? Minimize2 : Maximize2} label={size === 'max' ? 'Exit full screen' : 'Full screen'} class="compose-wide" onClick={() => setSize(size === 'max' ? 'normal' : 'max')} />}
          {!popped && !min && <IconButton icon={ExternalLink} label="Open in a new window" class="compose-wide" onClick={popOut} />}
          <IconButton icon={X} label="Save and close" onClick={close} />
        </header>
        {choices.length > 1 && (
          <div class="line">
            <label for="c-from">From</label>
            <select id="c-from" class="gr-from" value={sender.key} onChange={changeFrom}>
              {choices.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          </div>
        )}
        <div class="line">
          <label for="c-to">To</label>
          <AddressField id="c-to" autofocus={!init.to} value={f.to} onValue={setAddr('to')} />
          {!showCc && <button onClick={() => setShowCc(true)}>Cc Bcc</button>}
        </div>
        {demoOutside(inField([f.to, f.cc, f.bcc].join(','))) && <div class="demo-note mc-demo" role="status">The public demo sends mail only to Open Suite addresses, such as your colleagues here. Sign up for your own organisation to mail anyone.</div>}
        {showCc && <div class="line"><label for="c-cc">Cc</label><AddressField id="c-cc" value={f.cc} onValue={setAddr('cc')} /></div>}
        {showCc && <div class="line"><label for="c-bcc">Bcc</label><AddressField id="c-bcc" value={f.bcc} onValue={setAddr('bcc')} /></div>}
        <div class="line"><label for="c-subj">Subject</label><input id="c-subj" value={f.subject} onInput={set('subject')} /></div>
        <div class="compose-body" ref={body} contentEditable role="textbox" aria-multiline="true" aria-label="Message"
          onInput={() => {
            draft.current.html = body.current.innerHTML
            draft.current.text = body.current.innerText
            touch()
          }}
          onPaste={(e) => {
            const html = e.clipboardData?.getData('text/html')
            if (!html) return
            e.preventDefault()
            const frag = mailNodes(html)
            const sel = window.getSelection()
            if (sel && sel.rangeCount) {
              const range = sel.getRangeAt(0)
              range.deleteContents()
              range.insertNode(frag)
              range.collapse(false)
            } else {
              body.current.appendChild(frag)
            }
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
    </>
  )
}
