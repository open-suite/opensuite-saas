// Chat data layer: a compact Matrix client that talks to the homeserver on
// our own origin with the token the suite issued. State is kept on the device
// so chat paints from local data and then catches up.
import { signal } from '@preact/signals'
import { boot, patchBoot, peopleByMx, unread } from './store.js'
import { get, post } from './api.js'
import { fetchBlob, sendBlob } from './progress.js'
import { kvGet, kvSet, kvDel } from './idb.js'
import { debounce, idle } from './util.js'
import { beforeUpdate } from './update.js'
import { picturesIn } from './chat-view.js'
import { draftKey, moveDraft, restoreDrafts, keepOut, dropOut } from './chat-drafts.js'
import { toEvent, contentOf, absorb, restore, patchSent, slim, inviterOf, shownName } from './chat-rel.js'

// { [roomId]: room } where room = { id, name, members, timeline, unread, prev,
// typing, ts } plus the threads, reactions and edits of lib/chat-rel.js
export const rooms = signal({})
export const chatReady = signal(false)
// { [roomId]: true } for conversations whose notifications are off. They are
// the chat engine's push rules, so the engine itself keeps quiet about them
// (no notification reaches any device) and every device shows the same.
export const muted = signal({})

let since = null
let running = false
let abort = null
let txn = 0
// known settles once the rooms are known (from the device or the first sync),
// so a first message to someone never makes a second room with them.
let knew
let known = new Promise((r) => (knew = r))
const KEEP = 60 // events per room kept on the device
// Where chat is kept on the device. Tabs still running an older build share
// the device and keep writing their own copy, so whenever what an older
// build keeps would be wrong for this one (it ignored deletions and edits
// before -2, and messages with several files before -3), the name changes
// and the older copy is never read.
const STORE = 'chat-3'

const me = () => boot.value?.chat?.userId
const base = '/_matrix/client/v3'

// Set while this page replaces the person's chat sessions: requests wait
// for the new token instead of going out with the one being ended.
let held = null

async function renew(bad) {
  const fresh = await post('/api/chat/token', { bad }, { passive: true })
  patchBoot({ chat: { ...boot.value.chat, token: fresh.token, ready: true } })
}

// endingSessions wraps a request that ends the person's sessions and keeps
// this one (a changed password). Their chat sessions end with them, this
// page's too, so chat waits for the request and goes on with the token the
// server has for them after it.
export async function endingSessions(request) {
  let release
  held = new Promise((r) => (release = r))
  abort?.abort()
  try {
    return await request()
  } finally {
    if (boot.value?.chat?.ready) await renew().catch(() => {})
    held = null
    release()
  }
}

export async function mx(method, path, body, raw) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await held
    const token = boot.value?.chat?.token
    const res = await fetch(path.startsWith('/_matrix') ? path : base + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body && !raw ? { 'Content-Type': 'application/json' } : {}) },
      body: raw ? body : body ? JSON.stringify(body) : undefined,
      signal: method === 'GET' && path.startsWith('/sync') ? abort?.signal : undefined,
    })
    if (res.status === 401 && attempt === 0) {
      // The chat sessions were ended (a sign-out on another device, a changed
      // or reset password): fetch the current token.
      await renew(token)
      continue
    }
    if (!res.ok) throw new Error('chat ' + res.status)
    return raw === 'blob' ? res.blob() : res.json()
  }
}

const persist = debounce(() => {
  const kept = {}
  for (const [id, r] of Object.entries(rooms.value)) {
    if (r.draft) continue
    kept[id] = slim(r, KEEP)
  }
  kvSet(STORE, { since, rooms: kept, user: me(), muted: muted.value })
}, 800)

// mutedIn reads the conversations kept quiet from the push rules: a rule
// named after the room that does nothing when it matches (as other Matrix
// apps write it), or a room rule that says not to notify.
function mutedIn(rules) {
  const out = {}
  const quiet = (r) => r.enabled !== false && (!r.actions?.length || r.actions.includes('dont_notify'))
  for (const r of rules?.global?.override || []) if (r.rule_id?.startsWith('!') && quiet(r)) out[r.rule_id] = true
  for (const r of rules?.global?.room || []) if (r.rule_id?.startsWith('!') && quiet(r)) out[r.rule_id] = true
  return out
}

