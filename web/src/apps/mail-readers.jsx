// Who can read a person's mail (delegation, server/delegates.go): an
// assistant's or an agent's mailbox opened to the people they work for.
// Readers see it under "Shared with you" in Mail, read it and mark it read;
// they do not send from it. Opened from Admin → People; the person
// themselves may manage it too (the API allows both).
import { useState } from 'preact/hooks'
import { X } from 'lucide-preact'
import { boot, people, patchBoot, toast } from '../lib/store.js'
import { api, refreshBoot } from '../lib/api.js'
import { Avatar, Button, IconButton, Modal } from '../ui.jsx'

export function MailReaders({ person, onClose }) {
  const readers = boot.value?.mailReaders?.[person.id] || []
  const [busy, setBusy] = useState('')
  const byId = Object.fromEntries(people.value.map((p) => [p.id, p]))
  const others = people.value.filter((p) => p.id !== person.id && !readers.includes(p.id))
  const change = async (id, on) => {
    setBusy(id)
    try {
      const out = await api(on ? 'PUT' : 'DELETE', `/api/v1/people/${person.id}/mail-readers/${id}`)
      patchBoot({ mailReaders: { ...(boot.value.mailReaders || {}), [person.id]: out.readers } })
      refreshBoot()
    } catch (e) {
      toast(e.message, 'error')
    } finally {
      setBusy('')
    }
  }
  return (
    <Modal title={`Who can read ${person.name}'s mail`} onClose={onClose} footer={<Button kind="primary" onClick={onClose}>Done</Button>}>
      <p class="muted" style={{ marginTop: 0 }}>They see {person.name}'s mailbox in Mail under Shared with you. They can read it, but not send from it or change it.</p>
      <div class="mr-list">
        {readers.length === 0 && <p class="muted">Nobody else yet.</p>}
        {readers.map((id) => byId[id] && (
          <div class="mr-row" key={id}>
            <Avatar name={byId[id].name} id={id} size={28} />
            <div class="mr-who"><div>{byId[id].name}</div><div class="muted ellipsis">{byId[id].email}</div></div>
            <IconButton icon={X} label={'Stop ' + byId[id].name + ' reading it'} disabled={!!busy} onClick={() => change(id, false)} />
          </div>
        ))}
      </div>
      {others.length > 0 && (
        <select class="select mr-add" aria-label="Add someone" value="" disabled={!!busy} onChange={(e) => e.target.value && change(e.target.value, true)}>
          <option value="">Add someone…</option>
          {others.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.email})</option>)}
        </select>
      )}
    </Modal>
  )
}
