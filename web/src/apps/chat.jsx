import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  Plus, Paperclip, FolderOpen, SendHorizontal, Video, MoreHorizontal, UserPlus, LogOut, MessageSquare, ArrowLeft, FileDown, Bell, BellOff,
  SmilePlus, MessageSquareText, Pencil, Trash2, X,
} from 'lucide-preact'
import { pickFromFiles, fetchFile, contentUrl } from '../lib/files.js'
import { during, underWay, waits, forgetWait } from '../lib/progress.js'
import './chat.css'
import { signal } from '@preact/signals'
import { boot, people, peopleByMx, user, toast, meetings } from '../lib/store.js'
import { parts, query, navigate, up, useBack } from '../lib/router.js'
import {
  rooms, chatReady, roomTitle, directPeer, nameOf, sendText, sendMessage, retry, uploaded, markRead, sendTyping, loadOlder,
  createRoom, inviteTo, leaveRoom, mediaUrl, mediaKey, shown, isDraft, directRoom, draftRoom, muted, setMuted,
  react, editMessage, deleteMessage, loadThread, fetchEvent,
} from '../lib/matrix.js'
import { layout, listNames, meetCodeIn, shotBox, tileBox, lineOf, pastedFiles, keepsEnd, MEET_NOTE } from '../lib/chat-view.js'
import { drafts, draftKey, setDraftText, addFiles, removeFile, takeDraft } from '../lib/chat-drafts.js'
import { editOf, reactionGroups, threadOf, lastMine } from '../lib/chat-rel.js'
import { QUICK, findEmoji, recentEmoji, noteEmoji } from '../lib/emoji.js'
import { newMeeting, meetLink } from '../lib/docs.js'
import { openPreview } from '../lib/pdf.js'
import { cx, clock, dayLabel, bytes, when, saveUrl } from '../lib/util.js'
import { Avatar, Bar, Button, Empty, Field, IconButton, Loading, Menu, Modal, Wait, keepFocus } from '../ui.jsx'
import { PushPrompt } from './push-prompt.jsx'

export const roomPath = (id) => '/chat/' + encodeURIComponent(id)
const threadPath = (roomId, root) => roomPath(roomId) + '?thread=' + encodeURIComponent(root)

// lastChat is the conversation open when Chat was left, so the rail brings
// the person back to it.
export const lastChat = signal(null)
// The message being edited in place, and the one waiting to be confirmed
// for deletion ({ roomId, e }).
const editing = signal(null)
const deleting = signal(null)
// On a touch screen, the message whose actions are showing.
const tapped = signal(null)

const inRoom = (room) => Object.keys(room.members || {}).filter((m) => room.members[m].in)
const sent = (e) => !e.pending && !e.failed && !!e.id?.startsWith('$')

// A room with nobody else in it and nothing said is not worth a row: it is
// what the sync shows of a new direct conversation before its invite lands.
export const listed = (r, me) => r.name || r.timeline.some((e) => e.kind !== 'note') || inRoom(r).some((m) => m !== me)

function preview(room) {
  const last = [...room.timeline].reverse().find((e) => e.kind !== 'note' && e.kind !== 'gone')
  if (!last) return 'No messages yet'
  const who = last.sender === boot.value.chat.userId ? 'You: ' : ''
  return who + lineOf({ ...last, body: editOf(room, last)?.body ?? last.body })
}

// Shot draws a picture from the device when it can (the sender's own copy,
// or one already read), and holds its final size while it loads. Among
// others in its message it is a tile.
function Shot({ f, tile, onOpen }) {
  const [src, setSrc] = useState(() => f.local || shown.get(f.url + ':t') || null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (src || !f.url) return
    let live = true
    setFailed(false)
    mediaUrl(f.url, true).then((u) => live && setSrc(u)).catch(() => live && setFailed(true))
    return () => (live = false)
  }, [f.url, attempt])
  const box = tile ? tileBox(f.w, f.h) : shotBox(f.w, f.h)
  const cls = cx('shot', tile && 'ch-tile')
  if (!src) {
    return (
      <div class={cls + ' shot-wait'} role={failed ? undefined : 'img'} aria-label={f.name} style={box || { width: 240, height: 180 }}>
        {failed ? <><span>Not loaded</span><button type="button" class="wait-do" aria-label={'Retry ' + f.name} onClick={() => setAttempt((n) => n + 1)}>Retry</button></> : <Loading doing="" name={f.name} />}
      </div>
    )
  }
  return <img class={cls} src={src} alt={f.name} style={box} onClick={onOpen} />
}