// setMuted turns a conversation's notifications off or on, at once on screen
// and then on the server; a refusal puts it back.
export async function setMuted(roomId, on) {
  const before = muted.value
  const next = { ...before }
  if (on) next[roomId] = true
  else delete next[roomId]
  muted.value = next
  persist()
  const path = `/pushrules/global/override/${encodeURIComponent(roomId)}`
  const rule = { conditions: [{ kind: 'event_match', key: 'room_id', pattern: roomId }], actions: [] }
  try {
    if (on) {
      // An account made at sign-in has no push rules yet, and the engine
      // refuses to add to them (404) until they have been read once, which
      // makes them.
      await mx('PUT', path, rule).catch(async (e) => {
        if (e.message !== 'chat 404') throw e
        await mx('GET', '/pushrules/global/')
        await mx('PUT', path, rule)
      })
    } else {
      await mx('DELETE', path).catch(() => {})
      await mx('DELETE', `/pushrules/global/room/${encodeURIComponent(roomId)}`).catch(() => {})
    }
  } catch (e) {
    muted.value = before
    persist()
    throw e
  }
}

// A conversation read here needs no notification on this device any more.
function clearNotes(roomId) {
  navigator.serviceWorker?.getRegistration?.().then((reg) => reg?.getNotifications({ tag: 'chat:' + roomId })).then((ns) => ns?.forEach((n) => n.close())).catch(() => {})
}

function commit(next) {
  rooms.value = next
  unread.value = { ...unread.value, chat: Object.values(next).reduce((n, r) => n + (r.unread || 0), 0) }
  persist()
}

export function nameOf(mxid, room) {
  return shownName(peopleByMx.value[mxid], mxid, room?.members?.[mxid]?.name)
}

// A room without a name is a direct conversation: title it by who is in it.
export function roomTitle(room) {
  if (room.name) return room.name
  const others = Object.keys(room.members || {}).filter((m) => m !== me() && room.members[m].in)
  if (!others.length) return 'Just you'
  return others.map((m) => nameOf(m, room)).join(', ')
}

export function directPeer(room) {
  if (room.name) return null
  const others = Object.keys(room.members || {}).filter((m) => m !== me() && room.members[m].in)
  return others.length === 1 ? others[0] : null
}

// A message in the main conversation (not a thread reply, reaction, edit or
// deletion) moves the room up the list.
const inMain = (e) => !e.thread && (e.kind === 'text' || e.kind === 'files' || e.kind === 'note')

function applyState(room, ev) {
  if (ev.type === 'm.room.name') room.name = ev.content?.name || ''
  if (ev.type === 'm.room.member' && ev.state_key) {
    const m = ev.content?.membership
    room.members = { ...room.members, [ev.state_key]: { name: ev.content?.displayname || '', in: m === 'join' || m === 'invite' } }
  }
}

