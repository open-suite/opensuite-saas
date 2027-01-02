// Contacts: the person's own address book beside the organisation's people
// and groups.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { ArrowLeft, Download, Mail as MailIcon, MapPin, MoreHorizontal, Pencil, Phone, Plus, Search, StickyNote, Trash2, Upload, Users, X } from 'lucide-preact'
import './contacts.css'
import { people, peopleById, org, user, toast } from '../lib/store.js'
import { groups, roleName } from '../lib/groups.js'
import { query, navigate, layer, openLayer, closeLayer, useBack } from '../lib/router.js'
import { cx, download, pickFile } from '../lib/util.js'
import { during } from '../lib/progress.js'
import { Avatar, Button, Empty, IconButton, Menu } from '../ui.jsx'
import { cards, contactsReady, nameOf, emailsOf, phonesOf, companyOf, titleOf, toForm, fromForm, saveContact, deleteContact, importContacts, toVCard } from '../lib/contacts.js'

const LIMIT = 400
const CONTACT = 'contact' // the history layer of the contact on screen
const blank = () => ({ given: '', surname: '', company: '', title: '', emails: [{ value: '', label: '' }], phones: [{ value: '', label: 'mobile' }], address: '', notes: '' })
const writeTo = (email) => navigate('/mail?compose=1&to=' + encodeURIComponent(email))

function Rows({ label, items, value, onChange, kinds, type, placeholder }) {
  const set = (i, patch) => onChange(value.map((x, n) => (n === i ? { ...x, ...patch } : x)))
  return (
    <div class="ct-field">
      <span class="field-label">{label}</span>
      {value.map((x, i) => (
        <div class="row" key={i}>
          <input class="input" type={type} placeholder={placeholder} value={x.value} onInput={(e) => set(i, { value: e.target.value })} aria-label={label} />
          <select class="select" style={{ width: 110 }} value={x.label} onChange={(e) => set(i, { label: e.target.value })} aria-label={label + ' kind'}>
            {kinds.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <IconButton icon={X} label={'Remove ' + items} onClick={() => onChange(value.filter((_, n) => n !== i))} />
        </div>
      ))}
      <button type="button" class="ct-add" onClick={() => onChange([...value, { value: '', label: kinds[0][0] }])}><Plus size={14} />Add {items}</button>
    </div>
  )
}

function Editor({ card, onDone }) {
  const [f, setF] = useState(() => {
    const form = card ? toForm(card) : blank()
    return { ...form, emails: form.emails.length ? form.emails : [{ value: '', label: '' }], phones: form.phones.length ? form.phones : [{ value: '', label: 'mobile' }] }
  })
  const [error, setError] = useState('')
  const on = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const first = useRef()
  useLayoutEffect(() => first.current?.focus(), [])
  // A problem is shown in the form itself, so it goes with the form.
  const save = (e) => {
    e?.preventDefault()
    const bad = f.emails.find((x) => x.value.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x.value.trim()))
    if (bad) return setError(`"${bad.value}" is not an email address.`)
    if (!f.given.trim() && !f.surname.trim() && !f.company.trim() && !f.emails.some((x) => x.value.trim())) return setError('Add a name, a company or an email address.')
    const { card: saved, done } = saveContact(fromForm(f), card || undefined)
    onDone(saved, done)
  }
  return (
    <form class="ct-edit" onSubmit={save}>
      <div class="ct-bar">
        <h2 class="grow">{card ? 'Edit contact' : 'New contact'}</h2>
        <Button onClick={() => onDone(card || null)}>Cancel</Button>
        <Button kind="primary" type="submit">Save</Button>
      </div>
      <div class="ct-form">
        {error && <div class="form-error" role="alert">{error}</div>}
        <div class="two">
          <label class="field"><span class="field-label">First name</span><input ref={first} class="input" value={f.given} onInput={on('given')} autocomplete="off" /></label>
          <label class="field"><span class="field-label">Last name</span><input class="input" value={f.surname} onInput={on('surname')} autocomplete="off" /></label>
        </div>
        <div class="two">
          <label class="field"><span class="field-label">Company</span><input class="input" value={f.company} onInput={on('company')} autocomplete="off" /></label>
          <label class="field"><span class="field-label">Job title</span><input class="input" value={f.title} onInput={on('title')} autocomplete="off" /></label>
        </div>
        <Rows label="Email" items="email" type="email" placeholder="name@example.com" value={f.emails} onChange={(emails) => setF({ ...f, emails })} kinds={[['', 'Email'], ['work', 'Work'], ['home', 'Home']]} />
        <Rows label="Phone" items="phone" type="tel" placeholder="+31 6 1234 5678" value={f.phones} onChange={(phones) => setF({ ...f, phones })} kinds={[['mobile', 'Mobile'], ['work', 'Work'], ['home', 'Home'], ['', 'Other']]} />
        <label class="field"><span class="field-label">Address</span><textarea class="textarea" rows="2" value={f.address} onInput={on('address')} /></label>
        <label class="field"><span class="field-label">Notes</span><textarea class="textarea" rows="3" value={f.notes} onInput={on('notes')} /></label>
      </div>
    </form>
  )
}