// viewPics opens a message's pictures in the viewer, at the one clicked. One
// that is not on the device yet downloads there, and shows how far it is (a
// browser tab could only be opened before that, and would stay blank).
function viewPics(pics, at) {
  openPreview({
    at,
    list: pics.map((f) => ({
      item: { name: f.name, mime: f.type || 'image/jpeg', size: f.size },
      src: f.local || shown.get(f.url) || mediaKey(f.url),
      load: () => mediaUrl(f.url, false, f.size),
      save: { key: saveKey(f), run: () => saveFile(f) },
    })),
  })
}

// Files: what a message carries, pictures first, and how far they are while
// they upload (drawn over them, so nothing moves when it is done).
function Files({ e }) {
  const pics = e.files.filter((f) => f.kind === 'image')
  const rest = e.files.filter((f) => f.kind !== 'image')
  const part = e.pending && !e.failed ? uploaded.value[e.txn] : undefined
  return (
    <div class="ch-files">
      {pics.length > 0 && <div class="ch-pics">{pics.map((f, i) => <Shot key={i} f={f} tile={pics.length > 1} onOpen={() => viewPics(pics, i)} />)}</div>}
      {rest.map((f, i) => (
        <span key={i} class="ch-file">
          <button class="att" style={{ marginTop: 4, background: 'transparent' }} onClick={() => saveFile(f)}>
            <FileDown size={15} /><span class="ellipsis">{f.name}</span>{f.size > 0 && <span class="muted">{bytes(f.size)}</span>}
          </button>
          <Wait k={saveKey(f)} class="ch-file-wait" />
        </span>
      ))}
      {part !== undefined && <div class="ch-up"><Bar part={part < 1 ? part : null} label="Sending" /></div>}
    </div>
  )
}

const saveKey = (f) => 'chat-dl:' + (f.local || f.url)
const saveFile = (f) =>
  during(saveKey(f), { doing: 'Downloading', name: f.name, from: f.url && mediaKey(f.url) }, async () =>
    saveUrl(f.local || (await mediaUrl(f.url, false, f.size)), f.name))

function Text({ body, edited }) {
  // Links to our own meetings and documents open inside the app.
  const bits = body.split(/(https?:\/\/[^\s]+)/g)
  return (
    <div class="text">
      {bits.map((b, i) => {
        if (!/^https?:\/\//.test(b)) return b
        const own = b.startsWith(location.origin + '/')
        return own ? <a key={i} href={b.slice(location.origin.length)}>{b}</a> : <a key={i} href={b} target="_blank" rel="noopener noreferrer">{b}</a>
      })}
      {edited && <span class="ch-edited"> (edited)</span>}
    </div>
  )
}

const toggleReaction = (roomId, id, key) => {
  noteEmoji(key)
  react(roomId, id, key).catch(() => toast("Your reaction couldn't be saved. Try again.", 'error'))
}

// EmojiPicker: a small searchable panel, placed on the window beside the
// button that opened it (a scrolling timeline would clip it otherwise).
function EmojiPicker({ anchor, onPick, onClose }) {
  const ref = useRef()
  const input = useRef()
  const [q, setQ] = useState('')
  useBack(true, onClose)
  useEffect(() => {
    const off = (e) => !ref.current?.contains(e.target) && !anchor.contains(e.target) && onClose()
    addEventListener('pointerdown', off, true)
    return () => removeEventListener('pointerdown', off, true)
  }, [])
  useLayoutEffect(() => {
    const at = anchor.getBoundingClientRect()
    const el = ref.current
    el.style.left = `${Math.max(8, Math.min(at.right - el.offsetWidth, innerWidth - 8 - el.offsetWidth))}px`
    el.style.top = `${at.top - 6 - el.offsetHeight >= 8 ? at.top - 6 - el.offsetHeight : Math.min(at.bottom + 6, innerHeight - 8 - el.offsetHeight)}px`
    input.current.focus()
  }, [])
  const found = findEmoji(q)
  const recent = q ? [] : recentEmoji()
  return (
    <div class="ch-emoji" ref={ref} role="dialog" aria-label="Pick an emoji">
      <input ref={input} class="input" placeholder="Search emoji" value={q} onInput={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && found[0]) { e.preventDefault(); onPick(found[0].char) } }} />
      <div class="ch-emoji-grid">
        {recent.length > 0 && <div class="ch-emoji-head">Recent</div>}
        {recent.map((c) => <button key={'r' + c} type="button" onClick={() => onPick(c)}>{c}</button>)}
        {recent.length > 0 && <div class="ch-emoji-head">All</div>}
        {found.map((e) => <button key={e.char} type="button" title={e.words.split(' ')[0]} onClick={() => onPick(e.char)}>{e.char}</button>)}
        {found.length === 0 && <div class="ch-emoji-head">No emoji match “{q}”</div>}
      </div>
    </div>
  )
}

