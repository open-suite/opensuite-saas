// What each chat event means to a conversation, kept free of imports so it
// can be checked without a browser (tests/chat-unit.mjs).
//
// A room holds, beside its timeline (the main conversation):
//   threads: { [rootId]: [reply] }   replies, oldest first, out of the timeline
//   reacts:  { [targetId]: [{ id, txn, sender, key, ts }] }
//   edits:   { [targetId]: { id, txn, sender, body, ts } }   the newest edit
//   gone:    [id or txn]   deleted here, so a late copy is not shown again
// Reactions and edits are kept by the message they point at, not in order,
// because they often arrive before it (paging back through history).

// inviterOf is who sent an invitation: the sender of the invited person's own
// membership in what the server shows of the room, or null.
export function inviterOf(events, me) {
  const mine = (events || []).find((e) => e.type === 'm.room.member' && e.state_key === me && e.content?.membership === 'invite')
  return mine?.sender || null
}

// shownName is how someone in a conversation is called. A colleague (their
// entry in the organisation's people) goes by their name there. Anyone else
// goes by the name they gave themselves on the chat server, or their id, and
// is marked: a name anyone can choose must not pass for a colleague's.
export function shownName(colleague, mxid, given) {
  if (colleague?.name) return colleague.name
  const name = given || mxid?.slice(1).split(':')[0] || ''
  return name && name + ' (external)'
}

// --- files in a message --------------------------------------------------------
//
// A message with files is one event, so it is sent, shown, answered, edited
// and deleted as one. With one file it is the standard file message, its text
// the caption (`body` beside `filename`). With more it is a gallery (MSC4274,
// which Element X reads too): the files in `itemtypes`, the text in `body`.
// The proposal is not in the standard yet, hence the prefixed name; the plain
// one is read as well. An app that knows neither shows `body`, so without a
// text that holds the files' names.
const GALLERY = 'dm.filament.gallery'
const FILE_KINDS = { 'm.image': 'image', 'm.file': 'file', 'm.video': 'file', 'm.audio': 'file' }
const namesOf = (files) => files.map((f) => f.name).join(', ')

function fileOf(c, type) {
  if (!FILE_KINDS[type] || !c.url || typeof c.url !== 'string') return null
  const i = c.info || {}
  return { kind: FILE_KINDS[type], name: c.filename || c.body || 'File', url: c.url, type: i.mimetype, size: i.size, w: i.w, h: i.h }
}

// partsOf reads a message's content: { body, files }.
export function partsOf(c) {
  const body = typeof c.body === 'string' ? c.body : ''
  if (c.msgtype === GALLERY || c.msgtype === 'm.gallery') {
    const files = (Array.isArray(c.itemtypes) ? c.itemtypes : []).map((x) => x && fileOf(x, x.itemtype)).filter(Boolean)
    return { body: files.length && body === namesOf(files) ? '' : body, files }
  }
  const file = fileOf(c, c.msgtype)
  return file ? { body: c.filename && c.filename !== body ? body : '', files: [file] } : { body, files: [] }
}

// contentOf is the content to send for a text and its uploaded files.
export function contentOf(body, files = []) {
  if (!files.length) return { msgtype: 'm.text', body }
  const each = files.map((f) => ({
    type: f.kind === 'image' ? 'm.image' : 'm.file',
    rest: { url: f.url, info: { mimetype: f.type, size: f.size, ...(f.w && f.h && { w: f.w, h: f.h }) } },
  }))
  if (files.length === 1) return { msgtype: each[0].type, body: body || files[0].name, ...(body && { filename: files[0].name }), ...each[0].rest }
  return { msgtype: GALLERY, body: body || namesOf(files), itemtypes: each.map(({ type, rest }, i) => ({ itemtype: type, body: files[i].name, ...rest })) }
}

// An edit's new text, or null when it is not an edit this app can show.
function editedBody(next) {
  if (!next) return null
  const { body, files } = partsOf(next)
  return body || files.length ? body : null
}

