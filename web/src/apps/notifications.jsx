// Account → Notifications: what this device is told about while Open Suite
// is closed or in the background (server/push.go, lib/push.js). Each device
// chooses for itself. Its own chunk, fetched when Account opens.
import { useEffect, useState } from 'preact/hooks'
import { toast } from '../lib/store.js'
import { OFF, PushError, pushLimit, pushPrefs, setPush } from '../lib/push.js'
import { ask, inApp } from '../lib/android.js'
import { Button } from '../ui.jsx'
import './notifications.css'

const KINDS = [
  { key: 'chat', name: 'Chat', hint: 'New messages in your conversations.' },
  { key: 'calls', name: 'Calls', hint: 'When someone starts a call with you, with Join and Decline.' },
  { key: 'mail', name: 'Mail', hint: 'New mail in your Inbox.' },
]

export function Notifications() {
  const [why, setWhy] = useState(pushLimit)
  const [prefs, setPrefs] = useState(null) // null while reading
  const [busy, setBusy] = useState(false)
  const [held, setHeld] = useState(false) // Android may hold the app back to save battery

  useEffect(() => {
    if (!inApp) return
    const look = () => document.visibilityState === 'visible' && ask('state').then((s) => setHeld(!s.battery && (s.chat || s.calls || s.mail)))
    look()
    document.addEventListener('visibilitychange', look)
    return () => document.removeEventListener('visibilitychange', look)
  }, [prefs])

  useEffect(() => {
    if (why) return
    let live = true
    pushPrefs().then((p) => live && setPrefs(p), () => live && setPrefs(OFF))
    return () => (live = false)
  }, [why])

  const change = async (key, on) => {
    const next = { ...prefs, [key]: on }
    const before = prefs
    setPrefs(next) // shown at once; put back if it can't be done
    setBusy(true)
    try {
      if (!(await setPush(next))) {
        setPrefs(before)
        setWhy(pushLimit())
      }
    } catch (e) {
      setPrefs(before)
      toast(e instanceof PushError ? e.message : "Notifications couldn't be changed on this device. Try again.", 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
      <h2>Notifications</h2>
      <p class="muted" style={{ margin: 0 }}>On this device, while Open Suite is closed or in the background.</p>
      {why && <div class="demo-note">{why}</div>}
      {held && <div class="demo-note">Android may delay notifications to save battery. <Button onClick={() => ask('battery')}>Allow in the background</Button></div>}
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