function EmojiButton({ onPick, class: cls }) {
  const [open, setOpen] = useState(false)
  const btn = useRef()
  return (
    <span ref={btn} class={cx('ch-emoji-btn', cls)}>
      <IconButton icon={SmilePlus} label="Add reaction" size={16} onClick={() => setOpen(!open)} />
      {open && <EmojiPicker anchor={btn.current} onClose={() => setOpen(false)} onPick={(c) => { setOpen(false); onPick(c) }} />}
    </span>
  )
}

function Reactions({ room, e }) {
  const me = boot.value.chat.userId
  const groups = reactionGroups(room, e.id, me)
  if (!groups.length) return null
  return (
    <div class="ch-reacts">
      {groups.map((g) => {
        const names = listNames(g.senders.map((s) => (s === me ? 'You' : nameOf(s, room))))
        return (
          <button key={g.key} type="button" class={cx('ch-react', g.mine && 'mine')} aria-pressed={g.mine} title={`${names} reacted with ${g.key}`}
            onMouseDown={keepFocus} onClick={() => toggleReaction(room.id, e.id, g.key)}>
            <span class="k">{g.key}</span><span class="n">{g.senders.length}</span>
          </button>
        )
      })}
      <EmojiButton class="ch-react-add" onPick={(k) => toggleReaction(room.id, e.id, k)} />
    </div>
  )
}

// Actions: what can be done with a message, shown on hover (on a touch
// screen, when it is tapped). Only one's own messages are edited or deleted.
function Actions({ room, e, inThread }) {
  const mine = e.sender === boot.value.chat.userId
  return (
    <div class="ch-actions" onMouseDown={keepFocus}>
      {QUICK.map((k) => <button key={k} type="button" class="icon-btn ch-quick" title={'React with ' + k} aria-label={'React with ' + k} onClick={() => toggleReaction(room.id, e.id, k)}>{k}</button>)}
      <EmojiButton onPick={(k) => toggleReaction(room.id, e.id, k)} />
      {!inThread && <IconButton icon={MessageSquareText} label="Reply in thread" size={16} onClick={() => navigate(threadPath(room.id, e.id))} />}
      {mine && <IconButton icon={Pencil} label="Edit message" size={16} onClick={() => (editing.value = e.id)} />}
      {mine && <IconButton icon={Trash2} label="Delete message" size={16} onClick={() => (deleting.value = { roomId: room.id, e })} />}
    </div>
  )
}

// EditBox edits a message in place: Enter saves, Escape cancels, and an
// emptied message is offered for deletion (one with files just loses its text).
function EditBox({ room, e, body }) {
  const [text, setText] = useState(body)
  const ta = useRef()
  useLayoutEffect(() => {
    const el = ta.current
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  useLayoutEffect(() => {
    const el = ta.current
    el.style.height = 'auto'
    el.style.height = Math.min(240, el.scrollHeight) + 'px'
  }, [text])
  const cancel = () => (editing.value = null)
  const save = () => {
    const next = text.trim()
    editing.value = null
    if (!next && !e.files) deleting.value = { roomId: room.id, e }
    else if (next !== body) editMessage(room.id, e, next).catch(() => toast("Your edit couldn't be saved. Try again.", 'error'))
  }
  return (
    <div class="ch-edit">
      <textarea ref={ta} rows={1} value={text} aria-label="Edit message" onInput={(ev) => setText(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); save() }
          if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel() }
        }} />
      <div class="ch-edit-bar"><span class="muted">Escape to cancel · Enter to save</span><Button onClick={cancel}>Cancel</Button><Button kind="primary" onClick={save}>Save</Button></div>
    </div>
  )
}

