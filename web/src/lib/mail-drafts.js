// Messages being written. Each belongs to the mailbox it goes from, not to the
// window it is written in, so closing the window, losing the connection or
// losing the page takes nothing away:
//
// - What is typed is on the device a moment later (change), with the files
//   added to it, and stays there until the server has all of it.
// - The server keeps the draft in Drafts (save). A message cannot be edited
//   there, so each save is a new one that replaces the last. A save whose
//   answer never came may have been made: it carries a mark of its own, and
//   the next one asks for that mark first and replaces what it finds, so
//   there is never a second copy.
// - Saves and uploads that could not reach the server are tried again when
//   the connection is back, after 2, 5 and then every 15 seconds, and the next time the
//   app starts. Only a refusal (4xx) is told and left.
//
// A draft also carries a mark that stays the same through every save, on
// every device, by which a device still showing an old copy finds the newer.
import { signal } from '@preact/signals'
import { kvGet, kvSet, kvDel, kvKeys } from './idb.js'
import { boot, toast } from './store.js'
import { newId } from './util.js'
import { hold } from './lock.js'
import { setTransfer } from './progress.js'

// How far a file's upload is, in lib/progress.js transfers. Not part of the
// file's own state: that is written to the device each time it changes.
export const uploadKey = (fid) => 'att-up:' + fid

const RETRY = [2e3, 5e3, 15e3] // a line just back often drops the first request
const SAVE_WAIT = 30e3 // a save is small: no answer by then is none

const draftMark = (key) => 'os-draft-' + key
const saveMark = (t) => 'os-save-' + t
const keyOf = (email) => Object.keys(email?.keywords || {}).find((k) => k.startsWith('os-draft-'))?.slice(9)

// refused: the server answered and will say the same again. Anything else
// (no answer, a fault, signed out for the moment) is worth another try.
export const refused = (e) => e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status)