// toEvent turns one Matrix event into what the screen needs, or null.
export function toEvent(ev) {
  const c = ev.content || {}
  const rel = c['m.relates_to'] || {}
  const out = { id: ev.event_id, sender: ev.sender, ts: ev.origin_server_ts, txn: ev.unsigned?.transaction_id }
  if (ev.type === 'm.reaction') {
    if (rel.rel_type !== 'm.annotation' || !rel.event_id || !rel.key) return null
    return { ...out, kind: 'react', target: rel.event_id, key: rel.key }
  }
  if (ev.type === 'm.room.redaction') {
    const target = ev.redacts || c.redacts
    return target ? { ...out, kind: 'redact', target } : null
  }
  if (ev.type === 'm.room.message') {
    if (rel.rel_type === 'm.replace') {
      const body = editedBody(c['m.new_content'])
      return rel.event_id && body !== null ? { ...out, kind: 'edit', target: rel.event_id, body } : null
    }
    const msg = { ...out }
    if (rel.rel_type === 'm.thread' && rel.event_id) msg.thread = rel.event_id
    // What the server already knows of the message's thread and newest edit.
    const bundled = ev.unsigned?.['m.relations'] || {}
    const sum = bundled['m.thread']
    if (sum?.count) {
      msg.replies = sum.count
      msg.lastReply = sum.latest_event?.origin_server_ts
    }
    const ed = bundled['m.replace']
    const edited = editedBody(ed?.content?.['m.new_content'])
    if (edited !== null) msg.edit = { id: ed.event_id, sender: ed.sender, ts: ed.origin_server_ts, body: edited }
    const { body, files } = partsOf(c)
    if (files.length) return { ...msg, kind: 'files', body, files }
    // A deleted message has no content left. It stays as a marker only when
    // it started a thread, so the replies keep their place.
    if (!body) return msg.replies ? { ...msg, kind: 'gone', body: '' } : null
    return { ...msg, kind: 'text', body }
  }
  if (ev.type === 'm.room.member' && ev.state_key) {
    const prev = ev.unsigned?.prev_content?.membership
    if (c.membership === 'invite' && prev !== 'invite' && prev !== 'join') return { ...out, kind: 'note', who: ev.state_key, by: ev.sender, body: 'added' }
    if (c.membership === 'join' && prev !== 'join') return { ...out, kind: 'note', who: ev.state_key, body: 'joined' }
    if (c.membership === 'leave' && prev === 'join') return { ...out, kind: 'note', who: ev.state_key, body: 'left' }
  }
  return null
}

const isGone = (r, e) => !!r.gone?.length && (r.gone.includes(e.id) || (!!e.txn && r.gone.includes(e.txn)))

// place puts a message in a list ordered by time, in place of its own local
// echo (same transaction) or an earlier copy of itself. A local echo always
// goes at the end, whatever this device's clock says.
function place(list, e) {
  const rest = list.filter((x) => x.id !== e.id && !(x.pending && e.txn && x.txn === e.txn))
  if (e.pending) return [...rest, e]
  let i = rest.length
  while (i > 0 && rest[i - 1].ts > e.ts) i--
  return [...rest.slice(0, i), e, ...rest.slice(i)]
}

function addReact(r, e) {
  const list = (r.reacts[e.target] || []).filter((x) => x.id !== e.id && !(e.txn && x.txn === e.txn))
  r.reacts[e.target] = [...list, { id: e.id, txn: e.txn, sender: e.sender, key: e.key, ts: e.ts, ...(e.pending && { pending: true }) }]
}

function addEdit(r, target, e) {
  const cur = r.edits[target]
  if (cur && !(e.txn && cur.txn === e.txn) && e.ts < cur.ts) return
  r.edits[target] = { id: e.id, txn: e.txn, sender: e.sender, body: e.body, ts: e.ts, ...(e.pending && { pending: true }) }
}

function redact(r, target) {
  r.gone = [...(r.gone || []), target].slice(-200)
  const at = r.timeline.findIndex((x) => x.id === target)
  if (at >= 0) {
    const e = r.timeline[at]
    const kept = r.threads[target]?.length || e.replies ? [{ ...e, kind: 'gone', body: '' }] : []
    r.timeline = [...r.timeline.slice(0, at), ...kept, ...r.timeline.slice(at + 1)]
  }
  for (const [root, list] of Object.entries(r.threads)) if (list.some((x) => x.id === target)) r.threads[root] = list.filter((x) => x.id !== target)
  for (const [k, list] of Object.entries(r.reacts)) if (list.some((x) => x.id === target)) r.reacts[k] = list.filter((x) => x.id !== target)
  for (const [k, ed] of Object.entries(r.edits)) if (ed.id === target) delete r.edits[k]
}

