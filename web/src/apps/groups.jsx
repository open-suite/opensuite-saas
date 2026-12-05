// A group's settings and members, for its administrators and each group's
// own admins. Opened from the group's entry in Mail and from Admin → Groups
// (groups-admin.jsx), and fetched apart from the first download: Mail asks
// for it as it first shows.
import { useState } from 'preact/hooks'
import { Plus, Trash2 } from 'lucide-preact'
import { people, peopleById, org, toast } from '../lib/store.js'
import { groups, roleName, roleHelp, postingName, mayAppoint, updateGroup, deleteGroup, setMember, removeMember } from '../lib/groups.js'
import { Avatar, Button, Field, IconButton, Modal } from '../ui.jsx'

// GroupSettings manages one group: its name and rules, and its members.
export function GroupSettings({ id, onClose }) {
  const g = groups.value.find((x) => x.id === id)
  const [f, setF] = useState(() => ({ name: g?.name || '', description: g?.description || '', posting: g?.posting || 'anyone' }))
  const [add, setAdd] = useState({ person: '', role: 'user' })
  const [confirm, setConfirm] = useState(false)
  if (!g) return null
  const appoint = mayAppoint()
  // Every change shows at once (lib/groups.js); only a refusal says more.
  const run = (p) => p.catch((e) => toast(e.message, 'error'))
  const changed = f.name.trim() !== g.name || f.description.trim() !== g.description || f.posting !== g.posting
  const members = new Set(g.members.map((m) => m.id))
  const candidates = people.value.filter((p) => p.status === 'active' && !members.has(p.id))
  const roles = appoint ? ['viewer', 'user', 'admin'] : ['viewer', 'user']
  if (confirm) {
    return (
      <Modal title={`Delete ${g.name}?`} onClose={() => setConfirm(false)} footer={<><Button onClick={() => setConfirm(false)}>Cancel</Button><Button kind="danger" onClick={() => { onClose(); toast(`${g.name} was deleted`); run(deleteGroup(g)) }}>Delete group</Button></>}>
        <p>Its mail is deleted with it, and {g.email} stops receiving mail.</p>
      </Modal>
    )
  }
  return (
    <Modal title={g.name} width={620} onClose={onClose} footer={<>{appoint && <Button kind="danger" icon={Trash2} onClick={() => setConfirm(true)}>Delete group</Button>}<span class="grow" /><Button kind="primary" onClick={onClose}>Done</Button></>}>
      <p class="muted" style={{ marginTop: -4 }}>{g.email}</p>
      <form class="gr-form" onSubmit={(e) => { e.preventDefault(); changed && f.name.trim() && run(updateGroup(g, { name: f.name, description: f.description, posting: f.posting })) }}>
        <Field label="Name"><input class="input" value={f.name} onInput={(e) => setF({ ...f, name: e.target.value })} required /></Field>
        <Field label="Description"><input class="input" value={f.description} onInput={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="Who can send mail to it">
          <select class="select" value={f.posting} onChange={(e) => setF({ ...f, posting: e.target.value })}>
            {Object.entries(postingName(org.value.name)).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </Field>
        <div><Button kind="primary" type="submit" disabled={!changed || !f.name.trim()}>Save</Button></div>
      </form>
      <h3 class="gr-head">Members <span class="muted">{g.members.length}</span></h3>
      <div class="gr-members">
        {g.members.length === 0 && <p class="muted">No members yet. Add the people who should read this group’s mail.</p>}
        {g.members.map((m) => {
          const p = peopleById.value[m.id]
          const locked = !appoint && m.role === 'admin'
          return (
            <div class="gr-member" key={m.id}>
              <Avatar name={p?.name} id={m.id} size={30} />
              <div class="grow" style={{ minWidth: 0 }}>
                <div class="ellipsis" style={{ fontWeight: 600 }}>{p?.name}{p?.agent && <span class="badge" style={{ marginLeft: 6 }}>Agent</span>}</div>
                <div class="muted ellipsis" style={{ fontSize: 12.5 }}>{p?.email}</div>
              </div>
              {locked ? <span class="badge badge-accent">{roleName.admin}</span> : (
                <select class="select" style={{ width: 150 }} aria-label={'Role of ' + p?.name} value={m.role}
                  onChange={(e) => run(setMember(g, m.id, e.target.value))}>
                  {roles.map((r) => <option key={r} value={r} title={roleHelp[r]}>{roleName[r]}</option>)}
                </select>
              )}
              {!locked && <IconButton icon={Trash2} label={'Remove ' + p?.name} onClick={() => run(removeMember(g, m.id))} />}
            </div>
          )
        })}
      </div>
      {candidates.length > 0 && (
        <form class="row gr-add" onSubmit={(e) => { e.preventDefault(); if (add.person) { run(setMember(g, add.person, add.role)); setAdd({ ...add, person: '' }) } }}>
          <select class="select grow" aria-label="Person to add" value={add.person} onChange={(e) => setAdd({ ...add, person: e.target.value })}>
            <option value="">Add someone…</option>
            {candidates.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.email}</option>)}
          </select>
          <select class="select" style={{ width: 150 }} aria-label="Their role" value={add.role} onChange={(e) => setAdd({ ...add, role: e.target.value })}>
            {roles.map((r) => <option key={r} value={r}>{roleName[r]}</option>)}
          </select>
          <Button type="submit" icon={Plus} disabled={!add.person}>Add</Button>
        </form>
      )}
      <p class="muted gr-roles">{['viewer', 'user', 'admin'].map((r) => `${roleName[r]}: ${roleHelp[r].toLowerCase()}.`).join(' ')}</p>
    </Modal>
  )
}