function applySync(data) {
  const rules = data.account_data?.events?.find((e) => e.type === 'm.push_rules')
  if (rules) muted.value = mutedIn(rules.content)
  const next = { ...rooms.value }
  for (const [id, j] of Object.entries(data.rooms?.join || {})) {
    let room = { id, name: '', members: {}, timeline: [], unread: 0, typing: [], ts: 0, ...next[id] }
    for (const ev of j.state?.events || []) applyState(room, ev)
    // A gap: what was shown no longer joins up with what comes next. Threads,
    // reactions and edits are kept, as they are filed by message, and so is
    // what has not been sent yet.
    if (j.timeline?.limited) room.timeline = room.timeline.filter((e) => e.pending)
    if (j.timeline?.limited || !room.prev) room.prev = j.timeline?.prev_batch || room.prev
    const fresh = []
    for (const ev of j.timeline?.events || []) {
      if (ev.state_key !== undefined) applyState(room, ev)
      const e = toEvent(ev)
      if (e) fresh.push(e)
    }
    for (const e of fresh) if (outbox.has(e.txn)) forget(e.txn) // its answer got lost, the message did not
    // Local echoes the server has now confirmed are replaced in place.
    room = absorb(room, fresh)
    const main = fresh.filter(inMain)
    if (main.length) room.ts = main[main.length - 1].ts || room.ts
    if (j.unread_notifications) room.unread = j.unread_notifications.notification_count || 0
    // Whoever just sent a message has, by definition, stopped typing.
    const said = fresh.filter((e) => e.body !== undefined && e.kind !== 'edit')
    if (said.length && room.typing?.length) room.typing = room.typing.filter((u) => !said.some((e) => e.sender === u))
    for (const ev of j.ephemeral?.events || []) {
      if (ev.type !== 'm.typing') continue
      room.typing = (ev.content?.user_ids || []).filter((u) => u !== me())
      if (room.typing.length) expireTyping(id)
    }
    // Members the server names as the faces of the room (direct chats).
    for (const hero of j.summary?.['m.heroes'] || []) {
      if (!room.members[hero]) room.members = { ...room.members, [hero]: { name: '', in: true } }
    }
    if (!room.ts) room.ts = Date.now()
    next[id] = room
  }
  for (const id of Object.keys(data.rooms?.leave || {})) delete next[id]
  // Invitations from colleagues are accepted on arrival: no inbox of invites.
  // The room is shown at once, so the person invited never starts a second
  // conversation with someone who has just written to them. An invitation
  // from anyone else is never shown (decide).
  for (const [id, inv] of Object.entries(data.rooms?.invite || {})) {
    if (next[id] || joining.has(id)) continue
    const events = inv.invite_state?.events || []
    if (!peopleByMx.value[inviterOf(events, me())]) {
      unsure.set(id, events)
      continue
    }
    next[id] = invitedRoom(id, events)
    joining.add(id)
    mx('POST', `/join/${encodeURIComponent(id)}`, {})
      .then(() => recent(id))
      .catch(() => {})
      .finally(() => joining.delete(id))
  }
  commit(next)
  for (const [id, events] of unsure) decide(id, events)
}

// invitedRoom is a conversation as its invitation shows it.
function invitedRoom(id, events) {
  const from = inviterOf(events, me())
  const name = events.find((e) => e.type === 'm.room.name')?.content?.name || ''
  const members = { [me()]: { name: '', in: true } }
  for (const e of events) if (e.type === 'm.room.member' && e.state_key !== me()) members[e.state_key] = { name: e.content?.displayname || '', in: true }
  if (from && !members[from]) members[from] = { name: '', in: true }
  return { id, name, members, timeline: [], unread: 1, typing: [], ts: Date.now() }
}

// Invitations whose sender is not among the colleagues this device knows,
// by room. The chat server lets any of its accounts invite any other,
// whatever their organisation, so such an invitation is turned down and
// never shown. The sender may also be a colleague added since this page
// loaded: the server is asked who is in the organisation first. Without an
// answer (offline) the invitation waits, and is decided at the next sync.
const unsure = new Map()

async function decide(id, events) {
  if (joining.has(id)) return
  joining.add(id)
  try {
    const from = inviterOf(events, me())
    if (from) {
      const fresh = await get('/api/boot', { quiet: true })
      if (!fresh.user) return
      patchBoot({ people: fresh.people })
    }
    unsure.delete(id)
    if (peopleByMx.value[from]) {
      if (!rooms.value[id]) commit({ ...rooms.value, [id]: invitedRoom(id, events) })
      await mx('POST', `/join/${encodeURIComponent(id)}`, {})
      await recent(id)
    } else {
      await mx('POST', `/rooms/${encodeURIComponent(id)}/leave`, {})
    }
  } catch {
    // Who is in the organisation is not known yet: decided at the next sync.
  } finally {
    joining.delete(id)
  }
}

// recent fetches what was said in a room before we joined it. The sync only
// brings what happens after the join: the first message of a new direct
// conversation is usually sent while its invite is still on the way.
async function recent(id) {
  const data = await mx('GET', `/rooms/${encodeURIComponent(id)}/messages?dir=b&limit=40`)
  const got = (data.chunk || []).map(toEvent).filter(Boolean).reverse()
  const cur = rooms.value[id]
  if (!cur || !got.length) return
  const room = absorb(cur, got)
  const last = room.timeline[room.timeline.length - 1]
  commit({ ...rooms.value, [id]: { ...room, prev: data.end || null, ts: Math.max(cur.ts, last?.ts || 0) } })
}

const joining = new Set()