// ThreadLink sits under a message that has replies and opens its thread.
function ThreadLink({ room, e, info }) {
  return (
    <a class="ch-thread-link" href={threadPath(room.id, e.id)}>
      {info.people.slice(0, 3).map((p) => <Avatar key={p} name={nameOf(p, room)} id={peopleByMx.value[p]?.id || p} size={20} />)}
      <b>{info.count} {info.count === 1 ? 'reply' : 'replies'}</b>
      {info.ts > 0 && <span class="muted">Last reply {when(info.ts)}</span>}
    </a>
  )
}

function Message({ room, e, first, inThread }) {
  const name = nameOf(e.sender, room)
  const edit = editOf(room, e)
  const body = edit?.body ?? e.body
  const info = !inThread && threadOf(room, e)
  const isEditing = editing.value === e.id
  const tap = (ev) => {
    if (!matchMedia('(hover: none)').matches || ev.target.closest('a, button, textarea, img')) return
    tapped.value = tapped.value === e.id ? null : e.id
  }
  if (e.kind === 'gone') {
    return (
      <div class="bubble-row first ch-gone">
        <div class="gutter" />
        <div class="grow">
          <div class="text muted">This message was deleted.</div>
          {info && <ThreadLink room={room} e={e} info={info} />}
        </div>
      </div>
    )
  }
  return (
    <div class={cx('bubble-row', first && 'first', e.pending && 'pending', e.failed && 'failed', isEditing && 'ch-editing', tapped.value === e.id && 'ch-sel')} onClick={tap}>
      <div class="gutter">{first ? <Avatar name={name} id={peopleByMx.value[e.sender]?.id || e.sender} size={34} /> : <time class="ch-at">{clock(e.ts)}</time>}</div>
      <div class="grow">
        {first && <div class="who"><b>{name}</b><time>{clock(e.ts)}</time></div>}
        {isEditing ? <EditBox room={room} e={e} body={body} /> : body && <Text body={body} edited={!!edit} />}
        {e.files && <Files e={e} />}
        {e.failed && (
          <div class="muted" style={{ fontSize: 12 }}>
            Not sent. Check your connection. <button type="button" class="ch-link" onClick={() => retry(room.id, e)}>Try again</button> · <button type="button" class="ch-link" onClick={() => deleteMessage(room.id, e)}>Remove</button>
          </div>
        )}
        <Reactions room={room} e={e} />
        {info && <ThreadLink room={room} e={e} info={info} />}
      </div>
      {sent(e) && !isEditing && <Actions room={room} e={e} inThread={inThread} />}
    </div>
  )
}

