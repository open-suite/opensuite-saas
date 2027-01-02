import { post } from './api.js'
import { boot, setBoot, signedOut } from './store.js'
import { wipeDevice } from './idb.js'
import { stopChat } from './matrix.js'
import { stopMail } from './mail.js'
import { stopCalendar } from './calendar.js'
import { ask, inApp } from './android.js'

let ending = false

// signOut ends the session everywhere on this device: server cookie, live
// connections and every local copy of data. The sign-in screen shows at
// once; the rest happens behind it. to is where to go next (the consent
// screen sends a person back to it, to sign in as someone else).
export async function signOut({ to = '/' } = {}) {
  ending = true
  setBoot(signedOut(boot.value))
  stopChat()
  stopMail()
  stopCalendar()
  await post('/api/logout').catch(() => {})
  await finish(to)
}

// sessionEnded is for a session the server ended (a password reset, a
// suspension, a removal): the sign-in screen is already showing, so stop
// the live connections and clear the device the same way.
export function sessionEnded() {
  if (ending) return
  ending = true
  stopChat()
  stopMail()
  stopCalendar()
  finish(location.pathname + location.search)
}

// finish removes every local copy, keeps the signed-out boot so the reload
// paints the sign-in screen at once, and reloads so nothing of the previous
// person stays in memory either.
async function finish(to) {
  const b = boot.value
  if (inApp) await ask('signedOut')
  await wipeDevice()
  setBoot(b)
  location.replace(to)
}