// A "typing" notice is only good for a few seconds; never let one linger if
// the all-clear from the server is missed.
const typingTimers = new Map()
function expireTyping(id) {
  clearTimeout(typingTimers.get(id))
  typingTimers.set(id, setTimeout(() => {
    const room = rooms.value[id]
    if (room?.typing?.length) commit({ ...rooms.value, [id]: { ...room, typing: [] } })
  }, 8000))
}

const filter = JSON.stringify({
  // Full membership: who is in a room decides its title and whether it is a
  // direct conversation, so it must be complete, not inferred from senders.
  room: { timeline: { limit: 40 }, state: { lazy_load_members: false }, account_data: { types: [] } },
  presence: { types: [] },
  account_data: { types: ['m.push_rules'] },
})

async function loop() {
  let backoff = 1000
  while (running) {
    try {
      abort = new AbortController()
      const q = new URLSearchParams({ timeout: since ? '30000' : '0', filter })
      if (since) q.set('since', since)
      const data = await mx('GET', '/sync?' + q)
      if (!running) return
      if (!since) idle(warmMedia) // a first visit: nothing was on the device to warm from
      since = data.next_batch
      applySync(data)
      knew()
      chatReady.value = true
      backoff = 1000
    } catch (e) {
      if (!running) return
      await new Promise((r) => setTimeout(r, backoff))
      backoff = Math.min(backoff * 2, 30000)
    }
  }
}

export async function startChat() {
  if (running || !boot.value?.chat?.ready) return
  running = true
  for (const old of ['chat', 'chat-2']) kvDel(old) // the copies earlier builds kept
  const left = restoreDrafts(me())
  known.then(() => left).then(unsent)
  const saved = await kvGet(STORE)
  if (saved?.user === me() && saved.rooms) {
    since = saved.since
    rooms.value = saved.rooms
    muted.value = saved.muted || {}
    unread.value = { ...unread.value, chat: Object.values(saved.rooms).reduce((n, r) => n + (r.unread || 0), 0) }
    chatReady.value = true
    knew()
    idle(warmMedia)
  }
  loop()
}

export function stopChat() {
  running = false
  abort?.abort()
  unsure.clear()
  known = new Promise((r) => (knew = r))
}

// change applies fn to one room, if it is still there.
function change(roomId, fn) {
  const room = rooms.value[roomId]
  if (room) commit({ ...rooms.value, [roomId]: fn(room) })
}

const settle = (roomId, txnId, patch) => change(roomId, (r) => patchSent(r, txnId, patch))
const newTxn = () => 'os' + Date.now() + '.' + txn++
const roomPath = (roomId) => `/rooms/${encodeURIComponent(roomId)}`

// A thread reply also says which reply it follows, so apps without threads
// show it as an answer to that one.
function threadRel(roomId, root) {
  const list = rooms.value[roomId]?.threads?.[root] || []
  const last = [...list].reverse().find((e) => e.id?.startsWith('$'))
  return { rel_type: 'm.thread', event_id: root, is_falling_back: true, 'm.in_reply_to': { event_id: last?.id || root } }
}

// The outbox: messages sent here that the server has not confirmed, by
// transaction. They are on the device too (chat-drafts.js), so one that
// could not be sent is still there after a reload, to try again or remove.
const outbox = new Map()
const going = new Set() // the sending of each, while it runs
beforeUpdate(() => Promise.all([...going]))

// How much of a message's files has been uploaded, 0 to 1, by transaction.
export const uploaded = signal({})

function forget(txnId) {
  const msg = outbox.get(txnId)
  outbox.delete(txnId)
  if (msg) dropOut(msg)
}

// sendMessage shows a message at once and sends it behind: the files are
// uploaded, then the text and all of them go as one event, so nobody ever
// sees half of it. A conversation that is a draft gets its room on the way.
export function sendMessage(roomId, body, files = [], thread) {
  typingAt = 0
  if (!isDraft(roomId)) mx('PUT', `${roomPath(roomId)}/typing/${encodeURIComponent(me())}`, { typing: false }).catch(() => {})
  const msg = { txn: newTxn(), roomId, thread, body, files }
  show(msg)
  return deliver(msg)
}

export const sendText = (roomId, body) => sendMessage(roomId, body)

const drawn = ({ kind, name, type, size, w, h, local }) => ({ kind, name, type, size, w, h, local })