// useStick keeps a scrolling list at its end while the reader is there,
// however its content grows (a message, a reaction, an edit, a picture).
function useStick(ref, stick) {
  useEffect(() => {
    const el = ref.current
    const ro = new ResizeObserver(() => stick.current && (el.scrollTop = el.scrollHeight))
    ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [])
}

function Timeline({ room }) {
  const ref = useRef()
  const stick = useRef(true)
  const [older, setOlder] = useState(!!room.prev)
  const fetching = useRef(false)
  const olderKey = 'older:' + room.id
  useStick(ref, stick)

  useLayoutEffect(() => {
    const el = ref.current
    stick.current = keepsEnd(stick.current, room.timeline[room.timeline.length - 1], boot.value.chat.userId)
    if (stick.current) el.scrollTop = el.scrollHeight
  }, [room.timeline.length, room.id])

  useEffect(() => {
    stick.current = true
    setOlder(!!room.prev)
    ref.current.scrollTop = ref.current.scrollHeight
  }, [room.id])

  // Before the frame is painted, so an unread count never shows on a
  // conversation that is open.
  useLayoutEffect(() => {
    if (document.visibilityState === 'visible') markRead(room.id)
  }, [room.id, room.timeline.length])

  const onScroll = async () => {
    const el = ref.current
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    // After a failure only Retry asks again, not every scroll.
    if (el.scrollTop < 120 && older && !fetching.current && !waits.peek()[olderKey]) {
      fetching.current = true
      await during(olderKey, { doing: 'Loading earlier messages' }, async () => {
        const before = el.scrollHeight
        setOlder(await loadOlder(room.id))
        // Keep the reader's place while history is added above.
        await new Promise((r) => requestAnimationFrame(r))
        el.scrollTop += el.scrollHeight - before
      })
      fetching.current = false
    }
  }

  const out = []
  // Who invited whom is news in a group, not in a direct conversation.
  const events = room.name ? room.timeline : room.timeline.filter((e) => !e.by)
  for (const { e, newDay, first } of layout(events)) {
    // A message keeps its key from local echo to confirmed event (its
    // transaction id), so nothing in it is redrawn when the server answers.
    const key = e.txn || e.id
    if (newDay) out.push(<div class="day" key={'d' + key}>{dayLabel(e.ts)}</div>)
    if (e.kind === 'note') {
      out.push(<div class="note-row" key={key}>{e.by ? `${nameOf(e.by, room)} added ${nameOf(e.who, room)}` : `${nameOf(e.who, room)} ${e.body}`}</div>)
      continue
    }
    out.push(<Message key={key} room={room} e={e} first={first} />)
  }
  return (
    <div class="timeline" ref={ref} onScroll={onScroll}>
      {/* Over the top of it, so the messages do not move. */}
      <div class="ch-older"><Wait k={olderKey} /></div>
      <div class="ch-body">
        {room.timeline.length === 0 && <div class="note-row">This is the start of the conversation.</div>}
        {out}
      </div>
    </div>
  )
}

// Thread: a message and its replies, beside the conversation. Replies this
// device has not seen (an older thread) are fetched as it opens.
function Thread({ room, rootId }) {
  const ref = useRef()
  const stick = useRef(true)
  const [fetched, setFetched] = useState(null)
  const root = room.timeline.find((e) => e.id === rootId) || (fetched?.id === rootId ? fetched : null)
  const replies = room.threads?.[rootId] || []
  const close = () => up(roomPath(room.id))
  const threadKey = 'thread:' + rootId
  useStick(ref, stick)
  useEffect(() => {
    stick.current = true
    during(threadKey, { doing: 'Loading the thread' }, () => Promise.all([
      loadThread(room.id, rootId),
      !room.timeline.some((e) => e.id === rootId) && fetchEvent(room.id, rootId).then(setFetched),
    ]))
  }, [room.id, rootId])
  useLayoutEffect(() => {
    if (stick.current) ref.current.scrollTop = ref.current.scrollHeight
    if (document.visibilityState === 'visible') markRead(room.id)
  }, [replies.length])
  const count = threadOf(room, root || { id: rootId })?.count || 0
  return (
    <aside class="chat-thread" aria-label="Thread" {...dropsInto(draftKey(room.id, rootId))}>
      <div class="chat-head">
        <IconButton icon={ArrowLeft} label="Back" class="only-narrow" onClick={close} />
        <div class="grow" style={{ minWidth: 0 }}>
          <h2>Thread</h2>
          <div class="sub ellipsis">{roomTitle(room)}</div>
        </div>
        <IconButton icon={X} label="Close thread" class="ch-wide" onClick={close} />
      </div>
      <div class="timeline" ref={ref} onScroll={() => { const el = ref.current; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80 }}>
        <div class="ch-body">
          {root && <Message room={room} e={root} first inThread />}
          {count > 0 && <div class="day">{count} {count === 1 ? 'reply' : 'replies'}</div>}
          {layout(replies).map(({ e, first }) => <Message key={e.txn || e.id} room={room} e={e} first={first} inThread />)}
          {/* Only for what the device does not hold: otherwise it is a check behind. */}
          {(!root || replies.length < count) && <Wait k={threadKey} class="ch-thread-wait" />}
        </div>
      </div>
      <Composer room={room} thread={rootId} />
    </aside>
  )
}

// dropsInto lets files be dropped anywhere on a conversation or a thread;
// they wait in its box like any others.
const dropsInto = (key) => ({
  onDragOver: (e) => e.dataTransfer?.types.includes('Files') && e.preventDefault(),
  onDrop: (e) => {
    if (!e.dataTransfer?.files.length) return
    e.preventDefault()
    addFiles(key, e.dataTransfer.files)
  },
})

// Waiting: the files that go with the message being written.
function Waiting({ id, files }) {
  return (
    <div class="ch-wait" role="list" aria-label="Files to send">
      {files.map((f) => (
        <div key={f.id} role="listitem" class={cx('ch-wait-item', f.kind === 'image' && 'pic')} title={f.name}>
          {f.kind === 'image' ? <img src={f.local} alt={f.name} /> : <><FileDown size={15} /><span class="ellipsis">{f.name}</span><span class="muted">{bytes(f.size)}</span></>}
          <button type="button" class="ch-wait-x" aria-label={'Remove ' + f.name} onMouseDown={keepFocus} onClick={() => removeFile(id, f.id)}><X size={13} /></button>
        </div>
      ))}
    </div>
  )
}

// Composer writes a message: text, files, or both. However a file comes, it
// waits here until the message is sent.
function Composer({ room, thread }) {
  const key = draftKey(room.id, thread)
  const fetchKey = 'chat-attach:' + key
  const { text, files } = drafts.value[key] || { text: '', files: [] }
  const ta = useRef()
  const file = useRef()
  useEffect(() => {
    ta.current?.focus()
  }, [key])
  useLayoutEffect(() => {
    const el = ta.current
    el.style.height = 'auto'
    el.style.height = Math.min(180, el.scrollHeight) + 'px'
  }, [text])
  const submit = async () => {
    if (!text.trim() && !files.length) return
    const draft = takeDraft(key)
    // Only a picture added this very moment is still being measured.
    if (files.length) await Promise.all(files.map((f) => f.ready))
    const good = files.filter((f) => !f.bad)
    if (text.trim() || good.length) sendMessage(room.id, text.trim(), good, thread)
    draft.sent()
  }
  const attach = (list) => {
    addFiles(key, list)
    ta.current?.focus()
  }
  // A file from the drive goes into the conversation as a copy, so everyone
  // in it can open it whatever the original is shared with.
  const fromFiles = async () => {
    const node = await pickFromFiles({ title: 'Attach a file', action: 'Attach' })
    if (!node) return
    during(fetchKey, { doing: 'Attaching', name: node.name, from: contentUrl(node) }, async () => attach([await fetchFile(node)]))
  }
  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      submit()
    } else if (e.key === 'ArrowUp' && !text && !files.length) {
      // Up in an empty box edits one's last message, as in other chat apps.
      const last = lastMine(thread ? room.threads?.[thread] || [] : room.timeline, boot.value.chat.userId)
      if (last) {
        e.preventDefault()
        editing.value = last.id
      }
    }
  }
  return (
    <div class="composer">
      {files.length > 0 && <Waiting id={key} files={files} />}
      <Wait k={fetchKey} names class="ch-fetch" onClose={() => forgetWait(fetchKey)} />
      <textarea ref={ta} rows={1} placeholder={thread ? 'Reply…' : 'Message ' + roomTitle(room)} value={text}
        onInput={(e) => { setDraftText(key, e.target.value); sendTyping(room.id) }}
        onKeyDown={onKeyDown}
        onPaste={(e) => { const f = pastedFiles(e.clipboardData); if (f.length) { e.preventDefault(); attach(f) } }} />
      <IconButton icon={Paperclip} label="Attach a file" onClick={() => file.current.click()} />
      <IconButton icon={FolderOpen} label="Attach from Files" onClick={fromFiles} />
      <input ref={file} type="file" multiple hidden onChange={(e) => { attach([...e.target.files]); e.target.value = '' }} />
      <IconButton icon={SendHorizontal} label="Send" class={text.trim() || files.length ? 'on' : ''} onClick={submit} />
    </div>
  )
}