// tools: what the mailbox (lib/mail.js) lends: call, store, showLocal, settle,
// draftEmail, bumpDrafts, putFile(source) to put a file in the mailbox, and
// takeUpAfter(lock) to restore again once another tab lets go of a draft.
export function makeDrafts(box, { call, store, showLocal, settle, draftEmail, bumpDrafts, putFile, takeUpAfter }) {
  const all = new Map() // uid -> draft
  const record = (d) => `${store()}:draft:${d.uid}`
  const fileRecord = (d, f) => `${store()}:draft-file:${d.uid}:${f.fid}`
  let timer = 0
  let tries = 0

  const make = (fields) => {
    const d = {
      uid: newId(), key: newId(), m: null,
      files: signal([]), // { fid, name, type, size, source, blobId once it is in the mailbox, state: '' | 'uploading' | 'waiting' }
      state: signal('saved'), // 'saved' | 'saving' | 'held' (on the device only) | 'refused'
      olds: [], // the server's copies the next save replaces, the current one last
      unsure: null, // the mark of a save whose answer never came
      rev: 0, saved: 0, // what was last written, and what of it the server has
      shown: null, // its row on screen
      open: false, gone: false, saving: null, abort: null,
      ...fields,
    }
    all.set(d.uid, d)
    // This page's alone: another tab leaves the device's record of it be.
    d.lock ??= hold('os-draft-' + d.uid)
    return d
  }

  // --- on the device ---

  const write = (d) => kvSet(record(d), {
    user: boot.value?.mail?.address, uid: d.uid, key: d.key, m: d.m, olds: d.olds, unsure: d.unsure, gone: d.gone,
    // A file's bytes have a record of their own, written once.
    files: d.files.value.map(({ source, state, ...f }) => ({ ...f, source: source?.file ? { file: true } : source })),
  })
  const forgetFile = (d, f) => f.source?.file && kvDel(fileRecord(d, f))

  // drop: nothing of it is left to do here.
  const drop = async (d) => {
    all.delete(d.uid)
    await kvDel(record(d))
    d.files.value.forEach((f) => forgetFile(d, f))
    ;(await d.lock)?.()
  }
  // tidy lets go of a closed draft once the server has all of it.
  const tidy = (d) => {
    if (!d.open && !d.gone && !d.saving && d.rev === d.saved && !d.files.value.some((f) => f.state)) drop(d)
  }

  // --- on the server ---

  const made = async (t, signal) => (await call([['Email/query', { filter: { hasKeyword: saveMark(t) } }]], { signal }))[0].ids || []

  function show(d) {
    const fresh = !d.shown && !d.olds.length
    if (d.shown) box.hide(d.shown)
    d.shown = showLocal(emailOf(d), { ...d.m, attachments: d.files.value }, box.byRole('drafts')?.id, { $draft: true, $seen: true })
    if (fresh) bumpDrafts(1)
  }
  const emailOf = (d) => {
    const email = draftEmail({ ...d.m, attachments: d.files.value.filter((f) => !f.state) })
    email.keywords[draftMark(d.key)] = true
    return email
  }

  // save brings the server up to date. It resolves to the id of the server's
  // copy, or null while it has not got the latest.
  const save = (d) => (d.saving ??= run(d).finally(() => {
    d.saving = d.abort = null
    tidy(d)
  }))
  async function run(d) {
    while (!d.gone && d.rev !== d.saved) {
      // Written before this device knows the mailbox's folders (something
      // shared into the app as it starts): it waits on the device for them.
      if (!box.byRole('drafts')) {
        d.state.value = 'held'
        later()
        return null
      }
      const rev = d.rev
      show(d)
      if (d.state.value === 'saved') d.state.value = 'saving'
      const local = d.shown
      try {
        if (!navigator.onLine) throw Object.assign(new Error('offline'), { status: 0 })
        d.abort = new AbortController()
        const { signal } = d.abort
        const stop = setTimeout(() => d.abort?.abort(), SAVE_WAIT)
        let set
        try {
          const sure = !d.unsure
          if (d.unsure) {
            d.olds.push(...(await made(d.unsure, signal)).filter((id) => !d.olds.includes(id)))
            d.unsure = null
          }
          if (d.gone) return null
          const email = emailOf(d)
          const t = newId()
          email.keywords[saveMark(t)] = true
          const olds = [...d.olds]
          d.unsure = t
          await write(d)
          ;[set] = await call([['Email/set', { create: { d: email }, ...(olds.length ? { destroy: olds } : {}) }]], { signal })
          if (set.notCreated?.d) throw Object.assign(new Error(set.notCreated.d.description || "That draft couldn't be saved."), { status: 400 })
          if (sure && olds.length && set.notDestroyed?.[olds[olds.length - 1]]?.type === 'notFound') toast('This draft was also changed or sent on another device. Your version is in Drafts.')
        } finally {
          clearTimeout(stop)
        }
        const { id, threadId } = set.created.d
        d.olds = [id]
        d.unsure = null
        d.saved = rev
        tries = 0
        settle(local, id, threadId)
        if (d.shown === local) d.shown = id
        box.changed()
      } catch (e) {
        if (d.gone) return null
        // Its row stays, and so does the device's copy.
        if (refused(e)) {
          d.unsure = null
          d.state.value = 'refused'
          toast(e.message, 'error')
        } else {
          d.state.value = 'held'
          later()
        }
        write(d)
        return null
      }
    }
    if (d.gone) return null
    d.state.value = 'saved'
    if (d.files.value.some((f) => f.state)) await write(d)
    // Typed meanwhile: that is on the device, and the next save's.
    else if (d.rev === d.saved) await kvDel(record(d))
    return d.olds[d.olds.length - 1] || null
  }

  // remove takes a discarded draft off the server, whenever it can be reached.
  async function remove(d) {
    await d.saving
    try {
      if (d.unsure) d.olds.push(...(await made(d.unsure)))
      d.unsure = null
      if (d.olds.length) {
        await call([['Email/set', { destroy: d.olds }]])
        box.changed()
      }
    } catch (e) {
      if (!refused(e)) return later()
    }
    drop(d)
  }

  // --- files ---

  const setFile = (d, fid, f) => (d.files.value = d.files.value.flatMap((x) => (x.fid !== fid ? [x] : f ? [{ ...x, ...f }] : [])))
  async function upload(d, { fid, name, source }) {
    setFile(d, fid, { state: 'uploading' })
    try {
      const up = await putFile(source, (loaded, total) => setTransfer(uploadKey(fid), { loaded, total }))
      if (d.gone || !d.files.value.some((f) => f.fid === fid)) return // taken off meanwhile
      setFile(d, fid, { ...up, name: up.name || name, state: '' })
      forgetFile(d, { fid, source })
      changed(d)
      await save(d)
    } catch (e) {
      if (d.gone) return
      if (refused(e)) {
        setFile(d, fid, null)
        forgetFile(d, { fid, source })
        toast(`${name}: ${e.message}`, 'error')
        changed(d)
        return
      }
      // Kept, and said on the file itself: one lost connection is one thing
      // that happened, however many files were going up.
      setFile(d, fid, { state: 'waiting' })
      later()
    } finally {
      setTransfer(uploadKey(fid), null)
    }
    tidy(d)
  }

  const changed = (d) => {
    d.rev++
    return write(d)
  }

  // --- trying again ---

  function later() {
    timer ||= setTimeout(again, RETRY[Math.min(tries++, RETRY.length - 1)])
  }
  function again() {
    clearTimeout(timer)
    timer = 0
    if (!navigator.onLine) return
    for (const d of all.values()) {
      if (d.taken) continue
      if (d.gone) remove(d)
      else {
        if (d.rev !== d.saved && d.state.value === 'held') save(d)
        d.files.value.filter((f) => f.state === 'waiting').forEach((f) => upload(d, f))
      }
    }
  }
  addEventListener('online', () => {
    tries = 0
    again()
  })
  // A request under way when the connection goes may hang for minutes.
  addEventListener('offline', () => all.forEach((d) => d.abort?.abort()))

  // restore takes up what the page before this one left (or a tab since
  // closed). sending: drafts already handed to the outbox.
  let restoring = null
  const restore = (sending) => (restoring ??= (async () => {
    if (!box.byRole('drafts')) return
    for (const at of await kvKeys(`${store()}:draft:`)) {
      const uid = at.slice(at.lastIndexOf(':') + 1)
      if (all.has(uid)) continue
      const lock = await hold('os-draft-' + uid)
      if (!lock) {
        takeUpAfter('os-draft-' + uid) // open in another tab, or one just closing
        continue
      }
      const r = await kvGet(at)
      if (!r || r.user !== boot.value?.mail?.address) {
        lock()
        continue
      }
      const files = await Promise.all(r.files.map(async (f) => {
        if (!f.source?.file) return { ...f, state: f.blobId ? '' : 'waiting' }
        const file = f.blobId ? null : await kvGet(`${store()}:draft-file:${uid}:${f.fid}`)
        if (!f.blobId && !file) toast(`"${f.name}" could not be kept. Attach it again.`, 'error')
        return f.blobId ? { ...f, source: null, state: '' } : file && { ...f, source: { file }, state: 'waiting' }
      }))
      const d = make({ ...r, files: signal(files.filter(Boolean)), rev: 1, state: signal('held'), lock: Promise.resolve(lock) })
      if (sending(uid)) {
        drop(d)
        continue
      }
      if (!d.gone) show(d)
    }
    again()
  })().finally(() => (restoring = null)))

  return {
    restore,
    again,
    // open starts a message, or takes up one from Drafts (id, and its email).
    open({ id, email, m = null, files = [] } = {}) {
      const d = make({ m, olds: id ? [id] : [], shown: id || null, open: true })
      const key = keyOf(email)
      if (key) d.key = key
      d.files.value = files.map((f) => ({ ...f, fid: newId(6), state: '' }))
      return d
    },
    // reopen: a window has it (again). The one before may have just let it go.
    reopen(d) {
      d.open = true
      if (all.has(d.uid)) return
      all.set(d.uid, d)
      d.lock = hold('os-draft-' + d.uid, true) // another tab may be looking whether it is free
    },
    // find: the draft a row of Drafts stands for, when it is one of these.
    find: (id) => [...all.values()].find((d) => !d.gone && (d.shown === id || d.olds.includes(id))) || null,
    // stale: a server's copy whose newer text is on this device.
    stale: (id) => [...all.values()].some((d) => d.olds.includes(id) && (d.gone || d.shown !== id)),
    save,
    // change takes the message as it is now, and keeps it on the device.
    change(d, m) {
      d.m = m
      return changed(d)
    },
    // close: the window is gone; what is left to do goes on without it.
    close(d) {
      d.open = false
      if (d.rev !== d.saved) return save(d)
      tidy(d)
      return Promise.resolve(d.olds[d.olds.length - 1] || null)
    },
    // discard throws it away, here at once.
    discard(d) {
      d.gone = true
      d.open = false
      if (d.shown) box.hide(d.shown)
      if (!d.olds.length && !d.unsure && !d.saving) return drop(d)
      write(d)
      return remove(d)
    },
    // attach adds a file: source is { file }, { node } (from Files) or
    // { mail, group } (one a message in a mailbox carries).
    async attach(d, source) {
      const { name, size, type, mime } = source.file || source.node || source.mail
      const f = { fid: newId(6), name, size, type: type || mime || '', source, state: 'uploading' }
      d.files.value = [...d.files.value, f]
      if (source.file) await kvSet(fileRecord(d, f), source.file)
      await changed(d)
      return upload(d, f)
    },
    detach(d, f) {
      setFile(d, f.fid, null)
      forgetFile(d, f)
      changed(d)
    },
    retry: (d) => d.files.value.filter((f) => f.state === 'waiting').forEach((f) => upload(d, f)),
    // latest asks whether the server's copy a draft was taken up from is still
    // the last one. It resolves to the newer message (one written on another
    // device), or null.
    async latest(d) {
      const id = d.olds[d.olds.length - 1]
      const [g, q] = await call([['Email/get', { ids: [id], properties: ['id'] }], ['Email/query', { filter: { hasKeyword: draftMark(d.key) }, sort: [{ property: 'receivedAt', isAscending: false }] }]])
      if (!g.notFound?.includes(id) || !q.ids?.length || d.olds[d.olds.length - 1] !== id) return null
      return box.fetchEmail(q.ids[0])
    },
    // renew: an untouched draft becomes that newer message.
    renew(d, email, files) {
      if (d.shown) box.hide(d.shown)
      d.olds = [email.id]
      d.shown = email.id
      d.files.value = files.map((f) => ({ ...f, fid: newId(6), state: '' }))
    },
    // take hands it over to be sent: it is saved no more. settled resolves
    // once a save on its way has landed, or has had its time; until then what
    // it may leave on the server is in olds and unsure. sent: the outbox has
    // it on the device, so the draft's own record can go.
    take(d) {
      d.gone = d.taken = true
      d.open = false
      if (d.shown) box.hide(d.shown)
      const t = setTimeout(() => d.abort?.abort(), 4000)
      return {
        left: () => ({ olds: [...d.olds], unsure: d.unsure }),
        settled: Promise.resolve(d.saving).then(() => clearTimeout(t)),
        sent: () => drop(d),
      }
    },
    // back: it was not sent after all. It is a draft again, as it was written.
    back({ draft, m, files, olds = [], unsure = null }) {
      const d = draft && all.has(draft.uid) ? draft : make({ key: draft?.key || newId(), m: draft?.m || m })
      if (!draft) d.files.value = (files || []).map((f) => ({ ...f, fid: newId(6), state: '' }))
      else if (d !== draft) d.files.value = draft.files.value
      Object.assign(d, { gone: false, taken: false, shown: null, olds: [...new Set([...d.olds, ...olds])], unsure: unsure || d.unsure })
      changed(d)
      save(d)
      return d
    },
  }
}
