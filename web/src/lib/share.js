// What another app shared with Open Suite, on its way to a conversation, a
// new mail or Files (apps/share.jsx). The Android app hands it over
// (lib/android.js); an installed web app gets it as a form its service
// worker keeps (sw.js, share_target in the manifest).
import { ask, inApp } from './android.js'

const KEPT = 'os-shared'

// takeShared resolves to { text, subject, files } or null.
export async function takeShared() {
  if (inApp) {
    const { shared } = await ask('shared')
    if (!shared) return null
    const files = await Promise.all(shared.files.map(async (f) => {
      const res = await fetch(f.url)
      if (!res.ok) throw new Error(f.name + " couldn't be read from the app that shared it.")
      return new File([await res.blob()], f.name, { type: f.type })
    }))
    return tidy(shared.text, shared.subject, files)
  }
  const c = await globalThis.caches?.open(KEPT)
  const meta = await (await c?.match('/meta'))?.json()
  if (!meta) return null
  const files = await Promise.all(meta.files.map(async (f, i) => new File([await (await c.match('/file/' + i)).blob()], f.name, { type: f.type })))
  return tidy([meta.text, meta.url].filter(Boolean).join('\n'), meta.title, files)
}

// A browser shares a page as its title and its address; some put the title
// in the text as well.
const tidy = (text = '', subject = '', files = []) => (text || subject || files.length ? { text: text.trim(), subject: subject.trim(), files } : null)

// dropShared forgets it, once it is on its way or not wanted.
export function dropShared() {
  if (inApp) ask('sharedDone')
  else globalThis.caches?.delete(KEPT)
}

// For a new mail, which Mail opens itself (?compose=shared).
let mail = null
export const mailShared = (s) => { mail = s }
export function takeMailShared() {
  const s = mail
  mail = null
  return s
}
