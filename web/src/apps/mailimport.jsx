// Import mail: copy a mailbox from another provider over IMAP. Anyone can
// import into their own mailbox (Account); administrators into any person's
// or group's (Admin → Import mail). The server does the work in the
// background, so this screen only starts, follows and stops imports.
import { useEffect, useState } from 'preact/hooks'
import { Download, RotateCcw, RefreshCw, KeyRound, Square, Trash2, ChevronDown, ChevronRight } from 'lucide-preact'
import { user, people, toast, stored } from '../lib/store.js'
import { groups } from '../lib/groups.js'
import { get, post, del } from '../lib/api.js'
import { cx, bytes, when } from '../lib/util.js'
import { Button, Field, IconButton, Modal } from '../ui.jsx'
import './mailimport.css'

const statusName = { queued: 'Waiting', running: 'Importing', following: 'Bringing new mail', done: 'Done', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted' }
const statusBadge = { queued: 'badge-accent', running: 'badge-accent', following: 'badge-ok', done: 'badge-ok', failed: 'badge-warn', stopped: '', interrupted: 'badge-warn' }
const moving = (i) => i.status === 'queued' || i.status === 'running'
const active = (i) => moving(i) || i.status === 'following'
const isGmail = (host) => /(^|\.)(gmail|googlemail)\.com$/.test(host.trim().toLowerCase())

function StartImport({ admin, from, onClose, onStarted }) {
  const me = user.value
  const [f, setF] = useState({
    host: from?.host || '',
    security: from?.security === 'starttls' ? 'starttls' : 'tls',
    username: from?.username || '',
    password: '',
    mailbox: from?.mailbox || me.email,
    since: from?.since || '',
    follow: from?.follow || false,
  })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const submit = async (e) => {
    e?.preventDefault()
    setBusy(true)
    setError('')
    try {
      const port = f.security === 'starttls' ? 143 : 993
      const res = await post('/api/v1/mail/imports', { ...f, port, mailbox: admin ? f.mailbox : '' })
      onStarted(res)
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }
  const mailboxes = [
    ...people.value.filter((p) => p.status === 'active').map((p) => ({ email: p.email, label: `${p.name} · ${p.email}` })),
    ...groups.value.map((g) => ({ email: g.email, label: `${g.name} (group) · ${g.email}` })),
  ]
  return (
    <Modal title={from ? 'Import new mail' : 'Import mail'} onClose={onClose} width={500}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" busy={busy} onClick={submit}>{busy ? 'Connecting…' : 'Start import'}</Button></>}>
      <form class="mi-form" onSubmit={submit}>
        <p class="muted">Copies every folder with its read and starred marks and dates. Nothing is removed from the other provider. Run it again just before you move your domain here to bring over what arrived since.</p>
        {!from && !f.host && (
          <p><Button onClick={() => setF({ ...f, host: 'imap.gmail.com', security: 'tls' })}>From Gmail</Button></p>
        )}
        {error && <div class="form-error">{error}</div>}
        {admin && (
          <Field label="Import into">
            <select class="select" value={f.mailbox} onChange={set('mailbox')}>
              {mailboxes.map((m) => <option key={m.email} value={m.email}>{m.label}</option>)}
            </select>
          </Field>
        )}
        <div class="mi-pair">
          <Field label="Mail server (IMAP)" hint="From your current provider's settings, e.g. imap.example.com.">
            <input class="input" autocapitalize="none" spellcheck={false} value={f.host} onInput={set('host')} placeholder="imap.example.com" required />
          </Field>
          <Field label="Security">
            <select class="select" value={f.security} onChange={set('security')}>
              <option value="tls">SSL/TLS (port 993)</option>
              <option value="starttls">STARTTLS (port 143)</option>
            </select>
          </Field>
        </div>
        <Field label="Username" hint="Usually the full address.">
          <input class="input" autocapitalize="none" spellcheck={false} autocomplete="off" value={f.username} onInput={set('username')} required />
        </Field>
        <Field label="Password" hint={(isGmail(f.host) ? 'Gmail needs an app password (Google Account → Security → 2-Step Verification → App passwords), not the usual one. ' : '') +
          (f.follow ? 'Kept, encrypted, to check for new mail, and forgotten when you stop the import.' : 'Used for this import only, and forgotten when it ends.')}>
          <input class="input" type="password" autocomplete="new-password" value={f.password} onInput={set('password')} required />
        </Field>
        <Field label="Only mail since" hint="Leave empty to bring everything.">
          <input class="input" type="date" value={f.since} onInput={set('since')} />
        </Field>
        <label class="row mi-check">
          <input type="checkbox" checked={f.follow} onChange={(e) => setF({ ...f, follow: e.target.checked })} />
          <span>Keep bringing new mail until I stop it <span class="muted">— for an address, like a shared Gmail, that still gets mail there while you switch</span></span>
        </label>
      </form>
    </Modal>
  )
}

function Problems({ id }) {
  const [detail, setDetail] = useState(null)
  useEffect(() => { get('/api/v1/mail/imports/' + id).then(setDetail).catch(() => {}) }, [id])
  if (!detail) return null
  return (
    <div class="mi-detail">
      <table class="table">
        <thead><tr><th>Folder</th><th>Goes to</th><th>Messages</th><th>Imported</th><th>Skipped</th><th>Failed</th></tr></thead>
        <tbody>
          {(detail.folders || []).map((x) => (
            <tr key={x.name}><td>{x.name}</td><td>{x.target}</td><td>{x.done} / {x.total}</td><td>{x.imported}</td><td>{x.skipped}</td><td>{x.failed}</td></tr>
          ))}
        </tbody>
      </table>
      {detail.errors?.length > 0 && (
        <ul class="mi-errors">
          {detail.errors.map((e) => <li key={e.folder + e.uid}><b>{e.folder}</b> message {e.uid}: {e.error}</li>)}
        </ul>
      )}
    </div>
  )
}

function UpdatePasswordModal({ item, onClose, onSaved }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e) => {
    e?.preventDefault()
    setBusy(true)
    setError('')
    try {
      await post(`/api/v1/mail/imports/${item.id}/sync`, { password })
      onSaved()
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }
  return (
    <Modal title="Update sync password" onClose={onClose} width={440}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" busy={busy} onClick={submit}>{busy ? 'Connecting…' : 'Save & resume'}</Button></>}>
      <form class="mi-form" onSubmit={submit}>
        <p class="muted">Enter a new password for <b>{item.username}</b> at {item.host}. Existing folder progress is kept.</p>
        {error && <div class="form-error">{error}</div>}
        <Field label="Password" hint={isGmail(item.host) ? 'Gmail needs an app password (Google Account → Security → 2-Step Verification → App passwords).' : ''}>
          <input class="input" type="password" autocomplete="new-password" value={password} onInput={(e) => setPassword(e.target.value)} required />
        </Field>
      </form>
    </Modal>
  )
}

function ImportRow({ i, admin, onAgain, onPassword, reload }) {
  const [open, setOpen] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const pct = i.total ? Math.min(100, Math.round((i.done / i.total) * 100)) : moving(i) ? 0 : 100
  const stale = i.follow && i.status === 'following' && i.finished > 0 && (Date.now() / 1000 - i.finished > 1800)
  const syncNow = async () => {
    setSyncing(true)
    try {
      await post(`/api/v1/mail/imports/${i.id}/sync`, {})
      toast(i.status === 'following' ? 'Checking for new mail…' : 'Sync resumed')
      reload()
    } catch (e) {
      toast(e.message, 'error')
    } finally {
      setSyncing(false)
    }
  }
  const stop = async () => {
    try {
      await post(`/api/v1/mail/imports/${i.id}/stop`)
      reload()
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  const forget = async () => {
    try {
      await del('/api/v1/mail/imports/' + i.id)
      reload()
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  const label = i.follow
    ? (i.status === 'following' ? (i.error ? 'Retrying' : stale ? 'Stale' : 'Connected') : i.status === 'failed' ? 'Paused' : (statusName[i.status] || i.status))
    : (statusName[i.status] || i.status)
  const badge = i.follow && i.status === 'following' && (i.error || stale) ? 'badge-warn' : statusBadge[i.status]
  return (
    <div class="mi-row">
      <div class="row">
        <IconButton icon={open ? ChevronDown : ChevronRight} size={16} label="Details" onClick={() => setOpen(!open)} />
        <div class="grow">
          <div class="mi-title ellipsis">{i.username} <span class="muted">at {i.host}</span>{admin && <span class="muted"> → {i.mailbox}</span>}</div>
          <div class="mi-sub muted">
            {i.total > 0 && <span>{i.done.toLocaleString()} of {i.total.toLocaleString()} messages</span>}
            {(i.imported > 0 || !moving(i)) && <span>{i.imported.toLocaleString()} imported ({bytes(i.bytes)})</span>}
            {i.skipped > 0 && <span>{i.skipped.toLocaleString()} already here or deleted</span>}
            {i.failed > 0 && <span class="mi-bad">{i.failed} could not be imported</span>}
            {i.since && <span>since {i.since}</span>}
            {moving(i) && i.folder && <span>{i.folder}</span>}
            {!moving(i) && i.finished > 0 && <span>{i.status === 'following' ? 'checked ' : ''}{when(i.finished * 1000)}</span>}
          </div>
        </div>
        <span class={cx('badge', badge)}>{label}</span>
        {i.follow ? (
          active(i) ? (
            <>
              {i.status === 'following' && <Button icon={RefreshCw} busy={syncing} onClick={syncNow}>Sync now</Button>}
              <IconButton icon={KeyRound} label="Update password" onClick={() => onPassword(i)} />
              <Button icon={Square} onClick={stop}>Disconnect</Button>
            </>
          ) : (
            <>
              {i.hasSecret && <Button icon={RefreshCw} busy={syncing} onClick={syncNow}>Retry</Button>}
              <Button icon={KeyRound} onClick={() => onPassword(i)}>Update password</Button>
              <IconButton icon={Trash2} label="Forget this sync" onClick={forget} />
            </>
          )
        ) : active(i)
          ? <Button icon={Square} onClick={stop}>Stop</Button>
          : <>
              <Button icon={RotateCcw} onClick={() => onAgain(i)}>{i.status === 'done' ? 'Run again' : 'Continue'}</Button>
              <IconButton icon={Trash2} label="Forget this import" onClick={forget} />
            </>}
      </div>
      <div class="mi-bar"><div style={{ width: pct + '%' }} /></div>
      {i.error && <div class="form-error">{i.error}</div>}
      {open && <Problems id={i.id} key={i.status + i.done} />}
    </div>
  )
}

// The imports as last seen, kept on the device so the card paints whole;
// administrators fetch them at idle after start, so even the first visit does.
const imports = stored('os:imports')
export const loadImports = () => get('/api/v1/mail/imports').then((r) => (imports.value = r.items)).catch(() => (imports.value ||= []))

export function MailImport({ admin = false }) {
  const list = imports.value
  const [dialog, setDialog] = useState(null) // { from } while the form is open
  const [pwItem, setPwItem] = useState(null)
  const reload = loadImports
  useEffect(() => { reload() }, [])
  const running = (list || []).some(moving)
  useEffect(() => {
    if (!running) return
    const t = setInterval(reload, 2000)
    return () => clearInterval(t)
  }, [running])
  const mine = admin ? list : list?.filter((i) => i.mailbox.toLowerCase() === user.value.email.toLowerCase())
  const synced = mine?.filter((i) => i.follow) || []
  const oneShot = mine?.filter((i) => !i.follow) || []
  return (
    <div class="card mi-card">
      <div class="card-head">
        <h2>Import mail</h2>
        <Button icon={Download} onClick={() => setDialog({})}>Import from another provider</Button>
      </div>
      {mine && mine.length === 0 && <p class="muted mi-empty">Bring your mail over from your current provider: every folder, with read marks, stars and dates.</p>}
      {synced.length > 0 && (
        <>
          <div class="mi-section muted">Connected mailboxes (continuous sync)</div>
          {synced.map((i) => <ImportRow key={i.id} i={i} admin={admin} onAgain={(from) => setDialog({ from })} onPassword={setPwItem} reload={reload} />)}
        </>
      )}
      {oneShot.length > 0 && (
        <>
          {synced.length > 0 && <div class="mi-section muted">One-shot imports</div>}
          {oneShot.map((i) => <ImportRow key={i.id} i={i} admin={admin} onAgain={(from) => setDialog({ from })} onPassword={setPwItem} reload={reload} />)}
        </>
      )}
      {dialog && <StartImport admin={admin} from={dialog.from} onClose={() => setDialog(null)} onStarted={() => { setDialog(null); toast('Import started'); reload() }} />}
      {pwItem && <UpdatePasswordModal item={pwItem} onClose={() => setPwItem(null)} onSaved={() => { setPwItem(null); toast('Sync password updated'); reload() }} />}
    </div>
  )
}