// Members: who is in a group, invited people included.
function Members({ room }) {
  const names = inRoom(room).map((m) => nameOf(m, room))
  return <div class="sub ellipsis" title={names.join(', ')}>{names.length} {names.length === 1 ? 'person' : 'people'} · {listNames(names)}</div>
}

function PeoplePicker({ title, action, exclude = [], withName, onClose, onDone }) {
  const [picked, setPicked] = useState([])
  const [name, setName] = useState('')
  const options = people.value.filter((p) => p.id !== user.value.id && p.status === 'active' && p.mx && !exclude.includes(p.mx))
  const toggle = (mx) => setPicked(picked.includes(mx) ? picked.filter((x) => x !== mx) : [...picked, mx])
  return (
    <Modal title={title} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!picked.length || (withName && !name.trim())} onClick={() => onDone(picked, name.trim())}>{action}</Button></>}>
      {withName && <Field label="Name"><input class="input" autofocus placeholder="e.g. Marketing" value={name} onInput={(e) => setName(e.target.value)} /></Field>}
      <Field label="People">
        <div class="pick">
          {options.length === 0 && <p class="muted">Everyone is already here.</p>}
          {options.map((p) => (
            <label key={p.id}>
              <input type="checkbox" checked={picked.includes(p.mx)} onChange={() => toggle(p.mx)} />
              <Avatar name={p.name} id={p.id} size={28} />
              <span class="grow ellipsis">{p.name}</span>
              <span class="muted ellipsis">{p.email}</span>
            </label>
          ))}
        </div>
      </Field>
    </Modal>
  )
}

