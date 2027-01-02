// The window for writing a message. Reading mail does not need it, so it is
// a chunk of its own, fetched as soon as the mail screen is up (or while the
// browser is idle) and kept out of the code every first visit downloads.
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Send, Paperclip, X, Bold, Italic, List, FolderOpen, Trash2, Minus, Maximize2, Minimize2, ExternalLink } from 'lucide-preact'
import { pickFromFiles } from '../lib/files.js'
import { demoOutside, toast, user } from '../lib/store.js'
import { own, boxFor, myGroups, splitAddrs, addrText } from '../lib/mail.js'
import { cx, bytes } from '../lib/util.js'
import { mailNodes } from '../lib/mail-html.js'
import { uploadKey } from '../lib/mail-drafts.js'
import { progressOf, underWay } from '../lib/progress.js'
import { Avatar, Bar, Button, IconButton } from '../ui.jsx'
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

// fieldsOf is what the window shows for a draft still on this device.
const fieldsOf = ({ from, to, cc, bcc, ...m }) => {
  const line = (l) => (l || []).map(addrText).filter(Boolean).join(', ')
  return { ...m, from: from || '', to: line(to), cc: line(cc), bcc: line(bcc) }
}

// Compose writes a message. The message is a draft of the mailbox it goes from
// (box.drafts, lib/mail-drafts.js), which keeps it on the device and in
// Drafts while it is written: on the device a moment after each change, in
// Drafts two seconds after, and at once when the window is closed, when the
// app goes to the background, and when another message or another screen
// takes its place. init: the fields, plus attachments carried over from a
// message in box (a forward, a draft), draftId when it takes up a draft from
// the server (email: that message; again: turns a newer one into an init),
// or draft, one of box.drafts, to go on with (the other fields then come from
// it). A send the server refused comes back that way. One whose answer never
// came waits in the outbox (box.send) and the window stays closed.
//
// The window can be minimised to its title bar, made full screen, or popped
// out into a browser window of its own (popOut): the message is saved and
// that window resumes it from Drafts. popped: this is that window, which
// closes itself once the message is sent or saved.
// useKeyboardFit keeps the window's --vv-top and --vv-h at the part of the
// screen the keyboard leaves (the visual viewport). mail.css uses them on
// phones and touch screens, so compose, Send included, sits above the keyboard.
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

// Uploading is how far an attachment's upload is, in its chip: a component
// of its own, so the window is not drawn again as it moves.
function Uploading({ f }) {
  const part = progressOf({ from: uploadKey(f.fid) })
  return <span class="muted">{part === null ? 'Uploading' : Math.floor(part * 100) + '%'}<Bar part={part} label={'Uploading ' + f.name} /></span>
}