function show({ txn: txnId, roomId, thread, body, files }, more) {
  const what = files.length ? { kind: 'files', body, files: files.map(drawn) } : { kind: 'text', body }
  echo(roomId, { id: '~' + txnId, txn: txnId, sender: me(), ts: Date.now(), pending: true, ...what, ...(thread && { thread }), ...more })
}

// One tab sends a message: a second one, opened meanwhile, sees the lock and
// does not take it for one that was left behind.
const lockOf = (txnId) => 'chat-out:' + txnId
const alone = (txnId, fn) => (navigator.locks ? navigator.locks.request(lockOf(txnId), fn) : fn())

function deliver(msg) {
  outbox.set(msg.txn, msg)
  keepOut(msg)
  const p = alone(msg.txn, () => attempt(msg)).catch(() => {})
  going.add(p)
  return p.finally(() => going.delete(p))
}

async function attempt(msg) {
  try {
    await Promise.all([realRoom(msg.roomId).then((id) => (msg.roomId = id)), uploadAll(msg)])
    const content = contentOf(msg.body, msg.files)
    if (msg.thread) content['m.relates_to'] = threadRel(msg.roomId, msg.thread)
    const res = await mx('PUT', `${roomPath(msg.roomId)}/send/m.room.message/${msg.txn}`, content)
    settle(msg.roomId, msg.txn, { id: res.event_id, pending: false, ...(msg.files.length && { files: msg.files.map((f) => ({ ...drawn(f), local: undefined, url: f.url })) }) })
    forget(msg.txn)
  } catch {
    settle(msg.roomId, msg.txn, { failed: true })
  } finally {
    const { [msg.txn]: _, ...rest } = uploaded.value
    uploaded.value = rest
  }
}

// retry sends a message that failed once more, under the same transaction:
// if it had arrived after all, the server does not take it twice.
export function retry(roomId, e) {
  const msg = outbox.get(e.txn)
  if (!msg) return
  settle(roomId, e.txn, { failed: false })
  return deliver(msg)
}

// unsent brings back the messages a page before this one could not send.
async function unsent(left) {
  const held = new Set((await navigator.locks?.query())?.held.map((l) => l.name))
  for (const msg of left) {
    const id = isDraft(msg.roomId) ? directRoom(msg.roomId) : msg.roomId
    const room = rooms.value[id]
    if (outbox.has(msg.txn) || held.has(lockOf(msg.txn)) || (!room && !isDraft(id))) continue
    if ([...(room?.timeline || []), ...Object.values(room?.threads || {}).flat()].some((e) => e.txn === msg.txn)) {
      dropOut(msg) // it did arrive
      continue
    }
    msg.roomId = id
    outbox.set(msg.txn, msg)
    show(msg, { failed: true })
  }
}

// uploadAll uploads what is not on the server yet, three at a time. A file
// that is keeps its address, so trying again goes on from there. The
// device's own copy is drawn from then on, so nothing reloads or changes
// size when the server confirms the message.
async function uploadAll(msg) {
  if (!msg.files.length) return
  const total = msg.files.reduce((sum, f) => sum + f.size, 0) || 1
  const done = msg.files.map((f) => (f.url ? f.size : 0))
  const tell = () => (uploaded.value = { ...uploaded.value, [msg.txn]: done.reduce((a, b) => a + b, 0) / total })
  tell()
  const todo = msg.files.map((f, i) => [f, i]).filter(([f]) => !f.url)
  const worker = async () => {
    for (let next; (next = todo.shift()); ) {
      const [f, i] = next
      f.url = await upload(f, (n) => {
        done[i] = Math.min(n, f.size)
        tell()
      })
      for (const key of [f.url, f.url + ':t']) {
        shown.set(key, f.local)
        media.set(key, Promise.resolve(f.local))
      }
      if (outbox.has(msg.txn)) keepOut(msg) // not if it was removed meanwhile
    }
  }
  await Promise.all([worker(), worker(), worker()])
}

