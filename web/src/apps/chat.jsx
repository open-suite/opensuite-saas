import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Plus, Paperclip, FolderOpen, SendHorizontal, Video, MoreHorizontal, UserPlus, LogOut, MessageSquare, ArrowLeft, FileDown, Bell, BellOff } from 'lucide-preact'
import { pickFromFiles, fetchFile } from '../lib/files.js'
import './chat.css'
import { signal } from '@preact/signals'
import { boot, people, peopleByMx, user, toast, meetings } from '../lib/store.js'
import { parts, navigate, up } from '../lib/router.js'
import {
  rooms, chatReady, roomTitle, directPeer, nameOf, sendText, sendFile, markRead, sendTyping, loadOlder,
  createRoom, inviteTo, leaveRoom, mediaUrl, shown, isDraft, directRoom, draftRoom, muted, setMuted,
} from '../lib/matrix.js'
import { layout, listNames, meetCodeIn, shotBox, keepsEnd, MEET_NOTE } from '../lib/chat-view.js'
import { newMeeting, meetLink } from '../lib/docs.js'
import { cx, clock, dayLabel, bytes, when, saveUrl } from '../lib/util.js'
import { Avatar, Button, Empty, Field, IconButton, Menu, Modal } from '../ui.jsx'

const roomPath = (id) => '/chat/' + encodeURIComponent(id)

// lastChat is the conversation open when Chat was left, so the rail brings
// the person back to it.
export const lastChat = signal(null)

const inRoom = (room) => Object.keys(room.members || {}).filter((m) => room.members[m].in)

// A room with nobody else in it and nothing said is not worth a row: it is
// what the sync shows of a new direct conversation before its invite lands.
const listed = (r, me) => r.name || r.timeline.some((e) => e.kind !== 'note') || inRoom(r).some((m) => m !== me)

function preview(room) {
  const last = [...room.timeline].reverse().find((e) => e.kind !== 'note')
  if (!last) return 'No messages yet'
  const who = last.sender === boot.value.chat.userId ? 'You: ' : ''
  return who + (last.kind === 'text' ? last.body : last.kind === 'image' ? 'Photo' : last.body || 'File')
}

// Shot draws a picture from the device when it can (the sender's own copy,
// or one already read), and holds its final size while it loads.
function Shot({ e }) {
  const [src, setSrc] = useState(() => e.local || shown.get(e.url + ':t') || null)
  useEffect(() => {
    if (src || !e.url) return
    let live = true
    mediaUrl(e.url, true).then((u) => live && setSrc(u)).catch(() => {})
    return () => (live = false)
  }, [e.url])
  const box = shotBox(e.w, e.h)
  if (!src) return <div class="shot shot-wait" role="img" aria-label={e.body} style={box || { width: 240, height: 180 }} />
  const full = async () => window.open(e.local || (await mediaUrl(e.url)), '_blank', 'noopener')
  return <img class="shot" src={src} alt={e.body} style={box} onClick={full} />
}

async function saveFile(e) {
  try {
    saveUrl(e.local || (await mediaUrl(e.url)), e.body)
  } catch {
    toast("That file couldn't be downloaded.", 'error')
  }
}

