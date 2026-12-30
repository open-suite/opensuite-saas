import { useEffect, useState } from 'preact/hooks'
import { signal } from '@preact/signals'
import { boot, user, org, patchBoot, toast, setOwnPhoto, stored } from '../lib/store.js'
import { api, post, del, refreshBoot } from '../lib/api.js'
import { Avatar, Button, Field } from '../ui.jsx'
import { signOut } from '../lib/session.js'
import { endingSessions } from '../lib/matrix.js'
import { MailReaders } from './mail-readers.jsx'

// Tokens, agents' tokens, the connect-an-app screen (connect.jsx) and the
// mail import card (mailimport.jsx) are their own chunks: fetched at idle
// after start, or when one of them is opened. Each shows as soon as its own
// chunk is in; the promise resolves to the exports of both.
const connect = signal({})
let loading = null
const take = (m) => (connect.value = { ...connect.value, ...m })
export function loadConnect() {
  loading ??= Promise.all([import('./connect.jsx').then(take), import('./mailimport.jsx').then(take)]).then(() => connect.value, () => (loading = null))
  return loading
}
export function Connect({ view, fallback = null, ...props }) {
  useEffect(() => { loadConnect() }, [])
  const View = connect.value?.[view]
  return View ? <View {...props} /> : fallback
}

// The Notifications card is its own small chunk, fetched when Account opens.
const notifications = signal(null)
function Notifications() {
  useEffect(() => {
    if (!notifications.value) import('./notifications.jsx').then((m) => (notifications.value = m.Notifications), () => {})
  }, [])
  const View = notifications.value
  return View ? <View /> : null
}

// squarePicture crops a chosen picture to its middle square and shrinks it
// to 256 pixels, so what is stored is small whatever the camera made.
async function squarePicture(file) {
  const img = await createImageBitmap(file).catch(() => Promise.reject(new Error('That picture could not be read.')))
  const side = Math.min(img.width, img.height)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 256
  canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256)
  img.close()
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('That picture could not be read.'))), 'image/jpeg', 0.9))
}

// The chosen picture shows everywhere as soon as it is cropped, from the
// device; the upload goes behind, and a refusal puts the old one back.
function Picture({ u }) {
  const me = boot.value.people.find((p) => p.id === u.id)
  const choose = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const before = me?.photo || 0
    let pic
    try {
      pic = await squarePicture(file)
    } catch (err) {
      return toast(err.message, 'error')
    }
    setOwnPhoto(u.id, pic)
    try {
      await api('PUT', '/api/v1/me/photo', pic, { type: 'image/jpeg' })
      refreshBoot()
    } catch (err) {
      setOwnPhoto(u.id, null, before)
      toast(err.message, 'error')
    }
  }
  const remove = async () => {
    const before = me.photo
    setOwnPhoto(u.id, null)
    try {
      await del('/api/v1/me/photo')
      refreshBoot()
    } catch (err) {
      setOwnPhoto(u.id, null, before)
      toast(err.message, 'error')
    }
  }
  return (
    <div class="row" style={{ gap: 14, flexWrap: 'wrap' }}>
      <Avatar name={u.name} id={u.id} size={64} />
      <label class="btn btn-default" style={{ cursor: 'pointer' }}>
        {me?.photo ? 'Change picture' : 'Add a picture'}
        <input type="file" accept="image/*" hidden onChange={choose} />
      </label>
      {me?.photo > 0 && <Button onClick={remove}>Remove</Button>}
    </div>
  )
}

// MailAccess: who else can read this person's mail (delegation), and a way
// to change it.
function MailAccess({ u }) {
  const [open, setOpen] = useState(false)
  const ids = boot.value?.mailReaders?.[u.id] || []
  const names = ids.map((id) => boot.value.people.find((p) => p.id === id)?.name).filter(Boolean)
  return (
    <div class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
      <h2>Mail access</h2>
      <p class="muted" style={{ margin: 0 }}>{names.length ? 'Can read your mail: ' + names.join(', ') + '.' : 'Nobody else can read your mail.'}</p>
      <div><Button onClick={() => setOpen(true)}>Choose who can read it</Button></div>
      {open && <MailReaders person={u} onClose={() => setOpen(false)} />}
    </div>
  )
}

