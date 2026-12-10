// Account → Notifications: what this device is told about while Open Suite
// is closed or in the background (server/push.go). Each device chooses for
// itself. The browser is asked for permission only when the person turns
// something on, never before. Its own chunk, fetched when Account opens.
import { useEffect, useState } from 'preact/hooks'
import { get, post } from '../lib/api.js'
import { toast } from '../lib/store.js'
import './notifications.css'

const KINDS = [
  { key: 'chat', name: 'Chat', hint: 'New messages in your conversations.' },
  { key: 'calls', name: 'Calls', hint: 'When someone starts a call with you, with Join and Decline.' },
  { key: 'mail', name: 'Mail', hint: 'New mail in your Inbox.' },
]
const OFF = { chat: false, calls: false, mail: false }

// What this device can do, in one plain sentence when it can't.
function limit() {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return ios && !installed
      ? 'On iPhone and iPad, notifications work once Open Suite is on your Home Screen: tap Share, then Add to Home Screen, and open it from there.'
      : "This browser can't show notifications from Open Suite."
  }
  if (Notification.permission === 'denied') return 'Notifications are blocked for this site in your browser settings; allow them there to turn these on.'
  return ''
}

async function deviceId(endpoint) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)))
  return [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const keyBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

export function Notifications() {
  const [why, setWhy] = useState(limit)
  const [prefs, setPrefs] = useState(null) // null while reading
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (why) return
    let live = true
    ;(async () => {
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.getSubscription()
      let mine = OFF
      if (sub) {
        const [{ devices }, id] = await Promise.all([get('/api/push'), deviceId(sub.endpoint)])
        const d = devices.find((x) => x.id === id)
        if (d) mine = { chat: d.chat, calls: d.calls, mail: d.mail }
      }
      if (live) setPrefs(mine)
    })().catch(() => live && setPrefs(OFF))
    return () => (live = false)
  }, [why])

  const change = async (key, on) => {
    const next = { ...prefs, [key]: on }
    const before = prefs
    setPrefs(next) // shown at once; put back if it can't be done
    setBusy(true)
    try {
      // Asked here, in the click, and only when turning something on.
      if (on && Notification.permission !== 'granted' && (await Notification.requestPermission()) !== 'granted') {
        setPrefs(before)
        setWhy(limit())
        return
      }
      const reg = await navigator.serviceWorker.ready
      let sub = await reg.pushManager.getSubscription()
      const any = next.chat || next.calls || next.mail
      if (!sub && !any) return
      if (!sub) {
        const { key: server } = await get('/api/push')
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(server) })
      }
      await post('/api/push/subscribe', { subscription: sub.toJSON(), ...next })
      if (!any) await sub.unsubscribe()
    } catch {
      setPrefs(before)
      toast("Notifications couldn't be changed on this device. Try again.", 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
      <h2>Notifications</h2>
      <p class="muted" style={{ margin: 0 }}>On this device, while Open Suite is closed or in the background.</p>
      {why && <div class="demo-note">{why}</div>}
      {!why && (
        <div class="nt-list">
          {KINDS.map((k) => (
            <label key={k.key} class={'nt-row' + (prefs ? '' : ' nt-off')}>
              <input type="checkbox" name={'notify-' + k.key} checked={!!prefs?.[k.key]} disabled={!prefs || busy} onChange={(e) => change(k.key, e.target.checked)} />
              <div><b>{k.name}</b><span>{k.hint}</span></div>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}