function Line({ icon: Icon, children }) {
  return <div class="ct-line"><Icon size={17} /><div class="grow">{children}</div></div>
}

function Detail({ sel, onEdit, onBack, onGone }) {
  const mine = sel.kind === 'card'
  const c = sel.item
  const name = mine ? nameOf(c) : c.name
  const emails = mine ? emailsOf(c) : [c.email]
  const f = mine ? toForm(c) : null
  const sub = mine ? [titleOf(c), companyOf(c)].filter(Boolean).join(' · ') : org.value?.name
  // Undo makes the contact again from what was deleted.
  const remove = () => {
    deleteContact(c)
    const { id, addressBookIds, ...again } = c
    toast('Contact deleted', 'info', { label: 'Undo', run: () => saveContact(again) })
    onGone()
  }
  return (
    <div class="ct-detail">
      <div class="ct-bar">
        <IconButton icon={ArrowLeft} label="Back to list" class="only-narrow" onClick={onBack} />
        <span class="grow" />
        {emails[0] && <Button icon={MailIcon} onClick={() => writeTo(emails[0])}>Write an email</Button>}
        {mine && <IconButton icon={Pencil} label="Edit" onClick={onEdit} />}
        {mine && <IconButton icon={Trash2} label="Delete" onClick={remove} />}
      </div>
      <div class="ct-body">
        <div class="ct-hero">
          <Avatar name={name} id={mine ? c.id : c.id} size={72} />
          <div style={{ minWidth: 0 }}>
            <h1>{name}</h1>
            {sub && <p class="muted">{sub}</p>}
            {!mine && <span class="badge badge-accent" style={{ marginTop: 6 }}>In your organisation{c.id === user.value.id ? ' · you' : ''}</span>}
          </div>
        </div>
        {emails.length > 0 && <Line icon={MailIcon}>{emails.map((e, i) => <div key={e}><a href={'/mail?compose=1&to=' + encodeURIComponent(e)}>{e}</a>{f?.emails[i]?.label && <span class="muted"> · {f.emails[i].label}</span>}</div>)}</Line>}
        {mine && f.phones.length > 0 && <Line icon={Phone}>{f.phones.map((p) => <div key={p.value}><a href={'tel:' + p.value.replace(/[^+\d]/g, '')}>{p.value}</a>{p.label && <span class="muted"> · {p.label}</span>}</div>)}</Line>}
        {mine && f.address && <Line icon={MapPin}><span style={{ whiteSpace: 'pre-wrap' }}>{f.address}</span></Line>}
        {mine && f.notes && <Line icon={StickyNote}><span style={{ whiteSpace: 'pre-wrap' }}>{f.notes}</span></Line>}
        {!mine && <Line icon={Users}>{c.role === 'owner' ? 'Owner' : c.role === 'admin' ? 'Administrator' : 'Member'} of {org.value?.name}</Line>}
      </div>
    </div>
  )
}

// GroupDetail shows a group from the directory: what it is for and who
// answers it.
function GroupDetail({ group: g, onBack }) {
  return (
    <div class="ct-detail">
      <div class="ct-bar">
        <IconButton icon={ArrowLeft} label="Back to list" class="only-narrow" onClick={onBack} />
        <span class="grow" />
        <Button icon={MailIcon} onClick={() => writeTo(g.email)}>Write an email</Button>
      </div>
      <div class="ct-body">
        <div class="ct-hero">
          <Avatar name={g.name} id={g.id} size={72} />
          <div style={{ minWidth: 0 }}>
            <h1>{g.name}</h1>
            {g.description && <p class="muted">{g.description}</p>}
            <span class="badge badge-accent" style={{ marginTop: 6 }}>Group in {org.value?.name}{g.role ? ' · ' + roleName[g.role].toLowerCase() : ''}</span>
          </div>
        </div>
        <Line icon={MailIcon}><a href={'/mail?compose=1&to=' + encodeURIComponent(g.email)}>{g.email}</a></Line>
        <Line icon={Users}>
          {g.members.length === 0 && <span class="muted">No members yet</span>}
          {g.members.map((m) => <div key={m.id}>{peopleById.value[m.id]?.name}<span class="muted"> · {roleName[m.role]}</span></div>)}
        </Line>
      </div>
    </div>
  )
}