function ConfirmDelete({ roomId, e }) {
  const close = () => (deleting.value = null)
  const go = () => {
    close()
    deleteMessage(roomId, e).catch(() => toast("The message couldn't be deleted. Try again.", 'error'))
  }
  return (
    <Modal title="Delete message?" onClose={close} footer={<><Button onClick={close}>Cancel</Button><Button kind="danger" onClick={go}>Delete</Button></>}>
      <p>It is removed for everyone in the conversation. This can't be undone.</p>
    </Modal>
  )
}

export function Chat() {
  const roomId = parts.value[1] ? decodeURIComponent(parts.value[1]) : null
  const threadId = new URLSearchParams(query.value).get('thread')
  const [dialog, setDialog] = useState(null)
  const me = boot.value.chat.userId
  const all = Object.values(rooms.value).filter((r) => listed(r, me)).sort((a, b) => b.ts - a.ts)
  // A person's address ('@…') opens their conversation, or a draft of one.
  const room = !roomId ? null : rooms.value[roomId] || (isDraft(roomId) && roomId !== me ? rooms.value[directRoom(roomId)] || draftRoom(roomId) : null)
  const thread = room && !room.draft && threadId
  const withDm = new Set(all.map(directPeer).filter(Boolean))
  const others = people.value.filter((p) => p.mx && p.mx !== me && p.status === 'active' && !withDm.has(p.mx))

  useEffect(() => {
    lastChat.value = roomId
    editing.value = null
    const onVis = () => document.visibilityState === 'visible' && roomId && markRead(roomId)
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [roomId])

  // Once a draft's room exists, the address becomes the room's.
  useEffect(() => {
    if (room && room.id !== roomId) navigate(roomPath(room.id), { replace: true })
  }, [roomId, room?.id])

  // Meet keeps one room per conversation (the newest posted by this button),
  // named the same for everyone in it.
  const startCall = () => {
    const posted = meetCodeIn(room.timeline, location.origin)
    const gone = posted && posted.sender === me && !meetings.value.some((m) => m.code === posted.code)
    const code = posted && !gone ? posted.code : newMeeting(room.name || listNames(inRoom(room).map((m) => nameOf(m, room)))).code
    sendText(room.id, MEET_NOTE + meetLink(code))
    navigate('/meet/' + code)
  }
  const leave = async () => {
    const id = room.id
    setDialog(null)
    // In place of the conversation, so Back does not return to it.
    navigate('/chat', { replace: true })
    try {
      await leaveRoom(id)
    } catch {
      toast("You couldn't leave the conversation. Try again.", 'error')
    }
  }

  if (!boot.value.chat.ready && !chatReady.value) {
    return <div class="page"><Empty icon={MessageSquare} title="Chat is being prepared" text="This takes a few seconds the first time." /></div>
  }

  return (
    <div class={cx('chat', room && 'open', thread && 'threaded')}>
      <aside class="chat-side">
        <header><h1>Chat</h1><IconButton icon={Plus} label="New group" onClick={() => setDialog('new')} /></header>
        <div class="scroll">
          <PushPrompt />
          {all.length > 0 && <h4>Conversations</h4>}
          {all.map((r) => {
            const peer = directPeer(r)
            const title = roomTitle(r)
            return (
              <a key={r.id} href={roomPath(r.id)} class={cx('conv', roomId === r.id && 'on', r.unread > 0 && 'unread')}>
                <Avatar name={title} id={peer ? peopleByMx.value[peer]?.id || peer : r.id} size={34} />
                <span class="t">
                  <div class="row" style={{ gap: 6 }}><span class="name ellipsis grow">{title}</span>{muted.value[r.id] && <BellOff size={13} class="muted" aria-label="Notifications off" />}<span class="muted" style={{ fontSize: 11.5 }}>{r.timeline.length ? when(r.ts) : ''}</span></div>
                  <div class="last ellipsis">{r.typing?.length ? 'typing…' : preview(r)}</div>
                </span>
                {r.unread > 0 && <span class="count">{r.unread}</span>}
              </a>
            )
          })}
          {others.length > 0 && <h4>People</h4>}
          {others.map((p) => (
            <a key={p.id} href={roomPath(p.mx)} class={cx('conv', roomId === p.mx && 'on')}>
              <Avatar name={p.name} id={p.id} size={34} />
              <span class="t"><div class="name ellipsis">{p.name}</div><div class="last ellipsis">{p.email}</div></span>
            </a>
          ))}
          {all.length === 0 && others.length === 0 && <Empty icon={MessageSquare} title="Just you so far" text="Add colleagues in Admin and they appear here, ready to message." />}
        </div>
      </aside>

      <section class="chat-main" {...(room && dropsInto(draftKey(room.id)))}>
        {!room ? (
          <Empty icon={MessageSquare} title="Pick a conversation" text="Choose a person or group on the left." />
        ) : (
          <>
            <div class="chat-head">
              <IconButton icon={ArrowLeft} label="Back" class="only-narrow" onClick={() => up('/chat')} />
              <Avatar name={roomTitle(room)} id={directPeer(room) ? peopleByMx.value[directPeer(room)]?.id || room.id : room.id} size={30} />
              <div class="grow" style={{ minWidth: 0 }}>
                <h2 class="ellipsis">{roomTitle(room)}</h2>
                {room.name && <Members room={room} />}
              </div>
              <Button icon={Video} onClick={startCall}>Meet</Button>
              {!room.draft && (
                <Menu align="right" trigger={<IconButton icon={MoreHorizontal} label="More" />} items={[
                  { label: 'Add people', icon: UserPlus, onSelect: () => setDialog('invite') },
                  muted.value[room.id]
                    ? { label: 'Turn notifications on', icon: Bell, onSelect: () => setMuted(room.id, false).catch(() => toast("Notifications couldn't be turned on. Try again.", 'error')) }
                    : { label: 'Mute notifications', icon: BellOff, onSelect: () => setMuted(room.id, true).catch(() => toast("The conversation couldn't be muted. Try again.", 'error')) },
                  { divider: true },
                  { label: 'Leave conversation', icon: LogOut, danger: true, onSelect: () => setDialog('leave') },
                ]} />
              )}
            </div>
            <Timeline room={room} />
            <div class="typing">{room.typing?.length > 0 && `${room.typing.map((m) => nameOf(m, room)).join(', ')} ${room.typing.length > 1 ? 'are' : 'is'} typing…`}</div>
            <Composer room={room} />
          </>
        )}
      </section>

      {thread && <Thread key={thread} room={room} rootId={thread} />}

      {deleting.value && <ConfirmDelete {...deleting.value} />}
      {dialog === 'new' && (
        <PeoplePicker title="New group" action="Create" withName onClose={() => setDialog(null)} onDone={(mxids, name) => {
          setDialog(null)
          underWay(createRoom(name, mxids), 'Creating the group').then((id) => navigate(roomPath(id)), () => toast("The group couldn't be created.", 'error'))
        }} />
      )}
      {dialog === 'leave' && room && (
        <Modal title={`Leave ${roomTitle(room)}?`} onClose={() => setDialog(null)} footer={<><Button onClick={() => setDialog(null)}>Cancel</Button><Button kind="danger" onClick={leave}>Leave</Button></>}>
          <p>You'll stop getting its messages. Someone in it can add you again.</p>
        </Modal>
      )}
      {dialog === 'invite' && room && (
        <PeoplePicker title="Add people" action="Add" exclude={Object.keys(room.members).filter((m) => room.members[m].in)} onClose={() => setDialog(null)} onDone={(mxids) => {
          setDialog(null)
          const invite = async () => {
            for (const m of mxids) await inviteTo(room.id, m).catch(() => toast("Someone couldn't be added.", 'error'))
          }
          underWay(invite(), 'Adding people')
        }} />
      )}
    </div>
  )
}