// upload sends one file and resolves to its address. It is not a fetch
// because only XMLHttpRequest says how far an upload is.
async function upload(f, onProgress) {
  for (let again = true; ; again = false) {
    await held
    const token = boot.value?.chat?.token
    try {
      const { content_uri } = await sendBlob('/_matrix/media/v3/upload?filename=' + encodeURIComponent(f.name), f.file, {
        type: f.type || 'application/octet-stream', headers: { Authorization: 'Bearer ' + token }, onProgress,
      })
      return content_uri
    } catch (e) {
      if (e.status !== 401 || !again) throw e
      await renew(token)
    }
  }
}

// fetchMedia downloads a file whole, with how far it is under mediaKey.
export const mediaKey = (mxc) => 'chat:' + mxc
async function fetchMedia(path, mxc, size) {
  for (let again = true; ; again = false) {
    await held
    const token = boot.value?.chat?.token
    try {
      return (await fetchBlob(path, { key: mediaKey(mxc), size, headers: { Authorization: 'Bearer ' + token } })).blob
    } catch (e) {
      if (e.status !== 401 || !again) throw e
      await renew(token)
    }
  }
}

// react adds an emoji to a message, or takes one's own back. Both show at
// once; a refusal undoes them and is thrown.
const reacting = new Map() // transaction -> promise of the reaction's id
export async function react(roomId, target, key) {
  const mine = rooms.value[roomId]?.reacts?.[target]?.find((x) => x.sender === me() && x.key === key)
  if (mine) return unreact(roomId, target, mine)
  const txnId = newTxn()
  change(roomId, (r) => absorb(r, [{ kind: 'react', id: '~' + txnId, txn: txnId, sender: me(), target, key, ts: Date.now(), pending: true }]))
  const sent = mx('PUT', `${roomPath(roomId)}/send/m.reaction/${txnId}`, { 'm.relates_to': { rel_type: 'm.annotation', event_id: target, key } }).then((res) => res.event_id)
  reacting.set(txnId, sent)
  try {
    settle(roomId, txnId, { id: await sent, pending: false })
  } catch (e) {
    change(roomId, (r) => absorb(r, [{ kind: 'redact', target: '~' + txnId }]))
    throw e
  } finally {
    reacting.delete(txnId)
  }
}

async function unreact(roomId, target, mine) {
  // Its transaction is remembered too, so the server's copy of a reaction
  // taken back before it was confirmed is not shown when it arrives.
  change(roomId, (r) => {
    const out = absorb(r, [{ kind: 'redact', target: mine.id }])
    return mine.txn ? { ...out, gone: [...out.gone, mine.txn] } : out
  })
  try {
    const id = mine.id.startsWith('~') ? await reacting.get(mine.txn) : mine.id
    await mx('PUT', `${roomPath(roomId)}/redact/${encodeURIComponent(id)}/${newTxn()}`, {})
  } catch (e) {
    change(roomId, (r) => absorb({ ...r, gone: r.gone.filter((x) => x !== mine.id && x !== mine.txn) }, [{ ...mine, kind: 'react', target, pending: false }]))
    throw e
  }
}

// editMessage replaces the text of one's own message (its files stay), at
// once on screen; a refusal puts the previous text back and is thrown.
export async function editMessage(roomId, e, body) {
  const txnId = newTxn()
  const before = rooms.value[roomId]?.edits?.[e.id]
  change(roomId, (r) => absorb(r, [{ kind: 'edit', id: '~' + txnId, txn: txnId, sender: me(), target: e.id, body, ts: Date.now(), pending: true }]))
  try {
    const next = contentOf(body, e.files)
    const res = await mx('PUT', `${roomPath(roomId)}/send/m.room.message/${txnId}`, {
      ...next, body: '* ' + next.body,
      'm.new_content': next,
      'm.relates_to': { rel_type: 'm.replace', event_id: e.id },
    })
    settle(roomId, txnId, { id: res.event_id, pending: false })
  } catch (err) {
    change(roomId, (r) => {
      if (r.edits?.[e.id]?.txn !== txnId) return r
      const edits = { ...r.edits }
      if (before) edits[e.id] = before
      else delete edits[e.id]
      return { ...r, edits }
    })
    throw err
  }
}