const mailPrefs = stored('os:mail-view')
const SWIPE_OPTS = [
  ['archive', 'Archive'],
  ['delete', 'Delete'],
  ['read', 'Mark read / unread'],
  ['star', 'Star / unstar'],
  ['none', 'Off'],
]

function MailPrefs() {
  const v = { pane: 'right', density: 'spacious', swipeRight: 'archive', swipeLeft: 'delete', ...mailPrefs.value }
  const set = (patch) => (mailPrefs.value = { ...v, ...patch })
  return (
    <div class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 16 }}>
      <h2>Mail</h2>
      <p class="muted" style={{ margin: '-6px 0 0', fontSize: 13 }}>Swipe gestures on touch screens (this device).</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
        <Field label="Swipe right">
          <select class="select" value={v.swipeRight} onChange={(e) => set({ swipeRight: e.target.value })}>
            {SWIPE_OPTS.map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
          </select>
        </Field>
        <Field label="Swipe left">
          <select class="select" value={v.swipeLeft} onChange={(e) => set({ swipeLeft: e.target.value })}>
            {SWIPE_OPTS.map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
          </select>
        </Field>
      </div>
    </div>
  )
}

export function Account() {
  const u = user.value
  const [name, setName] = useState(u.name)
  const [pw, setPw] = useState({ current: '', password: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // The new name shows at once and is sent behind; a refusal puts it back.
  const named = (n) => patchBoot({ user: { ...user.value, name: n }, people: boot.value.people.map((p) => (p.id === u.id ? { ...p, name: n } : p)) })
  const saveName = async (e) => {
    e.preventDefault()
    const clean = name.trim()
    const before = u.name
    named(clean)
    toast('Name updated')
    try {
      await post('/api/account/profile', { name: clean })
    } catch (err) {
      named(before)
      toast(err.message, 'error')
    }
  }
  // The password is checked on the server; the button says so meanwhile.
  const savePw = async (e) => {
    e.preventDefault()
    if (pw.password === pw.current) return setError('Choose a password different from your current one.')
    setError('')
    setBusy(true)
    try {
      await endingSessions(() => post('/api/account/password', pw))
      setPw({ current: '', password: '' })
      toast('Password changed. Other devices were signed out.')
    } catch (err) {
      setError(err.message)
    }
    setBusy(false)
  }
  return (
    <div class="page">
      <div class="page-inner" style={{ maxWidth: 620 }}>
        <div class="page-head">
          <Avatar name={u.name} id={u.id} size={52} />
          <div class="grow">
            <h1>{u.name}</h1>
            <p class="muted">{u.email} · {org.value.name}</p>
          </div>
        </div>
        <form class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 16 }} onSubmit={saveName}>
          <h2>Profile</h2>
          <Picture u={u} />
          {u.demo ? (
            <div class="demo-note">In the demo, everyone signs in as {u.name}, so the name stays as it is. You can try a picture: the demo is put back every morning.</div>
          ) : (
            <>
              <Field label="Name"><input class="input" value={name} onInput={(e) => setName(e.target.value)} required /></Field>
              <div><Button kind="primary" type="submit" disabled={!name.trim() || name.trim() === u.name}>Save</Button></div>
            </>
          )}
        </form>
        <form class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 16 }} onSubmit={savePw}>
          <h2>Password</h2>
          {u.demo ? (
            <div class="demo-note">The demo's password is shared with everyone trying it, so it can't be changed here. In your own organisation, this is where you change yours.</div>
          ) : (
            <>
              {error && <div class="form-error">{error}</div>}
              <Field label="Current password"><input class="input" type="password" autocomplete="current-password" value={pw.current} onInput={(e) => setPw({ ...pw, current: e.target.value })} required /></Field>
              <Field label="New password" hint="At least 10 characters."><input class="input" type="password" autocomplete="new-password" minlength={10} value={pw.password} onInput={(e) => setPw({ ...pw, password: e.target.value })} required /></Field>
              <div><Button kind="primary" type="submit" busy={busy}>Change password</Button></div>
            </>
          )}
        </form>
        <Notifications />
        <MailPrefs />
        {!u.demo && <MailAccess u={u} />}
        <Connect view="MailImport" />
        <Connect view="Tokens" />
        <Button kind="danger" onClick={signOut}>Sign out</Button>
      </div>
    </div>
  )
}
