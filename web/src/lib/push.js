// This device's notifications while Open Suite is closed or in the
// background (server/push.go). Used by Account → Notifications and by the
// one-time prompt (apps/push-prompt.jsx). The browser is asked for
// permission only inside a click that turns something on, never before.
import { get, post } from './api.js'
import { ask, inApp } from './android.js'

export const OFF = { chat: false, calls: false, mail: false }
export const ALL = { chat: true, calls: true, mail: true }

const ios = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone
export const canPush = () => inApp || 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

// In the Android app its own connection is used instead (server/pushapp.go).
let blocked = false // refused in Android, as the last answer said

// pushLimit is what this device can't do, in one plain sentence, or ''.
export function pushLimit() {
  if (inApp) return blocked ? "Notifications are off for Open Suite in Android's settings; allow them there to turn these on." : ''
  if (!canPush()) {
    return ios() && !installed()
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

// pushPrefs reads what this device has on (OFF when it has no subscription).
export async function pushPrefs() {
  if (inApp) {
    const s = await ask('state')
    blocked = false
    return s.allowed ? { chat: s.chat, calls: s.calls, mail: s.mail } : OFF
  }
  const reg = await navigator.serviceWorker.ready
  const sub = await reg.pushManager.getSubscription()
  if (!sub) return OFF
  const [{ devices }, id] = await Promise.all([get('/api/push'), deviceId(sub.endpoint)])
  const d = devices.find((x) => x.id === id)
  return d ? { chat: d.chat, calls: d.calls, mail: d.mail } : OFF
}

// PushError is the browser refusing to register with its push service,
// which happens after permission was given. Its message says what to do;
// the browser's own reason goes on the end so a report can be traced.
// Chrome-based browsers on Android register through Google Play services,
// and Brave has its push service off by default; both fail with an
// AbortError.
export class PushError extends Error {
  constructor(e) {
    const why = e?.name === 'AbortError'
      ? "This browser couldn't reach its notification service. On Android, use Chrome with Google Play services; in Brave, turn on Settings → Privacy and security → Use Google services for push messaging."
      : "This browser couldn't set up notifications."
    super(why + ' (' + (e?.name || 'Error') + ': ' + (e?.message || e) + ')')
  }
}

// setPush makes this device's switches `next`. It returns false when the
// person did not allow notifications, and throws when it could not be done
// (a PushError when the browser's push service refused).
export async function setPush(next) {
  const any = next.chat || next.calls || next.mail
  if (inApp) {
    const s = await ask('push', next)
    blocked = any && !s.allowed
    if (blocked) return false
    if (s.failed) throw new Error('not registered')
    return true
  }
  if (any && Notification.permission !== 'granted' && (await Notification.requestPermission()) !== 'granted') return false
  const reg = await navigator.serviceWorker.ready
  let sub = await reg.pushManager.getSubscription()
  if (!sub && !any) return true
  if (!sub) {
    const { key: server } = await get('/api/push')
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(server) })
    } catch (e) {
      throw new PushError(e)
    }
  }
  await post('/api/push/subscribe', { subscription: sub.toJSON(), ...next })
  if (!any) await sub.unsubscribe()
  return true
}