// deleteMessage removes a message for everyone, at once on screen; a refusal
// brings it back and is thrown. A message that never got sent is only on
// this device, so it is just removed.
export async function deleteMessage(roomId, e) {
  change(roomId, (r) => absorb(r, [{ kind: 'redact', target: e.id }]))
  if (outbox.has(e.txn)) forget(e.txn)
  if (!e.id?.startsWith('$')) return
  try {
    await mx('PUT', `${roomPath(roomId)}/redact/${encodeURIComponent(e.id)}/${newTxn()}`, {})
  } catch (err) {
    change(roomId, (r) => restore(r, e))
    throw err
  }
}

export async function markRead(roomId) {
  const room = rooms.value[roomId]
  if (!room || room.draft) return
  // The newest message anywhere in the room, thread replies included: a
  // receipt covers everything before the message it names.
  const sent = (e) => !e.pending && e.id?.startsWith('$')
  let last = [...room.timeline].reverse().find(sent)
  for (const list of Object.values(room.threads || {})) {
    const e = [...list].reverse().find(sent)
    if (e && (!last || e.ts > last.ts)) last = e
  }
  if (room.unread) commit({ ...rooms.value, [roomId]: { ...room, unread: 0 } })
  if (last && room.readUpTo !== last.id) {
    clearNotes(roomId)
    room.readUpTo = last.id
    mx('POST', `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(last.id)}`, {}).catch(() => {})
  }
}

let typingAt = 0
export function sendTyping(roomId) {
  if (isDraft(roomId) || Date.now() - typingAt < 4000) return
  typingAt = Date.now()
  mx('PUT', `/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(me())}`, { typing: true, timeout: 6000 }).catch(() => {})
}

// loadOlder pages back through history; returns false at the beginning.
export async function loadOlder(roomId) {
  const room = rooms.value[roomId]
  if (!room?.prev) return false
  const data = await mx('GET', `/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=50&from=${encodeURIComponent(room.prev)}`)
  const older = (data.chunk || []).map(toEvent).filter(Boolean).reverse()
  const cur = rooms.value[roomId]
  commit({ ...rooms.value, [roomId]: { ...absorb(cur, older), prev: data.end || null } })
  return !!data.end && (data.chunk || []).length > 0
}

// loadThread fetches a thread's replies (the newest hundred), for a thread
// that started before this device was following the conversation.
export async function loadThread(roomId, root) {
  const data = await mx('GET', `/_matrix/client/v1/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(root)}/m.thread?limit=100`)
  const got = (data.chunk || []).map(toEvent).filter(Boolean).reverse()
  const cur = rooms.value[roomId]
  if (cur && got.length) commit({ ...rooms.value, [roomId]: absorb(cur, got) })
}

// fetchEvent reads one message, for a thread opened on a message that is not
// in the part of the conversation on this device.
export async function fetchEvent(roomId, id) {
  return toEvent(await mx('GET', `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(id)}`))
}

// A conversation with someone not written to yet is a draft, addressed by
// their user id ('@…') instead of a room id ('!…'). It opens at once and
// costs nothing: the room is made, and the person invited, only when the
// first message is sent.
export const isDraft = (id) => !!id?.startsWith('@')

// directRoom is where a one-to-one conversation lives: its room, or the draft.
export function directRoom(mxid) {
  for (const r of Object.values(rooms.value)) if (!r.draft && directPeer(r) === mxid) return r.id
  return mxid
}

export function draftRoom(mxid) {
  return { id: mxid, name: '', members: { [me()]: { name: '', in: true }, [mxid]: { name: '', in: true } }, timeline: [], unread: 0, typing: [], ts: Date.now(), draft: true }
}

function echo(roomId, event) {
  const room = rooms.value[roomId] || (isDraft(roomId) ? draftRoom(roomId) : null)
  if (!room) return
  commit({ ...rooms.value, [roomId]: { ...absorb(room, [event]), ts: event.thread ? room.ts : event.ts } })
}

// realRoom resolves to the room a message goes to, making a draft's room the
// first time (once, however many messages are queued behind it). A draft
// opened before the rooms were known may be with someone there already is a
// room with: the message goes there instead.
const making = new Map()
function realRoom(id) {
  if (!isDraft(id)) return Promise.resolve(id)
  if (!making.has(id)) {
    const p = known
      .then(() => {
        const have = directRoom(id)
        return have !== id ? have : mx('POST', '/createRoom', { preset: 'trusted_private_chat', is_direct: true, invite: [id] }).then((res) => res.room_id)
      })
      .then((roomId) => {
        adopt(id, roomId)
        return roomId
      })
    p.finally(() => making.delete(id)).catch(() => {})
    making.set(id, p)
  }
  return making.get(id)
}

