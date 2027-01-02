// Sharing into Open Suite: another app handed over text, a link, pictures or
// files, and this asks where they go. Nothing is sent from here: in chat it
// waits in the conversation's message box, in mail it is a draft.
import { useEffect, useRef, useState } from 'preact/hooks'
import { FileText, FolderOpen, PenSquare, Share2 } from 'lucide-preact'
import { boot, people, peopleByMx, toast } from '../lib/store.js'
import { navigate } from '../lib/router.js'
import { directPeer, directRoom, roomTitle, rooms } from '../lib/matrix.js'
import { addShared, draftKey, draftsKept } from '../lib/chat-drafts.js'
import { uploadFiles } from '../lib/files.js'
import { dropShared, mailShared, takeShared } from '../lib/share.js'
import { bytes } from '../lib/util.js'
import { Avatar, Button, Empty, Loading } from '../ui.jsx'
import { listed, roomPath } from './chat.jsx'
import './share.css'

export function Share() {
  const [s, setS] = useState() // undefined while reading, null when there is nothing
  const chosen = useRef(false)
  useEffect(() => {
    let live = true
    const read = () => takeShared().then((v) => {
      if (!live) return
      chosen.current = false
      setS(v)
    }, (e) => {
      if (!live) return
      toast(e.message, 'error')
      setS(null)
    })
    read()
    addEventListener('os-shared', read) // shared again while this is open
    return () => {
      live = false
      removeEventListener('os-shared', read)
    }
  }, [])

  if (s === undefined) return <div class="page"><Loading doing="Reading what was shared" /></div>
  if (!s) return <div class="page"><Empty icon={Share2} title="Nothing to share" text="Choose Open Suite in another app's share menu, and what you share shows here." /></div>

  const leave = (path) => {
    dropShared()
    navigate(path, { replace: true })
  }
  const mail = () => {
    mailShared({ subject: s.subject, text: s.text, files: s.files })
    leave('/mail?compose=shared')
  }
  const save = () => {
    uploadFiles(s.files)
    leave('/files')
  }
  const chat = async (id) => {
    if (chosen.current) return // a second tap
    chosen.current = true
    await addShared(draftKey(id), s.text || (s.files.length ? '' : s.subject), s.files)
    navigate(roomPath(id), { replace: true })
    draftsKept().then(dropShared)
  }

  const me = boot.value.chat.userId
  const talks = Object.values(rooms.value).filter((r) => listed(r, me)).sort((a, b) => b.ts - a.ts)
  const known = new Set(talks.map(directPeer).filter(Boolean))
  const list = [
    ...talks.map((r) => ({ id: r.id, name: roomTitle(r), face: peopleByMx.value[directPeer(r)]?.id || r.id })),
    ...people.value.filter((p) => p.mx && p.mx !== me && p.status === 'active' && !known.has(p.mx)).map((p) => ({ id: directRoom(p.mx), name: p.name, face: p.id })),
  ]
  return (
    <div class="page"><div class="page-inner share">
      <h1>Share</h1>
      <div class="card share-what">
        {s.files.map((f) => <div class="share-file" key={f.name}><FileText size={16} /><span class="ellipsis grow">{f.name}</span><span class="muted">{bytes(f.size)}</span></div>)}
        {(s.text || s.subject) && <p class="share-text">{s.text || s.subject}</p>}
      </div>
      <div class="share-go">
        <Button icon={PenSquare} onClick={mail}>New mail</Button>
        {s.files.length > 0 && <Button icon={FolderOpen} onClick={save}>Save to Files</Button>}
      </div>
      {boot.value.chat.ready && <h4>Send in chat</h4>}
      {boot.value.chat.ready && (
        <div class="share-list">
          {list.map((c) => (
            <button type="button" key={c.id} onClick={() => chat(c.id)}>
              <Avatar name={c.name} id={c.face} size={34} />
              <span class="ellipsis">{c.name}</span>
            </button>
          ))}
        </div>
      )}
    </div></div>
  )
}
