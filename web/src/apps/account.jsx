import { useEffect, useState } from 'preact/hooks'
import { signal } from '@preact/signals'
import {
  Home as HomeIcon, Mail as MailIcon, CalendarDays, MessageSquare, Video, FolderOpen, Users, Settings, Puzzle,
  ChevronUp, ChevronDown, X, Plus, GripVertical, ReplyAll, Archive, Trash2, Forward, Star, Reply, RotateCcw,
} from 'lucide-preact'
import { boot, user, org, isAdmin, customApps, patchBoot, toast, setOwnPhoto, stored } from '../lib/store.js'
import { api, post, del, refreshBoot } from '../lib/api.js'
import { Avatar, Button, Field, IconButton } from '../ui.jsx'
import { signOut } from '../lib/session.js'
import { endingSessions } from '../lib/matrix.js'
import { MailReaders } from './mail-readers.jsx'
import { installedBySlug } from '../custom-apps/registry.js'
import {
  navPins,
  DEFAULT_THREAD_ACTIONS,
  DEFAULT_THREAD_CUTOFF,
  DEFAULT_NAV_PINS,
  MAX_NAV_PINS,
  normalizeThreadActions,
  resolveNavPins,
} from '../lib/prefs.js'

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

const THREAD_ACTION_META = {
  replyAll: { label: 'Reply all', icon: ReplyAll },
  archive: { label: 'Archive', icon: Archive },
  delete: { label: 'Delete', icon: Trash2 },
  forward: { label: 'Forward', icon: Forward },
  star: { label: 'Star / unstar', icon: Star },
  unread: { label: 'Mark unread', icon: MailIcon },
  reply: { label: 'Reply to sender only', icon: Reply },
}