// adopt moves a draft into its new room, merged with whatever the sync has
// already shown of it (often only our own join: the invite comes after).
function adopt(draftId, roomId) {
  const draft = rooms.value[draftId] || draftRoom(draftId)
  const synced = rooms.value[roomId]
  for (const msg of outbox.values()) if (msg.roomId === draftId) msg.roomId = roomId
  moveDraft(draftKey(draftId), draftKey(roomId))
  const next = { ...rooms.value }
  delete next[draftId]
  next[roomId] = {
    ...draft, ...synced, id: roomId, draft: false,
    members: { ...draft.members, ...synced?.members },
    timeline: [...(synced?.timeline || []), ...draft.timeline],
    ts: Math.max(draft.ts, synced?.ts || 0),
  }
  commit(next)
}

export async function createRoom(name, mxids) {
  const res = await mx('POST', '/createRoom', { preset: 'private_chat', name, invite: mxids })
  seed(res.room_id, name, mxids)
  return res.room_id
}

// seed shows a new room immediately instead of waiting for the next sync.
function seed(id, name, mxids) {
  if (rooms.value[id]) return
  const members = { [me()]: { name: '', in: true } }
  for (const m of mxids) members[m] = { name: '', in: true }
  commit({ ...rooms.value, [id]: { id, name, members, timeline: [], unread: 0, typing: [], ts: Date.now() } })
}

export const inviteTo = (roomId, mxid) => mx('POST', `/rooms/${encodeURIComponent(roomId)}/invite`, { user_id: mxid })

// leaveRoom takes the room off the list at once and puts it back if the
// server refuses.
export async function leaveRoom(roomId) {
  const room = rooms.value[roomId]
  const next = { ...rooms.value }
  delete next[roomId]
  commit(next)
  try {
    await mx('POST', `/rooms/${encodeURIComponent(roomId)}/leave`, {})
  } catch (e) {
    if (room) commit({ ...rooms.value, [roomId]: room })
    throw e
  }
}

// Media needs the token, so pictures are fetched and handed over as object
// URLs. Thumbnails are kept on the device (Cache API, keyed by their path),
// so a returning person's photos never wait for the network, and `shown`
// holds the ones in memory so a timeline paints them in its first frame.
const media = new Map() // key -> promise of an object URL
export const shown = new Map() // key -> object URL, once ready
const MEDIA_CACHE = 'os-chat-media' // wiped on sign-out by wipeDevice

export function mediaUrl(mxc, thumb, size = 0) {
  const key = mxc + (thumb ? ':t' : '')
  if (!media.has(key)) {
    const [rawServer, rawId] = mxc.replace('mxc://', '').split('/')
    const server = encodeURIComponent(rawServer || '')
    const id = encodeURIComponent(rawId || '')
    const path = thumb
      ? `/_matrix/client/v1/media/thumbnail/${server}/${id}?width=640&height=480&method=scale`
      : `/_matrix/client/v1/media/download/${server}/${id}`
    const box = thumb && globalThis.caches ? caches.open(MEDIA_CACHE).catch(() => null) : Promise.resolve(null)
    const p = box
      .then(async (c) => {
        const hit = await c?.match(path)
        if (hit) return hit.blob()
        const blob = thumb ? await mx('GET', path, undefined, 'blob') : await fetchMedia(path, mxc, size)
        c?.put(path, new Response(blob, { headers: { 'Content-Type': blob.type } })).catch(() => {})
        return blob
      })
      .then((b) => {
        const url = URL.createObjectURL(b)
        shown.set(key, url)
        return url
      })
    p.catch(() => media.delete(key)) // a failure is tried again next time
    media.set(key, p)
  }
  return media.get(key)
}

// warmMedia readies the pictures of the most recent conversations while the
// device is idle, so opening one paints them at once.
export function warmMedia() {
  const recent = Object.values(rooms.value).sort((a, b) => b.ts - a.ts).slice(0, 10)
  for (const r of recent) for (const url of picturesIn(r.timeline)) mediaUrl(url, true).catch(() => {})
}