export default function Contacts() {
  const list = cards.value
  const folks = people.value
  const [q, setQ] = useState('')
  // The contact on screen is a layer (lib/router.js): on a phone, where it
  // covers the list, Back returns to the list. Choosing another replaces it.
  const sel = layer(CONTACT)?.sel || null // { kind: 'card' | 'person' | 'group', id }
  const setSel = (next, opts) => (next ? openLayer(CONTACT, { sel: next }, opts) : closeLayer(CONTACT))
  const [editing, setEditing] = useState(null) // null | 'new' | card
  // The form is an overlay: Back and Escape leave it without saving.
  useBack(!!editing, () => setEditing(null))
  const [more, setMore] = useState(false)
  const s = q.trim().toLowerCase()
  const mine = useMemo(() => (s ? list.filter((c) => (nameOf(c) + ' ' + emailsOf(c).join(' ') + ' ' + companyOf(c) + ' ' + phonesOf(c).join(' ')).toLowerCase().includes(s)) : list), [list, s])
  const theirs = useMemo(() => folks.filter((p) => p.status !== 'suspended' && (!s || (p.name + ' ' + p.email).toLowerCase().includes(s))), [folks, s])
  const shared = useMemo(() => groups.value.filter((g) => !s || (g.name + ' ' + g.email + ' ' + g.description).toLowerCase().includes(s)), [groups.value, s])
  const current = sel && (sel.kind === 'card' ? list.find((c) => c.id === sel.id) : sel.kind === 'group' ? groups.value.find((g) => g.id === sel.id) : folks.find((p) => p.id === sel.id))

  // A link from search names the contact to show.
  useEffect(() => {
    const open = new URLSearchParams(query.value).get('open')
    if (!open) return
    setSel({ kind: 'card', id: open }, { push: false })
    setEditing(null)
    navigate('/contacts', { replace: true })
  }, [query.value])

  useEffect(() => {
    const onKey = (e) => {
      if (e.target.closest('input,textarea,select,[contenteditable]') || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'c') { e.preventDefault(); setEditing('new') }
      else if (e.key === '/') { e.preventDefault(); document.querySelector('.ct-search input')?.focus() }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  const doImport = async () => {
    const file = await pickFile('.vcf,text/vcard,text/x-vcard')
    if (!file) return
    during('import:contacts', { doing: 'Importing', name: file.name, place: 'toast' }, async () => {
      const n = await importContacts(await file.text())
      toast(n ? `${n} contact${n === 1 ? '' : 's'} imported` : 'No new contacts in that file')
    })
  }
  const doExport = () => download(new Blob([toVCard(list)], { type: 'text/vcard' }), 'contacts.vcf')
  const row = (kind, id, name, sub) => (
    <button key={kind + id} class={cx('ct-row', sel?.kind === kind && sel.id === id && !editing && 'on')} onClick={() => { setSel({ kind, id }); setEditing(null) }}>
      <Avatar name={name} id={id} size={34} />
      <span class="grow" style={{ minWidth: 0 }}><div class="ellipsis name">{name}</div><div class="ellipsis sub">{sub}</div></span>
    </button>
  )
  const shown = more ? mine : mine.slice(0, LIMIT)
  return (
    <div class={cx('ct', (current || editing) && 'reading')}>
      <section class="ct-list" aria-label="Contacts">
        <div class="ct-top">
          <div class="ct-search"><Search size={15} /><input class="input" type="search" placeholder="Search contacts" value={q} onInput={(e) => setQ(e.target.value)} /></div>
          <Button kind="primary" icon={Plus} onClick={() => setEditing('new')}>New</Button>
          <Menu align="right" trigger={<IconButton icon={MoreHorizontal} label="More" />} items={[
            { label: 'Import from a file', icon: Upload, onSelect: doImport },
            { label: 'Export all', icon: Download, onSelect: doExport, disabled: !list.length },
          ]} />
        </div>
        <div class="ct-rows">
          <div class="ct-head">My contacts<span>{mine.length}</span></div>
          {mine.length === 0 && (
            <div class="ct-none">{s ? 'No contacts match.' : contactsReady.value ? 'People you add appear here and complete as you type an address.' : ''}</div>
          )}
          {shown.map((c) => row('card', c.id, nameOf(c), emailsOf(c)[0] || companyOf(c) || phonesOf(c)[0] || ''))}
          {mine.length > shown.length && <div class="more-row"><Button onClick={() => setMore(true)}>Show all {mine.length}</Button></div>}
          <div class="ct-head">{org.value?.name}<span>{theirs.length}</span></div>
          {theirs.map((p) => row('person', p.id, p.name, p.email))}
          {shared.length > 0 && <div class="ct-head">Groups<span>{shared.length}</span></div>}
          {shared.map((g) => row('group', g.id, g.name, g.email))}
        </div>
      </section>
      <section class="ct-pane">
        {editing ? (
          <Editor key={editing === 'new' ? 'new' : editing.id} card={editing === 'new' ? null : editing} onDone={(saved, done) => {
            setEditing(null)
            if (!saved) return
            setSel({ kind: 'card', id: saved.id })
            // A new contact gets its lasting id once the server has it.
            done?.then((id) => id && layer(CONTACT)?.sel?.id === saved.id && setSel({ kind: 'card', id }))
          }} />
        ) : current && sel.kind === 'group' ? (
          <GroupDetail group={current} onBack={() => setSel(null)} />
        ) : current ? (
          <Detail sel={{ kind: sel.kind, item: current }} onEdit={() => setEditing(current)} onBack={() => setSel(null)} onGone={() => setSel(null)} />
        ) : (
          <Empty icon={Users} title="Select a contact" text="Press c to add someone, / to search." />
        )}
      </section>
    </div>
  )
}
