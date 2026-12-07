// Admin → Groups: creating groups (organisation administrators) and the
// list of them. Part of the admin chunk.
import { useState } from 'preact/hooks'
import { Plus, Users, Settings2, Mail as MailIcon } from 'lucide-preact'
import { boot, org } from '../lib/store.js'
import { groups, postingName, addressProblem, createGroup, senderName } from '../lib/groups.js'
import { Button, Empty, Field, IconButton, Modal } from '../ui.jsx'
import { GroupSettings } from './groups.jsx'

function NewGroup({ domains, onClose, onCreated }) {
  const [f, setF] = useState({ name: '', username: '', domain: domains[0], description: '', posting: 'anyone' })
  const [error, setError] = useState('')
  const [badAddress, setBadAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const named = (e) => {
    const name = e.target.value
    const guess = name.trim().toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean).join('-')
    setF({ ...f, name, username: f.touched ? f.username : guess })
    setBadAddress('')
  }
  const submit = async (e) => {
    e.preventDefault()
    // What the device can tell is wrong shows at once, beside the field.
    const problem = addressProblem(f.username, f.domain)
    if (problem) return setBadAddress(problem)
    setBusy(true)
    setError('')
    try {
      const { touched, ...body } = f
      onCreated(await createGroup(body))
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }
  return (
    <Modal title="New group" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" type="submit" form="new-group" busy={busy}>Create group</Button></>}>
      <form id="new-group" onSubmit={submit} style={{ display: 'contents' }}>
        <p class="muted">A group is a shared inbox with its own address, like sales@ or orders@. Its members see its mail in Mail beside their own.</p>
        {error && <div class="form-error">{error}</div>}
        <Field label="Name" hint={'Mail from the group goes out as “' + senderName({ name: f.name.trim() || 'Sales' }) + '”.'}><input class="input" autofocus value={f.name} onInput={named} placeholder="Sales" required pattern=".*\S.*" title="Enter the group's name." /></Field>
        <Field label="Address" hint="Where people write to the group." error={badAddress}>
          <div class="input-group">
            <input class="input" autocapitalize="none" spellcheck={false} value={f.username} onInput={(e) => { setF({ ...f, username: e.target.value, touched: true }); setBadAddress('') }} required />
            {domains.length > 1 ? (
              <select class="select" style={{ width: 'auto', borderRadius: '0 8px 8px 0', borderLeft: 0 }} value={f.domain} onChange={set('domain')}>{domains.map((d) => <option key={d} value={d}>@{d}</option>)}</select>
            ) : <span class="suffix">@{domains[0]}</span>}
          </div>
        </Field>
        <Field label="Description"><input class="input" value={f.description} onInput={set('description')} placeholder="Questions from customers about prices and orders" /></Field>
        <Field label="Who can send mail to it">
          <select class="select" value={f.posting} onChange={set('posting')}>
            {Object.entries(postingName(org.value.name)).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </Field>
      </form>
    </Modal>
  )
}

// GroupsAdmin is Admin → Groups.
export function GroupsAdmin() {
  const [dialog, setDialog] = useState(null)
  const list = groups.value
  const mailDomains = org.value.mailDomains || [boot.value.mailDomain]
  const lim = org.value.limits
  return (
    <>
      <div class="row" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
        <span class="grow muted" style={{ minWidth: 180 }}>{list.length} of {lim.maxGroups} groups on the {lim.label} plan</span>
        <Button kind="primary" icon={Plus} onClick={() => setDialog({ type: 'new' })}>New group</Button>
      </div>
      {list.length === 0 ? (
        <div class="card"><Empty icon={Users} title="No groups yet" text="A group is a shared inbox such as sales@ or orders@: anyone can write to it, and its members answer from it." /></div>
      ) : (
        <div class="card">
          <table class="table">
            <thead><tr><th>Group</th><th>Members</th><th>Who can write</th><th /></tr></thead>
            <tbody>
              {list.map((g) => (
                <tr key={g.id}>
                  <td>
                    <div class="row" style={{ gap: 12 }}>
                      <span class="gr-icon"><MailIcon size={16} /></span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>{g.name}</div>
                        <div class="muted ellipsis" style={{ fontSize: 12.5 }}>{g.email}</div>
                      </div>
                    </div>
                  </td>
                  <td class="muted">{g.members.length}</td>
                  <td class="muted">{{ anyone: 'Anyone', organisation: 'Organisation', members: 'Members' }[g.posting]}</td>
                  <td style={{ textAlign: 'right' }}><IconButton icon={Settings2} label={'Manage ' + g.name} onClick={() => setDialog({ type: 'manage', id: g.id })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {dialog?.type === 'new' && <NewGroup domains={mailDomains} onClose={() => setDialog(null)} onCreated={(g) => setDialog({ type: 'manage', id: g.id })} />}
      {dialog?.type === 'manage' && <GroupSettings id={dialog.id} onClose={() => setDialog(null)} />}
    </>
  )
}