// absorb applies events, oldest first, to a room and returns the new room.
export function absorb(room, events) {
  const r = { ...room, timeline: room.timeline || [], threads: { ...room.threads }, reacts: { ...room.reacts }, edits: { ...room.edits } }
  for (const e of events) {
    if (e.kind === 'redact') redact(r, e.target)
    else if (isGone(r, e)) continue
    else if (e.kind === 'react') addReact(r, e)
    else if (e.kind === 'edit') addEdit(r, e.target, e)
    else {
      if (e.edit) addEdit(r, e.id, e.edit)
      if (e.thread) r.threads[e.thread] = place(r.threads[e.thread] || [], e)
      else r.timeline = place(r.timeline, e)
    }
  }
  return r
}

// restore takes back a deletion the server refused.
export function restore(room, e) {
  return absorb({ ...room, gone: (room.gone || []).filter((x) => x !== e.id) }, [e])
}

// patchSent marks a local echo (a message, reaction or edit) as confirmed
// or failed.
export function patchSent(room, txn, patch) {
  const fix = (list) => list.map((x) => (x.txn === txn && x.pending ? { ...x, ...patch } : x))
  const threads = {}
  for (const [k, list] of Object.entries(room.threads || {})) threads[k] = fix(list)
  const reacts = {}
  for (const [k, list] of Object.entries(room.reacts || {})) reacts[k] = fix(list)
  const edits = {}
  for (const [k, ed] of Object.entries(room.edits || {})) edits[k] = ed.txn === txn && ed.pending ? { ...ed, ...patch } : ed
  return { ...room, timeline: fix(room.timeline), threads, reacts, edits }
}

// editOf is a message's newest edit by its own sender (only they may edit it).
export function editOf(room, e) {
  const ed = room.edits?.[e.id]
  return ed && ed.sender === e.sender ? ed : null
}

// reactionGroups: one entry per emoji, in the order first used, each person
// counted once.
export function reactionGroups(room, id, me) {
  const out = []
  for (const x of room.reacts?.[id] || []) {
    let g = out.find((o) => o.key === x.key)
    if (!g) out.push((g = { key: x.key, senders: [], mine: false }))
    if (g.senders.includes(x.sender)) continue
    g.senders.push(x.sender)
    if (x.sender === me) g.mine = true
  }
  return out
}

// threadOf sums up a message's thread: how many replies, the newest one's
// time and who has taken part. Null when it has none.
export function threadOf(room, e) {
  const list = room.threads?.[e.id] || []
  const count = Math.max(e.replies || 0, list.length)
  if (!count) return null
  const people = [...new Set(list.map((x) => x.sender))].reverse()
  return { count, ts: Math.max(e.lastReply || 0, list[list.length - 1]?.ts || 0), people }
}

// lastMine is the newest message of one's own that can be edited (Up in an
// empty box edits it).
export function lastMine(list, me) {
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i]
    if (e.sender === me && (e.kind === 'text' || (e.kind === 'files' && e.body)) && !e.pending && !e.failed && e.id?.startsWith('$')) return e
  }
  return null
}

// slim is what of a room is kept on the device: the end of the timeline,
// the liveliest threads, and the reactions and edits that belong to them.
export function slim(room, keep) {
  const timeline = room.timeline.filter((e) => !e.pending).slice(-keep)
  const threads = {}
  const roots = Object.entries(room.threads || {})
    .map(([k, list]) => [k, list.filter((e) => !e.pending).slice(-keep)])
    .filter(([, list]) => list.length)
    .sort((a, b) => b[1][b[1].length - 1].ts - a[1][a[1].length - 1].ts)
    .slice(0, 30)
  for (const [k, list] of roots) threads[k] = list
  const ids = new Set(timeline.map((e) => e.id))
  for (const [, list] of roots) for (const e of list) ids.add(e.id)
  const reacts = {}
  for (const [k, list] of Object.entries(room.reacts || {})) {
    const done = list.filter((x) => !x.pending)
    if (ids.has(k) && done.length) reacts[k] = done
  }
  const edits = {}
  for (const [k, ed] of Object.entries(room.edits || {})) if (ids.has(k) && !ed.pending) edits[k] = ed
  return { ...room, timeline, threads, reacts, edits, typing: [] }
}