function Text({ body }) {
  // Links to our own meetings and documents open inside the app.
  const bits = body.split(/(https?:\/\/[^\s]+)/g)
  return (
    <div class="text">
      {bits.map((b, i) => {
        if (!/^https?:\/\//.test(b)) return b
        const own = b.startsWith(location.origin + '/')
        return own ? <a key={i} href={b.slice(location.origin.length)}>{b}</a> : <a key={i} href={b} target="_blank" rel="noopener noreferrer">{b}</a>
      })}
    </div>
  )
}

function Timeline({ room }) {
  const ref = useRef()
  const stick = useRef(true)
  const [older, setOlder] = useState(!!room.prev)
  const fetching = useRef(false)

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
    if (el.scrollTop < 120 && older && !fetching.current) {
      fetching.current = true
      const before = el.scrollHeight
      const more = await loadOlder(room.id).catch(() => false)
      setOlder(more)
      // Keep the reader's place while history is added above.
      requestAnimationFrame(() => {
        el.scrollTop += el.scrollHeight - before
        fetching.current = false
      })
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
    const name = nameOf(e.sender, room)
    out.push(
      <div class={cx('bubble-row', first && 'first', e.pending && 'pending', e.failed && 'failed')} key={key}>
        <div class="gutter">{first && <Avatar name={name} id={peopleByMx.value[e.sender]?.id || e.sender} size={34} />}</div>
        <div class="grow">
          {first && <div class="who"><b>{name}</b><time>{clock(e.ts)}</time></div>}
          {e.kind === 'text' && <Text body={e.body} />}
          {e.kind === 'image' && <Shot e={e} />}
          {e.kind === 'file' && (
            <button class="att" style={{ marginTop: 4, background: 'transparent' }} onClick={() => saveFile(e)}>
              <FileDown size={15} /><span class="ellipsis">{e.body}</span>{e.size && <span class="muted">{bytes(e.size)}</span>}
            </button>
          )}
          {e.failed && <div class="muted" style={{ fontSize: 12 }}>Not sent. Check your connection and try again.</div>}
        </div>
      </div>,
    )
  }
  return (
    <div class="timeline" ref={ref} onScroll={onScroll}>
      <div class="pad" />
      {room.timeline.length === 0 && <div class="note-row">This is the start of the conversation.</div>}
      {out}
    </div>
  )
}

function Composer({ room }) {
  const [text, setText] = useState('')
  const ta = useRef()
  const file = useRef()
  useEffect(() => {
    setText('')
    ta.current?.focus()
  }, [room.id])
  useLayoutEffect(() => {
    const el = ta.current
    el.style.height = 'auto'
    el.style.height = Math.min(180, el.scrollHeight) + 'px'
  }, [text])
  const submit = () => {
    const body = text.trim()
    if (!body) return
    setText('')
    sendText(room.id, body)
  }
  const attach = async (files) => {
    for (const f of files) await sendFile(room.id, f)
  }
  // A file from the drive goes into the conversation as a copy, so everyone
  // in it can open it whatever the original is shared with.
  const fromFiles = async () => {
    const node = await pickFromFiles({ title: 'Send a file', action: 'Send' })
    if (!node) return
    try {
      await attach([await fetchFile(node)])
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  return (
    <div class="composer" onDrop={(e) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); attach(e.dataTransfer.files) } }} onDragOver={(e) => e.preventDefault()}>
      <textarea ref={ta} rows={1} placeholder={'Message ' + roomTitle(room)} value={text}
        onInput={(e) => { setText(e.target.value); sendTyping(room.id) }}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit() } }}
        onPaste={(e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length) { e.preventDefault(); attach(f) } }} />
      <IconButton icon={Paperclip} label="Attach a file" onClick={() => file.current.click()} />
      <IconButton icon={FolderOpen} label="Send from Files" onClick={fromFiles} />
      <input ref={file} type="file" multiple hidden onChange={(e) => { attach([...e.target.files]); e.target.value = '' }} />
      <IconButton icon={SendHorizontal} label="Send" class={text.trim() ? 'on' : ''} onClick={submit} />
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

export function Chat() {
  const roomId = parts.value[1] ? decodeURIComponent(parts.value[1]) : null
  const [dialog, setDialog] = useState(null)
  const me = boot.value.chat.userId
  const all = Object.values(rooms.value).filter((r) => listed(r, me)).sort((a, b) => b.ts - a.ts)
  // A person's address ('@…') opens their conversation, or a draft of one.
  const room = !roomId ? null : rooms.value[roomId] || (isDraft(roomId) && roomId !== me ? rooms.value[directRoom(roomId)] || draftRoom(roomId) : null)
  const withDm = new Set(all.map(directPeer).filter(Boolean))
  const others = people.value.filter((p) => p.mx && p.mx !== me && p.status === 'active' && !withDm.has(p.mx))

  useEffect(() => {
    lastChat.value = roomId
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
    <div class={cx('chat', room && 'open')}>
      <aside class="chat-side">
        <header><h1>Chat</h1><IconButton icon={Plus} label="New group" onClick={() => setDialog('new')} /></header>
        <div class="scroll">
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

      <section class="chat-main">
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

      {dialog === 'new' && (
        <PeoplePicker title="New group" action="Create" withName onClose={() => setDialog(null)} onDone={async (mxids, name) => {
          setDialog(null)
          try {
            navigate(roomPath(await createRoom(name, mxids)))
          } catch {
            toast("The group couldn't be created.", 'error')
          }
        }} />
      )}
      {dialog === 'leave' && room && (
        <Modal title={`Leave ${roomTitle(room)}?`} onClose={() => setDialog(null)} footer={<><Button onClick={() => setDialog(null)}>Cancel</Button><Button kind="danger" onClick={leave}>Leave</Button></>}>
          <p>You'll stop getting its messages. Someone in it can add you again.</p>
        </Modal>
      )}
      {dialog === 'invite' && room && (
        <PeoplePicker title="Add people" action="Add" exclude={Object.keys(room.members).filter((m) => room.members[m].in)} onClose={() => setDialog(null)} onDone={async (mxids) => {
          setDialog(null)
          for (const m of mxids) await inviteTo(room.id, m).catch(() => toast("Someone couldn't be added.", 'error'))
        }} />
      )}
    </div>
  )
}