export function Compose({ init, onClose, onFail, popped = false }) {
  const [f, setF] = useState(() => (init.draft ? fieldsOf(init.draft.m) : init))
  const [size, setSize] = useState('normal') // normal | min | max
  const [leaving, setLeaving] = useState(false) // popping out: hidden until saved
  const [showCc, setShowCc] = useState(!!(f.cc || f.bcc))
  const body = useRef()
  const fileInput = useRef()
  const choices = senders()
  const sender = choices.find((c) => c.key === (f.from || '')) || choices[0]
  const from = sender.box
  // draft: the message in box.drafts. Files carried over are used as they
  // are in their own mailbox; for another they are sent over (below).
  const [draft, setDraft] = useState(() => init.draft || from.drafts.open({ id: init.draftId, email: init.email, files: init.box === from ? (init.attachments || []).map((a) => ({ ...a, source: { mail: a, group: from.group?.id } })) : [] }))
  const files = draft.files.value
  // t: what is written and not yet handed to the draft; over: this window is
  // done with the message.
  const t = useRef({ html: '', text: '', dirty: false, note: 0, save: 0, over: false })
  const answersIn = useRef(String(f.from || '').split('|')[0]) // the group a reply was started in
  const now = useRef()
  now.current = { f, from, draft }

  // stow hands the message as it is now to the draft, which puts it on the
  // device; keep also saves it in Drafts. keep resolves to the saved copy's
  // id (null while the server does not have it).
  const stow = (always = false) => {
    clearTimeout(t.current.note)
    if (!t.current.dirty && !always) return
    t.current.dirty = false
    const { f, from, draft } = now.current
    from.drafts.change(draft, { from: f.from, to: loose(f.to), cc: loose(f.cc), bcc: loose(f.bcc), subject: f.subject, html: t.current.html, text: t.current.text, inReplyTo: f.inReplyTo, references: f.references, threadId: f.threadId, answers: f.answers })
  }
  const keep = () => {
    clearTimeout(t.current.save)
    stow()
    return now.current.from.drafts.save(now.current.draft)
  }
  const touch = () => {
    const c = t.current
    c.dirty = true
    clearTimeout(c.note)
    c.note = setTimeout(stow, 300)
    clearTimeout(c.save)
    c.save = setTimeout(keep, 2000)
  }
  const unsaved = () => t.current.dirty || now.current.draft.rev !== now.current.draft.saved
  // leave is the window's end; the draft goes on without it. It resolves
  // once the server has it or could not be reached.
  const leave = () => {
    clearTimeout(t.current.save)
    stow()
    t.current.over = true
    return now.current.from.drafts.close(now.current.draft)
  }
  const fill = (html) => {
    body.current.replaceChildren(mailNodes(html || ''))
    t.current.html = body.current.innerHTML
    t.current.text = body.current.innerText
  }

  // Before the first paint, so the window opens with its text (a reply's
  // quote, a resumed draft) rather than blank for a frame.
  useLayoutEffect(() => {
    from.drafts.reopen(draft)
    // What it starts with may be a stranger's markup (a quote, a draft made
    // elsewhere), so it comes in as nodes built from an allow-list and is
    // never given to this page as HTML to parse.
    fill(f.html)
    if (f.to) body.current.focus()
    if (init.box && init.box !== from && !init.draft) (init.attachments || []).forEach((a) => add({ mail: a, group: init.box.group?.id }))
    // Shared from another app, which has let go of it: a draft from the start.
    if (init.files) {
      touch()
      attach(init.files)
    }
    // The device's copy of a draft opens at once; should another device have
    // written a newer one, that takes its place while nothing is typed here.
    if (init.draftId) {
      from.drafts.latest(draft).then((email) => {
        if (!email || t.current.over) return
        if (unsaved()) return toast('This draft was also changed on another device. Both are in Drafts.')
        const next = init.again(email)
        from.drafts.renew(draft, email, next.attachments.map((a) => ({ ...a, source: { mail: a, group: from.group?.id } })))
        setF(next)
        setShowCc(!!(next.cc || next.bcc))
        fill(next.html)
      }).catch(() => {})
    }
    // Switching to a new build of the app waits for it to be in Drafts; if a
    // dirty draft cannot be saved (offline), return false so applyUpdate stays put.
    const unhold = beforeUpdate(async () => {
      const had = unsaved()
      const id = await keep()
      return !had || !!id
    })
    // A phone may end an app in the background without another word.
    const away = () => document.visibilityState === 'hidden' && !t.current.over && unsaved() && keep()
    document.addEventListener('visibilitychange', away)
    addEventListener('pagehide', away)
    // A popped-out window closed by the browser: the last changes are saved,
    // and the browser asks first if they might not be yet.
    const closing = (e) => {
      if (t.current.over || !unsaved()) return
      keep()
      e.preventDefault()
    }
    if (popped) addEventListener('beforeunload', closing)
    // Replaced by another message or left with the screen: kept in Drafts.
    return () => {
      unhold()
      document.removeEventListener('visibilitychange', away)
      removeEventListener('pagehide', away)
      removeEventListener('beforeunload', closing)
      if (t.current.over) return
      const had = unsaved()
      leave()
      if (had) toast('Your unsent message is in Drafts.')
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
    shut(leave())
    onClose()
  }
  // Back and Escape close the window, keeping the message in Drafts. A
  // minimised one leaves them to the page under it, as does one on its way
  // to a window of its own (popOut closes it once its draft is saved).
  useBack(size !== 'min' && !popped && !leaving, close)
  const discard = () => {
    clearTimeout(t.current.note)
    clearTimeout(t.current.save)
    t.current.over = true
    shut(Promise.resolve(from.drafts.discard(draft)))
    onClose()
  }
  // popOut saves the message and opens it in a window of its own. The
  // window is opened at once (a browser lets a click open one, not a save
  // that follows it) and pointed at the draft once it is saved; should the
  // save fail, the message stays here.
  const popOut = () => {
    const w = window.open('', '', 'popup,width=720,height=780')
    if (!w) return toast('Allow pop-ups for this site to open the message in its own window.', 'error')
    t.current.dirty = true
    setLeaving(true)
    keep().then((id) => {
      const e = id && from.emails.value[id]
      if (!e) {
        w.close()
        setLeaving(false)
        return
      }
      const q = new URLSearchParams({ draft: id, thread: e.threadId })
      if (from.group) q.set('group', from.group.id)
      w.location.href = '/mail/compose?' + q
      leave()
      onClose()
    })
  }
  // Attachments live in the mailbox the message is sent from; each keeps
  // where it came from, so it can follow a change of sender.
  const add = (source) => {
    // With what is written so far: the draft is saved as each file is up.
    stow(true)
    return from.drafts.attach(draft, source)
  }
  const attach = (list) => [...list].forEach((file) => add({ file }))
  const attachFromFiles = async () => {
    const node = await pickFromFiles({ title: 'Attach from Files', action: 'Attach' })
    if (node) add({ node: { id: node.id, name: node.name, size: node.size, mime: node.mime } })
  }
  const changeFrom = (e) => {
    const next = { ...f, from: e.target.value }
    setF(next)
    const nextSender = senders().find((c) => c.key === next.from) || senders()[0]
    if (nextSender.box === from) return touch()
    // To another mailbox: a draft of that one, and this one's is no more.
    const d = nextSender.box.drafts.open()
    now.current = { f: next, from: nextSender.box, draft: d }
    setDraft(d)
    stow(true)
    // A file without a source is from before a restart: it is in this mailbox.
    draft.files.value.forEach((a) => nextSender.box.drafts.attach(d, a.source || { mail: a, group: from.group?.id }))
    from.drafts.discard(draft)
    touch()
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
    if (files.some((x) => x.state === 'waiting')) return toast("Not every attachment is uploaded. They go by themselves once there is a connection; then send.", 'error')
    if (files.some((x) => x.state)) return toast('Wait for attachments to finish uploading.', 'error')
    // The window closes at once and the message shows as being sent; if the
    // server refuses it, the window comes back as it was, with the reason.
    t.current.html = body.current.innerHTML
    t.current.text = body.current.innerText
    stow(true)
    clearTimeout(t.current.save)
    t.current.over = true
    const { html, text } = t.current
    // Only a reply sent from the group it came to marks who answered it.
    const answers = from.group && from.group.id === answersIn.current ? f.answers : undefined
    onClose()
    underWay(from.send({ draft, fromEmail: sender.email, fromName: sender.name, to, cc, bcc, subject: f.subject, html: `<div>${html}</div>`, text, attachments: files, inReplyTo: f.inReplyTo, references: f.references, answers, threadId: f.threadId }), 'Sending', true)
      .then(({ queued }) => {
        // Offline, it waits in Sent and goes by itself once back online.
        toast(queued ? "You're offline. It will send when you're back online." : 'Sent')
        if (popped && !queued) window.close()
      })
      .catch((e) => {
        // Refused, so not sent: a draft again, here and in Drafts.
        toast(e.message, 'error')
        onFail({ draft: e.draft || draft, box: from })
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
          {(draft.state.value === 'held' || draft.state.value === 'refused') && <span class="compose-held" role="status">Saved on this device</span>}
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
            t.current.html = body.current.innerHTML
            t.current.text = body.current.innerText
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
            t.current.html = body.current.innerHTML
            t.current.text = body.current.innerText
            touch()
          }}
          onDrop={(e) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); attach(e.dataTransfer.files) } }} />
        {files.length > 0 && (
          <div class="atts" style={{ paddingTop: 10 }}>
            {files.map((a) => (
              <span class={cx('att', a.state === 'waiting' && 'att-waiting')} key={a.fid}>
                <Paperclip size={14} /><span class="ellipsis">{a.name}</span>{a.state === 'uploading' ? <Uploading f={a} /> : <span class="muted">{a.state ? 'Not uploaded yet' : bytes(a.size)}</span>}
                {a.state === 'waiting' && <button class="att-retry" onClick={() => from.drafts.retry(draft)}>Retry</button>}
                <button class="x" aria-label="Remove" onClick={() => { from.drafts.detach(draft, a); touch() }}><X size={14} /></button>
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