function NavPrefs() {
  const myApps = customApps.value.map((a) => installedBySlug[a.slug]).filter(Boolean)
  const allNav = [
    { key: 'home', label: 'Home', icon: HomeIcon },
    { key: 'mail', label: 'Mail', icon: MailIcon },
    { key: 'calendar', label: 'Calendar', icon: CalendarDays },
    { key: 'chat', label: 'Chat', icon: MessageSquare },
    { key: 'meet', label: 'Meet', icon: Video },
    { key: 'docs', label: 'Files', icon: FolderOpen },
    { key: 'contacts', label: 'Contacts', icon: Users },
    ...myApps.map((a) => ({ key: 'app:' + a.slug, label: a.name, icon: a.icon || Puzzle })),
    isAdmin.value && { key: 'admin', label: 'Admin', icon: Settings },
  ].filter(Boolean)

  const { pinned, more } = resolveNavPins(navPins.value, allNav)
  const keys = pinned.map((p) => p.key)

  const save = (next) => {
    navPins.value = next.slice(0, MAX_NAV_PINS)
  }
  const move = (idx, delta) => {
    const next = [...keys]
    const to = idx + delta
    if (to < 0 || to >= next.length) return
    ;[next[idx], next[to]] = [next[to], next[idx]]
    save(next)
  }
  const replaceOrAdd = (key) => {
    if (keys.includes(key)) return
    // Replace the last slot when already at 4, or append if fewer
    const next = keys.length >= MAX_NAV_PINS ? [...keys.slice(0, MAX_NAV_PINS - 1), key] : [...keys, key]
    save(next)
  }
  const remove = (key) => {
    const rest = keys.filter((k) => k !== key)
    const fallback = more[0]?.key
    save(fallback ? [...rest, fallback] : rest)
  }
  const isDefault = keys.length === DEFAULT_NAV_PINS.length && keys.every((k, i) => k === DEFAULT_NAV_PINS[i])

  return (
    <div class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 16 }}>
      <div class="row" style={{ justifyContent: 'space-between' }}>
        <h2>Mobile navigation bar</h2>
        {!isDefault && <Button kind="ghost" icon={RotateCcw} onClick={() => (navPins.value = null)}>Reset</Button>}
      </div>
      <p class="muted" style={{ margin: '-6px 0 0', fontSize: 13 }}>
        Choose the {MAX_NAV_PINS} apps pinned to the bottom bar on phones (this device). Everything else stays in <strong>More</strong>.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {pinned.map((it, i) => {
          const Icon = it.icon
          return (
            <div key={it.key} class="row" style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--canvas)', gap: 10 }}>
              <Icon size={16} class="muted" />
              <span class="grow" style={{ fontWeight: 550 }}>{it.label}</span>
              <span class="badge">Slot {i + 1}</span>
              <IconButton icon={ChevronUp} label="Move up" size={16} disabled={i === 0} onClick={() => move(i, -1)} />
              <IconButton icon={ChevronDown} label="Move down" size={16} disabled={i === pinned.length - 1} onClick={() => move(i, 1)} />
              <IconButton icon={X} label={`Remove ${it.label}`} size={16} disabled={more.length === 0} onClick={() => remove(it.key)} />
            </div>
          )
        })}
      </div>
      {more.length > 0 && (
        <div>
          <div class="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>In <strong>More</strong> — tap an app to pin it to the bar:</div>
          <div class="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {more.map((it) => {
              const Icon = it.icon
              return (
                <Button key={it.key} icon={Plus} onClick={() => replaceOrAdd(it.key)}>
                  <Icon size={14} />{it.label}
                </Button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function MailPrefs() {
  const v = {
    pane: 'right',
    density: 'spacious',
    swipeRight: 'archive',
    swipeLeft: 'delete',
    threadCutoff: DEFAULT_THREAD_CUTOFF,
    ...mailPrefs.value,
  }
  const order = normalizeThreadActions(v.threadActions)
  const cutoff = Math.max(1, Math.min(order.length, Number.isFinite(Number(v.threadCutoff)) ? Math.round(Number(v.threadCutoff)) : DEFAULT_THREAD_CUTOFF))
  const [dragIdx, setDragIdx] = useState(null)

  const set = (patch) => (mailPrefs.value = { ...v, ...patch })
  const moveAction = (from, to) => {
    if (to < 0 || to >= order.length || from === to) return
    const next = [...order]
    const [picked] = next.splice(from, 1)
    next.splice(to, 0, picked)
    set({ threadActions: next })
  }
  const isDefaultToolbar = cutoff === DEFAULT_THREAD_CUTOFF && order.every((id, i) => id === DEFAULT_THREAD_ACTIONS[i])

  return (
    <div class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 16, marginBottom: 16 }}>
      <h2>Mail</h2>
      <div>
        <div class="muted" style={{ fontSize: 13, marginBottom: 10 }}>Swipe gestures on touch screens (this device).</div>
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

      <div style={{ paddingTop: 14, borderTop: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div class="row" style={{ justifyContent: 'space-between' }}>
          <div>
            <h3>Conversation toolbar</h3>
            <p class="muted" style={{ fontSize: 12.5, marginTop: 2 }}>
              Drag or reorder actions and choose how many stay visible before moving into the ⋯ menu.
            </p>
          </div>
          {!isDefaultToolbar && (
            <Button kind="ghost" icon={RotateCcw} onClick={() => set({ threadActions: DEFAULT_THREAD_ACTIONS, threadCutoff: DEFAULT_THREAD_CUTOFF })}>
              Reset
            </Button>
          )}
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div class="row" style={{ justifyContent: 'space-between', fontSize: 13 }}>
            <span>Visible in top bar</span>
            <strong>{cutoff} in bar · {order.length - cutoff} in menu</strong>
          </div>
          <input
            type="range"
            min={1}
            max={order.length}
            value={cutoff}
            onInput={(e) => set({ threadCutoff: Number(e.target.value) })}
            style={{ width: '100%', accentColor: 'var(--accent)' }}
          />
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {order.map((id, i) => {
            const meta = THREAD_ACTION_META[id]
            if (!meta) return null
            const Icon = meta.icon
            const inBar = i < cutoff
            return (
              <div key={id}>
                {i === cutoff && (
                  <div class="row" style={{ gap: 8, margin: '6px 0 8px', fontSize: 11.5, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    <span style={{ flex: 1, height: 1, background: 'var(--line-strong)' }} />
                    <span>Moved to ⋯ menu</span>
                    <span style={{ flex: 1, height: 1, background: 'var(--line-strong)' }} />
                  </div>
                )}
                <div
                  class="row"
                  draggable
                  onDragStart={() => setDragIdx(i)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => { if (dragIdx != null) moveAction(dragIdx, i); setDragIdx(null) }}
                  onDragEnd={() => setDragIdx(null)}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--line)',
                    background: inBar ? 'var(--bg)' : 'var(--canvas)',
                    opacity: dragIdx === i ? 0.5 : 1,
                    gap: 8,
                    cursor: 'grab',
                  }}
                >
                  <GripVertical size={15} class="muted" />
                  <Icon size={15} class="muted" />
                  <span class="grow" style={{ fontWeight: inBar ? 550 : 450 }}>{meta.label}</span>
                  <span class={inBar ? 'badge badge-accent' : 'badge'}>{inBar ? 'In bar' : 'Menu'}</span>
                  <IconButton icon={ChevronUp} label="Move up" size={16} disabled={i === 0} onClick={() => moveAction(i, i - 1)} />
                  <IconButton icon={ChevronDown} label="Move down" size={16} disabled={i === order.length - 1} onClick={() => moveAction(i, i + 1)} />
                </div>
              </div>
            )
          })}
        </div>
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
        <NavPrefs />
        <MailPrefs />
        {!u.demo && <MailAccess u={u} />}
        <Connect view="MailImport" />
        <Connect view="Tokens" />
        <Button kind="danger" onClick={signOut}>Sign out</Button>
      </div>
    </div>
  )
}
