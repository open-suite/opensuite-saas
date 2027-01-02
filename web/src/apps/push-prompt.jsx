// The one-time offer to turn notifications on, on Home and above the chat
// list. Without it nobody finds Account → Notifications, and a device that
// has not turned them on is never told anything. Shown until this device
// turns them on or the person says Not now; what they chose is remembered
// on the device, so the offer is decided before the first paint.
import { signal } from '@preact/signals'
import { useEffect } from 'preact/hooks'
import { BellRing } from 'lucide-preact'
import { toast } from '../lib/store.js'
import { ALL, PushError, canPush, pushLimit, pushPrefs, setPush } from '../lib/push.js'
import { inApp } from '../lib/android.js'
import { Button } from '../ui.jsx'

const KEY = 'os-push-offer' // 'done': turned on here, or not wanted
const done = signal(localStorage.getItem(KEY) === 'done')
const busy = signal(false)

function finish() {
  localStorage.setItem(KEY, 'done')
  done.value = true
}

// Shown where it can be acted on, plus on an iPhone that needs the app on
// its Home Screen first (the one thing to do there).
function offer() {
  if (done.value) return null
  const limit = pushLimit()
  if (!limit) return { can: true }
  if (/Home Screen/.test(limit)) return { can: false, text: limit }
  return null
}

export function PushPrompt({ class: cls }) {
  const o = offer()
  // A device already subscribed (turned on in Account) needs no offer.
  useEffect(() => {
    if (!o?.can || !canPush()) return
    if (inApp) return void pushPrefs().then((p) => (p.chat || p.calls || p.mail) && finish())
    navigator.serviceWorker.ready.then((r) => r.pushManager.getSubscription()).then((s) => s && finish(), () => {})
  }, [!!o])
  if (!o) return null
  const turnOn = async () => {
    busy.value = true
    try {
      if (await setPush(ALL)) {
        finish()
        toast('Notifications are on for this device. Change them in Account.')
      } else {
        finish()
        toast(pushLimit() || 'Notifications were not allowed.', 'error')
      }
    } catch (e) {
      toast(e instanceof PushError ? e.message : "Notifications couldn't be turned on. Try again.", 'error')
    } finally {
      busy.value = false
    }
  }
  return (
    <div class={'pp ' + (cls || '')}>
      <BellRing size={18} class="pp-icon" />
      <div class="pp-text">
        <b>Get notified on this device</b>
        <span>{o.can ? 'New messages, calls and mail, even when Open Suite is closed.' : o.text}</span>
      </div>
      <div class="pp-actions">
        {o.can && <Button kind="primary" busy={busy.value} onClick={turnOn}>Turn on</Button>}
        <Button class="btn-ghost" onClick={finish}>{o.can ? 'Not now' : 'OK'}</Button>
      </div>
    </div>
  )
}
