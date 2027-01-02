// Mail data layer: JMAP through the suite's own endpoint. Folders, message
// lists and opened conversations are kept on the device, so the inbox paints
// from local data and opening a message does not wait on the network.
//
// A person has their own mailbox and one more for each group they belong to
// (a shared inbox such as sales@). Each is a box with the same shape; the
// server picks the group's mailbox from ?group= and decides by the person's
// role what they may do in it.
import { signal, computed, effect, untracked } from '@preact/signals'
import { boot, confirmed, unread, user, toast } from './store.js'
import { navigate } from './router.js'
import { beforeUpdate } from './update.js'
import { api } from './api.js'
import { senderName } from './groups.js'
import { kvGet, kvSet, kvDel, kvKeys } from './idb.js'
import { debounce, idle, newId } from './util.js'
import { isPdf, keepPdf, pdfKey } from './pdf.js'
import { parseICS } from './ics.js'
import { makeDrafts, refused } from './mail-drafts.js'
import { freed, hold } from './lock.js'
import { parseMailSearch, jmapSearchFilter, matchesSearch } from './mail-search.js'

export const mailReady = signal(false)

const SUMMARY = ['id', 'threadId', 'mailboxIds', 'keywords', 'from', 'to', 'cc', 'subject', 'receivedAt', 'preview', 'hasAttachment']
const FULL = [...SUMMARY, 'blobId', 'bcc', 'replyTo', 'messageId', 'inReplyTo', 'references', 'sentAt', 'htmlBody', 'textBody', 'bodyValues', 'attachments']
const PAGE = 50
const KEEP_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']) // those served cacheable (server/mail.go inlineImage)
const BOXES = ['name', 'role', 'totalEmails', 'unreadEmails', 'parentId', 'sortOrder']

// The marks members leave on a group's messages so the others see who read
// and who answered (server/groups.go).
export const readMark = (id) => 'os-read-' + id
export const replyMark = (id) => 'os-replied-' + id

// The server marks a sent message a recipient refused for good, and the
// non-delivery notice it files in the Inbox (server/delivery.go).
export const undeliveredMark = 'os-undelivered'

// Each message sent from here carries a mark of its own, so a send whose
// answer never came (offline, a dropped connection) can ask whether the
// server has it before trying again: a message is never sent twice.
const outMark = (key) => 'os-out-' + key

// What happened to the messages of a conversation that this mailbox sent:
// asked for in the same request as the conversation itself. The server adds
// osDelivery, the delivery in plain words, to each submission.
const submissionCalls = (threadId) => [
  ['EmailSubmission/query', { filter: { threadIds: [threadId] }, sort: [{ property: 'sentAt', isAscending: true }] }, 'sq'],
  ['EmailSubmission/get', { '#ids': { resultOf: 'sq', name: 'EmailSubmission/query', path: '/ids' }, properties: ['emailId', 'sendAt', 'envelope', 'deliveryStatus'] }, 'sg'],
]

// A delivery is settled when no recipient is still waiting.
export const settled = (d) => !d || d.recipients.every((r) => r.state !== 'sending' && r.state !== 'delayed')

// Recent undelivered messages the person has already been told about.
const toldKey = () => 'os:undelivered:' + (boot.value?.mail?.address || '')

// The groups whose mail this person can open, with their role in each. A
// role shown before the server has it (lib/groups.js) does not count yet:
// the group's mailbox would refuse the person until then. After them come
// the mailboxes people opened to this person (server/delegates.go), shaped
// like a group they view, with person: true.
export const myGroups = computed(() => [...(boot.value?.groups || []).filter((g) => g.role && !g.pending), ...(boot.value?.delegated || [])])

// groupQuery is what every mail request adds to work in a group's mailbox.
export const groupQuery = (group, sep = '?') => (group ? sep + 'group=' + encodeURIComponent(group.id) : '')

// attachmentURL is where an attachment's bytes are served; extra adds query
// parameters ('&dl=1' for a download).
export const attachmentURL = (a, group, extra = '') => `/api/mail/blob/${a.blobId}/${encodeURIComponent(a.name || 'attachment')}?type=${encodeURIComponent(a.type)}${extra}${groupQuery(group, '&')}`

// zipURL downloads several attachments as one zip ("Download all").
export const zipURL = (list, name, group) =>
  `/api/mail/zip/${encodeURIComponent(name)}?` + list.map((a) => `b=${encodeURIComponent(a.blobId)}&n=${encodeURIComponent(a.name || 'attachment')}&t=${encodeURIComponent(a.type || '')}`).join('&') + groupQuery(group, '&')

// sendFile uploads a file. It gives up when the connection goes, or when
// nothing has moved for a minute: on a bad line an upload can hang for ever.
function sendFile(path, file, type) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let idle = 0
    const stop = () => xhr.abort()
    const moved = () => {
      clearTimeout(idle)
      idle = setTimeout(stop, 60e3)
    }
    const fail = (status, message) => reject(Object.assign(new Error(message), { status }))
    xhr.open('POST', path)
    xhr.setRequestHeader('Content-Type', type)
    xhr.upload.onprogress = moved
    xhr.onload = () => {
      let body = {}
      try {
        body = JSON.parse(xhr.responseText)
      } catch {}
      if (xhr.status === 200 && body.blobId) resolve(body)
      else fail(xhr.status === 200 ? 502 : xhr.status, body.error || 'The upload failed.')
    }
    xhr.onerror = xhr.onabort = () => fail(0, 'The connection was lost.')
    xhr.onloadend = () => {
      clearTimeout(idle)
      removeEventListener('offline', stop)
    }
    addEventListener('offline', stop)
    moved()
    xhr.send(file)
  })
}

export async function jmap(calls, group, opts) {
  // passive: mail traffic never changes what /api/boot reports
  const res = await api('POST', '/api/mail/jmap' + groupQuery(group), { methodCalls: calls.map((c, i) => [c[0], c[1], c[2] || String(i)]) }, { ...opts, passive: true })
  return res.methodResponses.map((r) => r[1])
}

function makeBox(group) {
  const box = {
    group, // null for the person's own mailbox
    mailboxes: signal([]), // [{ id, name, role, totalEmails, unreadEmails, parentId, sortOrder }]
    lists: signal({}), // listKey -> { ids: [emailId], total, at }
    emails: signal({}), // emailId -> message (summary, plus body once opened)
    threads: signal({}), // threadId -> [emailId]
    identity: signal(null),
    deliveries: signal({}), // emailId -> delivery of a message this mailbox sent
  }
  const call = (calls, opts) => jmap(calls, box.group, opts)
  const store = () => (box.group ? 'mail:' + box.group.id : 'mail')
  // Users and group admins may write in a group's mailbox; viewers only read.
  box.maySend = () => !box.group || box.group.role !== 'viewer'
  box.address = () => (box.group ? box.group.email : boot.value?.mail?.address)
  box.sendAs = () => (box.group ? box.group.sendAs || [] : boot.value?.mail?.sendAs || [])

  const persist = debounce(() => {
    // Keep the device copy bounded: summaries for what is listed, bodies for
    // the most recently opened conversations.
    const keep = new Set()
    for (const l of Object.values(box.lists.value)) l.ids.slice(0, PAGE).forEach((id) => keep.add(id))
    const slim = {}
    let bodies = 0
    for (const [id, e] of Object.entries(box.emails.value)) {
      if (!keep.has(id) || isLocal(id)) continue
      slim[id] = e.bodyValues && !e.keywords?.$draft && bodies++ > 40 ? Object.fromEntries(SUMMARY.map((k) => [k, e[k]])) : e
    }
    const deliveries = Object.fromEntries(Object.entries(box.deliveries.value).filter(([id]) => slim[id]))
    const lists = Object.fromEntries(Object.entries(box.lists.value).map(([k, l]) => [k, { ...l, ids: l.ids.filter((id) => !isLocal(id)) }]))
    return kvSet(store(), { user: boot.value?.mail?.address, mailboxes: box.mailboxes.value, lists, emails: slim, threads: box.threads.value, identity: box.identity.value, deliveries })
  }, 1000)

  // mergeDeliveries keeps the latest submission of each message.
  function mergeDeliveries(sg) {
    if (!sg?.list?.length) return
    const next = { ...box.deliveries.value }
    for (const s of sg.list) if (s.osDelivery && (!next[s.emailId] || next[s.emailId].sentAt <= s.osDelivery.sentAt)) next[s.emailId] = s.osDelivery
    box.deliveries.value = next
  }

  // Undelivered messages: the newest few, asked for with the folder counts.
  const undeliveredCalls = () => (box.group ? [] : [
    ['Email/query', { filter: { hasKeyword: undeliveredMark }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 5 }, 'uq'],
    ['Email/get', { '#ids': { resultOf: 'uq', name: 'Email/query', path: '/ids' }, properties: SUMMARY }, 'ug'],
  ])

  // tellUndelivered raises a notice for each message that newly failed. The
  // first time on a device it only learns what failed before.
  function tellUndelivered(ug) {
    if (!ug?.list) return
    mergeEmails(ug.list)
    let told = null
    try {
      told = JSON.parse(localStorage.getItem(toldKey()))
    } catch {}
    const fresh = told ? ug.list.filter((e) => !told.includes(e.id)) : []
    localStorage.setItem(toldKey(), JSON.stringify([...new Set([...(told || []), ...ug.list.map((e) => e.id)])].slice(-50)))
    for (const e of fresh) {
      const all = [...(e.to || []), ...(e.cc || [])]
      const to = all.length === 1 ? all[0].name || all[0].email : 'some of its recipients'
      toast(`Not delivered: "${e.subject || '(no subject)'}" to ${to}`, 'error', { label: 'Open', run: () => navigate('/mail?open=' + encodeURIComponent(e.threadId)) })
    }
  }

  function setMailboxes(list) {
    const order = { inbox: 0, drafts: 1, sent: 2, archive: 3, junk: 4, trash: 5 }
    box.mailboxes.value = [...list].sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || a.name.localeCompare(b.name))
    countUnread()
  }

  // A change made on screen (box.update) is applied again to whatever a read
  // brings in that was asked for before the server had it: otherwise opening
  // an unread conversation while it is being fetched shows it read, then
  // unread again, then read once the push arrives.
  const writes = [] // { ids, local, done: when the server had it, or 0 }
  function mergeEmails(list, since = Date.now()) {
    const next = { ...box.emails.value }
    for (const e of list) {
      let m = { ...next[e.id], ...e }
      for (const w of writes) if ((!w.done || w.done > since) && w.ids.includes(e.id)) m = w.local(m)
      next[e.id] = m
    }
    box.emails.value = next
  }

  box.byRole = (role) => box.mailboxes.value.find((m) => m.role === role)

  // listCalls are the three calls that fetch one page of a folder (a mailbox
  // id), Starred (STARRED), Unread (UNREAD) or a search ('q:' + query), their ids tagged with n.
  const listCalls = (key, n, position = 0) => [
    ['Email/query', {
      filter: key.startsWith('q:')
        ? jmapSearchFilter(key.slice(2), box.byRole)
        : key === STARRED ? { hasKeyword: '$flagged' }
        : key === UNREAD ? { notKeyword: '$seen' }
        : { inMailbox: key },
      sort: [{ property: 'receivedAt', isAscending: false }], collapseThreads: true, position, limit: PAGE, calculateTotal: true,
    }, 'q' + n],
    ['Email/get', { '#ids': { resultOf: 'q' + n, name: 'Email/query', path: '/ids' }, properties: SUMMARY }, 'g' + n],
    ['Thread/get', { '#ids': { resultOf: 'g' + n, name: 'Email/get', path: '/list/*/threadId' } }, 't' + n],
  ]

  // keepList takes in one page of a list. For a list the person has opened
  // (not one only prefetched) the conversations at its top are warmed so
  // opening one is instant; their PDFs and invitations are fetched too, in
  // the background.
  const opened = new Set()
  function keepList(key, [q, g, t], since, more = false) {
    const cur = box.lists.value[key]
    mergeEmails(g.list || [], since)
    box.threads.value = { ...box.threads.value, ...Object.fromEntries((t.list || []).map((x) => [x.id, x.emailIds])) }
    // A message being sent or a draft being saved shows until the server
    // lists it (box.send, box.drafts); the copy it replaces does not.
    const pending = (cur?.ids || []).filter(isLocal)
    const now = q.ids.filter((id) => !replaced(id))
    const ids = more && cur ? [...cur.ids, ...now.filter((id) => !cur.ids.includes(id))] : [...pending, ...now]
    box.lists.value = { ...box.lists.value, [key]: { ids, total: q.total ?? ids.length, at: Date.now() } }
    // Drafts always: one written on another device opens here offline too.
    if ((opened.has(key) || key === box.byRole('drafts')?.id) && !more) warmTop(ids)
  }
  const warmTop = box.warm = (ids) => idle(() => ids.slice(0, 8).map((id) => box.emails.value[id]).forEach((e) => e && box.loadThread(e.threadId, true).then(() => keepThreadFiles(e.threadId))))

  // loadList fetches one page of conversations for a folder or a search.
  // warm: false leaves the conversations at its top to the caller (a search
  // across mailboxes shows only some of them).
  box.loadList = async (mailboxId, { search = '', more = false, warm = true } = {}) => {
    const key = listKey(mailboxId, search)
    const cur = box.lists.value[key]
    if (warm) opened.add(key)
    // A folder fetched ahead has its conversations warmed as it is opened,
    // not only once the refreshed list is back.
    if (cur && !more && warm) warmTop(cur.ids)
    const since = Date.now()
    if (!more) listAsked.set(key, since)
    const res = await call([...listCalls(key, 0, more && cur ? cur.ids.length : 0), ['Mailbox/get', { properties: BOXES }, 'm']])
    if (res[3].list) setMailboxes(res[3].list)
    keepList(key, res, since, more)
    persist()
  }

  // loadLists refreshes the first page of several lists, a few to a request
  // (the engine takes 16 calls in one).
  box.loadLists = async (keys) => {
    for (let i = 0; i < keys.length; i += 5) {
      const chunk = keys.slice(i, i + 5)
      const since = Date.now()
      for (const k of chunk) listAsked.set(k, since)
      const res = await call([['Mailbox/get', { properties: BOXES }, 'm'], ...chunk.flatMap((k, n) => listCalls(k, n))])
      if (res[0].list) setMailboxes(res[0].list)
      chunk.forEach((k, n) => keepList(k, res.slice(1 + n * 3, 4 + n * 3), since))
    }
    persist()
  }

  // listAsked: when each list was last asked for in this page. A push says only
  // what changed while the stream was listening, so when it (re)connects,
  // catchUp asks again for the lists asked for before that: a message that
  // arrived in between would otherwise not show until the next push.
  const listAsked = new Map() // list key -> time asked
  box.catchUp = (listening) => {
    const keys = [...listAsked].filter(([k, at]) => at < listening && !k.startsWith('q:')).map(([k]) => k)
    if (keys.length) box.loadLists(keys).catch(() => {})
  }

  // localSearch finds conversations among the messages on the device, at
  // once, while the server is asked: supports Gmail-style operators (from:,
  // to:, subject:, is:unread, is:starred, has:attachment, before:, after:,
  // in:, -negation) plus free text. Newest first, one per thread.
  box.localSearch = (words) => {
    const parsed = parseMailSearch(words)
    const seen = new Set()
    const out = []
    const all = Object.values(box.emails.value).sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1))
    for (const e of all) {
      if (seen.has(e.threadId)) continue
      if (matchesSearch(e, parsed, searchText(e), box.byRole)) {
        seen.add(e.threadId)
        out.push(e)
      }
    }
    return out
  }

  // keepThreadFiles fetches a conversation's PDFs and pictures in the
  // background: PDFs onto the device, pictures into the browser's cache
  // (served cacheable for a day), where their cards and the viewer find them.
  function keepThreadFiles(threadId) {
    for (const id of box.threads.value[threadId] || []) {
      for (const a of box.emails.value[id]?.attachments || []) {
        if (isPdf(a)) {
          const src = attachmentURL(a, box.group, '&dl=1')
          keepPdf(pdfKey(src), src, a.size)
        } else if (KEEP_IMAGES.has(a.type) && a.size <= 8 << 20 && !(a.cid && a.disposition === 'inline')) {
          fetch(attachmentURL(a, box.group), { credentials: 'same-origin', priority: 'low' }).then((r) => r.blob()).catch(() => {})
        }
      }
    }
  }

  // Invitations show as a card in the person's own mailbox.
  const keepInvitations = (list) => !box.group && list.forEach((e) => e && loadInvitation(calendarPart(e)))

  const loading = new Map()
  const asked = new Set() // conversations whose deliveries were asked for this session

  // loadThread fetches every message of a conversation with bodies. quiet
  // (a fetch ahead) drops a failure; the conversation on screen, joining
  // the same fetch, still hears of it. holding: a message that must be in it;
  // the device's copy may be from before that one was written.
  box.loadThread = (threadId, quiet = false, holding = null) => {
    const have = box.threads.value[threadId]
    // A copy kept on the device by an older build may lack headers a reply
    // or forward needs (messageId names the message it answers): fetch again.
    if (have && (!holding || have.includes(holding)) && have.every((id) => box.emails.value[id]?.bodyValues && 'messageId' in box.emails.value[id])) {
      keepInvitations(have.map((id) => box.emails.value[id]))
      return Promise.resolve()
    }
    const p = loading.get(threadId) || fetchThread(threadId)
    return quiet ? p.catch(() => {}) : p
  }
  function fetchThread(threadId) {
    // A group's viewers may not ask what happened to the group's mail.
    if (box.maySend()) asked.add(threadId)
    const since = Date.now()
    const p = call([
      ['Thread/get', { ids: [threadId] }, 't'],
      ['Email/get', { '#ids': { resultOf: 't', name: 'Thread/get', path: '/list/*/emailIds' }, properties: FULL, fetchHTMLBodyValues: true, fetchTextBodyValues: true, maxBodyValueBytes: 1500000 }, 'g'],
      ...(box.maySend() ? submissionCalls(threadId) : []),
    ])
      .then(([t, g, , sg]) => {
        if (!g.list) throw new Error("That conversation couldn't be loaded.")
        mergeEmails(g.list, since)
        mergeDeliveries(sg)
        if (t.list?.[0]) box.threads.value = { ...box.threads.value, [threadId]: t.list[0].emailIds }
        persist()
        keepInvitations(g.list)
      })
      .finally(() => loading.delete(threadId))
    loading.set(threadId, p)
    return p
  }

  // sentHere says whether a message of the open conversation was sent from
  // this mailbox, so has a delivery to show.
  box.sentHere = (e) => !!box.deliveries.value[e.id] || !!e.keywords?.[undeliveredMark] || (!e.keywords?.$draft && !!e.mailboxIds?.[box.byRole('sent')?.id])

  // loadDeliveries refreshes what happened to a conversation's sent messages,
  // for one whose delivery is not settled yet. Opening a conversation whose
  // deliveries are all known asks nothing.
  box.loadDeliveries = async (threadId) => {
    if (!box.maySend()) return
    asked.add(threadId)
    const [, sg] = await call(submissionCalls(threadId))
    mergeDeliveries(sg)
    persist()
  }

  // freshDeliveries asks only when something is not known yet: a sent
  // message never asked about on this device, one still on its way, or one
  // the server has since marked undelivered.
  box.freshDeliveries = (threadId) => {
    const ds = box.deliveries.value
    const mine = (box.threads.value[threadId] || []).map((id) => box.emails.value[id]).filter((e) => e && box.sentHere(e))
    const need = mine.some((e) => (ds[e.id] ? !settled(ds[e.id]) || (e.keywords?.[undeliveredMark] && ds[e.id].state !== 'failed') : !asked.has(threadId)))
    return need ? box.loadDeliveries(threadId) : Promise.resolve()
  }

  // update applies a JMAP patch to messages, on screen first, then on the server.
  box.update = async (ids, patch, local) => {
    const next = { ...box.emails.value }
    for (const id of ids) if (next[id]) next[id] = local(next[id])
    box.emails.value = next
    persist()
    const w = { ids, local, done: 0 }
    writes.push(w)
    try {
      await call([['Email/set', { update: Object.fromEntries(ids.map((id) => [id, patch])) }]])
    } finally {
      w.done = Date.now()
      // A read asked for a minute ago has long come back.
      writes.splice(0, writes.length, ...writes.filter((x) => !x.done || x.done > w.done - 60000))
    }
    box.refreshCounts()
  }

  // setKeywords switches keywords on (true) or off (false) on messages.
  box.setKeywords = (ids, words) =>
    box.update(ids, Object.fromEntries(Object.entries(words).map(([k, on]) => ['keywords/' + k, on || null])), (e) => {
      const k = { ...e.keywords }
      for (const [w, on] of Object.entries(words)) on ? (k[w] = true) : delete k[w]
      return { ...e, keywords: k }
    })
  box.setKeyword = (ids, keyword, on) => box.setKeywords(ids, { [keyword]: on })

  // markRead marks messages read; in a group it also says who read them.
  box.markRead = (ids) => box.setKeywords(ids, box.group && !box.group.person ? { $seen: true, [readMark(user.value.id)]: true } : { $seen: true })
  // markUnread is its opposite, for the people who may write here: in a
  // group the conversation stops saying that they read it.
  box.markUnread = (ids) => box.setKeywords(ids, box.group ? { $seen: false, [readMark(user.value.id)]: false } : { $seen: false })

  // moveTo files messages into a folder and drops them from lists, on screen
  // first. The caller picks the messages (those in the folder on screen, so
  // a reply in Sent stays there). dest is a folder's id, or a promise of one
  // (a folder made the first time it is wanted), so the screen never waits.
  // It returns undo, which puts each message back where it was and the lists
  // as they were.
  box.moveTo = (ids, dest) => {
    const mailboxId = typeof dest === 'string' ? dest : null
    const before = box.lists.value
    const where = Object.fromEntries(ids.map((id) => [id, box.emails.value[id]?.mailboxIds]).filter(([, m]) => m))
    const gone = new Set(ids)
    box.lists.value = Object.fromEntries(Object.entries(before).map(([k, l]) => [k, k === mailboxId ? l : { ...l, ids: l.ids.filter((id) => !gone.has(id)), total: Math.max(0, l.total - ids.filter((id) => l.ids.includes(id)).length) }]))
    const done = Promise.resolve(dest).then((id) => box.update(ids, { mailboxIds: { [id]: true } }, (e) => ({ ...e, mailboxIds: { [id]: true } })))
    const undo = async () => {
      box.lists.value = { ...box.lists.value, ...Object.fromEntries(Object.entries(before).filter(([k]) => k !== mailboxId)) }
      box.emails.value = { ...box.emails.value, ...Object.fromEntries(Object.entries(where).map(([id, m]) => [id, { ...box.emails.value[id], mailboxIds: m }])) }
      persist()
      await done.catch(() => {})
      await call([['Email/set', { update: Object.fromEntries(Object.entries(where).map(([id, m]) => [id, { mailboxIds: m }])) }]])
      box.refreshCounts()
    }
    return { done, undo }
  }

  box.destroy = async (ids) => {
    const gone = new Set(ids)
    box.lists.value = Object.fromEntries(Object.entries(box.lists.value).map(([k, l]) => [k, { ...l, ids: l.ids.filter((id) => !gone.has(id)), total: Math.max(0, l.total - ids.filter((id) => l.ids.includes(id)).length) }]))
    await call([['Email/set', { destroy: ids }]])
    box.refreshCounts()
  }

  // ensureMailbox finds a standard folder, creating it in the person's own
  // mailbox the first time it is wanted. A group's has them all from the start.
  box.ensureMailbox = async (role, name) => {
    const have = box.byRole(role)
    if (have || box.group) return have?.id
    const [r] = await call([['Mailbox/set', { create: { n: { name, role } } }]])
    await box.refreshCounts()
    return r.created?.n?.id
  }

  box.refreshCounts = async () => {
    const [mb, , ug] = await call([['Mailbox/get', { properties: BOXES }], ...undeliveredCalls()])
    if (mb.list) setMailboxes(mb.list)
    tellUndelivered(ug)
    persist()
  }

  // putFile puts a file in this mailbox, for a message to carry. source is
  // { file }, { node } (one from Files) or { mail, group } (one a message
  // carries; used as it is in its own mailbox).
  async function putFile({ file, node, mail, group }) {
    if (node) return api('POST', '/api/files/' + node.id + '/to-mail' + groupQuery(box.group), {}, { passive: true })
    if (mail) {
      if ((group || '') === (box.group?.id || '')) return mail
      const res = await api('GET', attachmentURL(mail, group && { id: group }, '&dl=1'), undefined, { raw: true })
      file = new File([await res.blob()], mail.name || 'attachment', { type: mail.type })
    }
    const type = file.type || 'application/octet-stream'
    const { blobId } = await sendFile('/api/mail/upload' + groupQuery(box.group), file, type)
    return { blobId, type, name: file.name, size: file.size }
  }

  // draftEmail is a message in Drafts, as JMAP creates it.
  function draftEmail({ to, cc, bcc, subject, html, text, attachments = [], inReplyTo, references }) {
    const me = box.identity.value
    const email = {
      mailboxIds: { [box.byRole('drafts')?.id]: true },
      keywords: { $draft: true, $seen: true },
      from: [{ name: box.group ? senderName(box.group) : me?.name || user.value?.name, email: me?.email || box.address() }],
      to, cc, bcc, subject,
      bodyValues: { t: { value: text }, h: { value: html } },
      textBody: [{ partId: 't', type: 'text/plain' }],
      htmlBody: [{ partId: 'h', type: 'text/html' }],
      attachments: attachments.map((a) => ({ blobId: a.blobId, type: a.type, name: a.name, disposition: 'attachment' })),
    }
    if (inReplyTo) email.inReplyTo = inReplyTo
    if (references) email.references = references
    return email
  }

  // showLocal puts a message the server has not stored yet on screen: in its
  // conversation and at the top of folder. It returns the message's local id.
  function showLocal(email, { threadId, text = '', attachments = [] }, folder, keywords) {
    const local = 'local-' + newId()
    const shown = {
      ...email, id: local, threadId: threadId || local, mailboxIds: { [folder]: true }, keywords,
      receivedAt: new Date().toISOString(), preview: text.slice(0, 256), hasAttachment: attachments.length > 0,
      attachments: attachments.map((a) => ({ blobId: a.blobId, type: a.type, name: a.name, size: a.size, disposition: 'attachment' })),
    }
    box.emails.value = { ...box.emails.value, [local]: shown }
    box.threads.value = { ...box.threads.value, [shown.threadId]: [...(box.threads.value[shown.threadId] || []), local] }
    const top = box.lists.value[folder]
    if (top) box.lists.value = { ...box.lists.value, [folder]: { ...top, ids: [local, ...top.ids.filter((id) => box.emails.value[id]?.threadId !== shown.threadId)] } }
    return local
  }

  // hide takes a message off the screen (a draft being replaced or dropped).
  box.hide = (id) => {
    box.threads.value = Object.fromEntries(Object.entries(box.threads.value).map(([k, ids]) => [k, ids.filter((x) => x !== id)]))
    box.lists.value = Object.fromEntries(Object.entries(box.lists.value).map(([k, l]) => [k, l.ids.includes(id) ? { ...l, ids: l.ids.filter((x) => x !== id), total: Math.max(0, l.total - 1) } : l]))
  }

  // settle puts the server's id (and conversation) where a local one was, or
  // (null) drops it. One hidden meanwhile stays hidden.
  function settle(local, id, tid) {
    const shown = box.emails.value[local]
    if (!shown) return
    const swap = (ids) => [...new Set(ids.flatMap((x) => (x !== local ? [x] : id ? [id] : [])))]
    const { [local]: _, ...emails } = box.emails.value
    if (id) emails[id] = { ...shown, ...emails[id], id, threadId: tid }
    box.emails.value = emails
    const threads = { ...box.threads.value }
    const listed = (threads[shown.threadId] || []).includes(local)
    const was = (threads[shown.threadId] || []).filter((x) => x !== local)
    if (was.length) threads[shown.threadId] = was
    else delete threads[shown.threadId]
    if (id && listed) threads[tid] = [...(threads[tid] || []).filter((x) => x !== id), id]
    box.threads.value = threads
    box.lists.value = Object.fromEntries(Object.entries(box.lists.value).map(([k, l]) => [k, l.ids.includes(local) ? { ...l, ids: swap(l.ids) } : l]))
    const { [local]: d, ...deliveries } = box.deliveries.value
    if (id && d && !deliveries[id]) deliveries[id] = d
    box.deliveries.value = deliveries
    persist()
  }

  // bumpDrafts changes the count of Drafts on screen until the server's.
  function bumpDrafts(by) {
    box.mailboxes.value = box.mailboxes.value.map((mb) => (mb.role === 'drafts' ? { ...mb, totalEmails: Math.max(0, (mb.totalEmails || 0) + by) } : mb))
  }

  // The messages being written from this mailbox (lib/mail-drafts.js).
  box.drafts = makeDrafts(box, { call, store, showLocal, settle, draftEmail, bumpDrafts, putFile, takeUpAfter })
  // replaced: a draft on the server that a newer text, a send or a discard
  // on this device has yet to take away. It is not shown meanwhile.
  const replaced = (id) => box.drafts.stale(id) || outbox.some((item) => item.olds.includes(id))

  // fetchEmail reads one message whole.
  box.fetchEmail = async (id) => {
    const [g] = await call([['Email/get', { ids: [id], properties: FULL, fetchHTMLBodyValues: true, fetchTextBodyValues: true, maxBodyValueBytes: 1500000 }]])
    if (g.list?.[0]) mergeEmails(g.list)
    return g.list?.[0] || null
  }

  // send shows the message at once, in its conversation and at the top of
  // Sent, as being sent (and the draft it was written in, if any, gone).
  // Then it stores and submits it in one request, replacing that draft; the
  // server moves it from Drafts to Sent once it has been accepted for
  // delivery, and finishes it even if this page goes away meanwhile.
  //
  // A refusal takes it away again and is thrown, with the draft it is once
  // more (err.draft, of box.drafts). When no answer comes back (offline, the
  // connection dropped) it stays on screen as waiting to send, and goes by
  // itself once the server can be reached (send resolves { queued: true }).
  // It is in the outbox, on the device, before the server is asked, so a page
  // that goes away at any point loses nothing. A reply from a group marks the
  // message it answers, so the group sees who did.
  //
  // An app update waits for the answer and for the device copy to match it,
  // so the page it reloads into never shows a sent message as a draft.
  box.send = (m) => {
    const done = sendNow(m)
    const after = done.catch(() => {}).then(() => persist.flush())
    const unhold = beforeUpdate(() => after)
    after.finally(unhold)
    return done
  }
  async function sendNow({ draft, answers, threadId, fromEmail, fromName, ...m }) {
    if (fromEmail && fromEmail.toLowerCase() !== (box.address() || '').toLowerCase()) return sendOutside({ draft, answers, threadId, fromEmail, fromName, ...m })
    if (!box.identity.value) throw Object.assign(new Error("This mailbox can't send yet. Try again in a moment."), { draft })
    const key = newId()
    const email = draftEmail(m)
    email.keywords[outMark(key)] = true
    const local = showLocal(email, { ...m, threadId }, box.byRole('sent')?.id, { $seen: true })
    const from = box.drafts.take(draft)
    const item = { key, email, m: { ...m, threadId }, answers, local, draft: draft.uid, ...from.left(), busy: true }
    item.lock = hold('os-send-' + key)
    showDelivery(item, 'sending')
    outbox.push(item)
    await keepItem(item)
    // A save on its way lands first, so the copy it makes is the one the
    // sent message replaces; one that hangs is not waited for.
    await from.settled
    Object.assign(item, from.left())
    await keepItem(item)
    from.sent()
    // Off the device copy too: should this page go before the answer, the
    // next one shows the server's Drafts, not this draft.
    if (item.olds.length) persist.flush()
    try {
      if (!navigator.onLine) return waits(item)
      await deliver(item, false)
    } catch (e) {
      // Only a refusal (4xx) says the server did nothing; otherwise it may
      // have it, which the outbox asks before sending again.
      if (!refused(e)) return waits(item)
      settle(local, null)
      const again = box.drafts.back({ draft, olds: [...item.olds, ...(e.draft ? [e.draft] : [])], unsure: item.unsure })
      await done(item)
      box.changed()
      throw Object.assign(e, { draft: again })
    } finally {
      item.busy = false
    }
    await done(item)
    return { queued: false }
  }

  // sendOutside sends from an address whose mail goes out through its own
  // provider. The server cannot be asked afterwards whether it did, so it is
  // never tried again by itself: with no answer the message is a draft again
  // and the person is told to look in Sent.
  async function sendOutside({ draft, answers, threadId, fromEmail, fromName, ...m }) {
    const email = draftEmail(m)
    const name = fromName || (box.group ? senderName(box.group) : user.value?.name) || ''
    email.from = [{ name, email: fromEmail }]
    const local = showLocal(email, { ...m, threadId }, box.byRole('sent')?.id, { $seen: true })
    const from = box.drafts.take(draft)
    await from.settled
    persist.flush()
    try {
      if (!navigator.onLine) throw Object.assign(new Error("You're offline. Mail from this address can only be sent with a connection."), { status: 400 })
      const res = await api('POST', '/api/mail/send-external' + groupQuery(box.group), {
        fromEmail,
        fromName: name,
        to: m.to || [],
        cc: m.cc || [],
        bcc: m.bcc || [],
        subject: m.subject || '',
        html: m.html || '',
        text: m.text || '',
        inReplyTo: m.inReplyTo || [],
        references: m.references || [],
        attachments: (m.attachments || []).map(({ blobId, name, type }) => ({ blobId, name, type })),
        replaces: from.left().olds.at(-1) || '',
        answers: answers || '',
      }, { passive: true })
      settle(local, res.id || null)
      from.sent()
      box.changed()
      box.refreshCounts()
      return { queued: false }
    } catch (e) {
      settle(local, null)
      const again = box.drafts.back({ draft })
      box.changed()
      if (!refused(e)) e = new Error('The connection went before the answer came. Look in Sent before you send this again.')
      throw Object.assign(e, { draft: again })
    }
  }

  function showDelivery({ local, m: { to = [], cc = [], bcc = [] } }, state) {
    box.deliveries.value = { ...box.deliveries.value, [local]: { state, sentAt: '', recipients: [...to, ...cc, ...bcc].map((a) => ({ email: a.email, state })) } }
  }

  // deliver stores and submits a message, replacing the draft it was written
  // in. again: it may already be on the server (an earlier try whose answer
  // was lost), so the server is asked first, by the message's own mark.
  async function deliver(item, again) {
    const drafts = box.byRole('drafts')?.id
    const sent = box.byRole('sent')?.id
    const me = box.identity.value
    if (!me || !sent) throw Object.assign(new Error('not ready'), { status: 0 })
    const { email } = item
    if (item.unsure) {
      // A save of its draft that was never answered may have left a copy.
      const [q] = await call([['Email/query', { filter: { hasKeyword: 'os-save-' + item.unsure } }]])
      item.olds.push(...(q.ids || []).filter((id) => !item.olds.includes(id)))
      item.unsure = null
    }
    const { olds } = item
    let have = null
    if (again) {
      const [, g] = await call([
        ['Email/query', { filter: { hasKeyword: outMark(item.key) } }, 'q'],
        ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['id', 'threadId', 'keywords'] }, 'g'],
      ])
      have = g.list?.[0] || null
    }
    const moved = { ['mailboxIds/' + drafts]: null, ['mailboxIds/' + sent]: true, 'keywords/$draft': null }
    let set, sub
    if (have && !have.keywords?.$draft) {
      // Already sent: only the draft it replaces may still be there.
      if (olds.length) await call([['Email/set', { destroy: olds }]])
    } else {
      const emailId = have ? have.id : '#m'
      ;[set, sub] = await call([
        ['Email/set', { ...(have ? {} : { create: { m: email } }), ...(olds.length ? { destroy: olds } : {}) }],
        ['EmailSubmission/set', { create: { s: { identityId: me.id, emailId } }, onSuccessUpdateEmail: { '#s': moved } }],
        // Longer than the server itself takes over it at most.
      ], { signal: AbortSignal.timeout?.(150e3) })
      const err = set.notCreated?.m || sub.notCreated?.s
      if (err) {
        // A message stored but not submitted stays in Drafts as the draft.
        throw Object.assign(new Error(err.description || "That message couldn't be sent."), { status: 400, draft: have?.id || set.created?.m?.id })
      }
    }
    const id = have?.id || set.created.m.id
    const tid = have?.threadId || set.created.m.threadId
    if (box.deliveries.value[item.local]?.state === 'waiting') showDelivery(item, 'sending')
    settle(item.local, id, tid)
    // "Sending" stays until the server says how the delivery is going.
    box.loadDeliveries(tid).catch(() => {})
    if (box.group && item.answers) box.setKeywords([item.answers], { $answered: true, [replyMark(user.value.id)]: true }).catch(() => {})
    else box.refreshCounts()
  }

  // The outbox: messages on their way, each kept on the device until the
  // server has it, so they go even if this page is closed and opened again
  // later. One tab at a time has a message (its lock): two never send it.
  const outbox = []
  const outKey = (key) => `${store()}:out:${key}`
  const keepItem = ({ key, email, m, answers, olds, unsure, draft }) => kvSet(outKey(key), {
    user: boot.value?.mail?.address, key, email, answers, olds, unsure, draft,
    m: { ...m, attachments: (m.attachments || []).map(({ blobId, type, name, size }) => ({ blobId, type, name, size })) },
  })
  let retry = 0
  let flushing = null
  async function done(item) {
    outbox.splice(outbox.indexOf(item), 1)
    await kvDel(outKey(item.key))
    ;(await item.lock)?.()
  }
  function waits(item) {
    showDelivery(item, 'waiting')
    // Tried again when the device is back online, and every half minute
    // meanwhile: the connection can drop without the browser noticing.
    clearInterval(retry)
    retry = setInterval(flushOutbox, 30000)
    return { queued: true }
  }
  function flushOutbox() {
    if (flushing || !outbox.length || !navigator.onLine) return flushing
    flushing = (async () => {
      for (const item of outbox.filter((x) => !x.busy)) {
        try {
          await deliver(item, true)
        } catch (e) {
          if (!refused(e)) return // still unreachable: next time
          // Refused now that it could be asked: the text goes back to Drafts.
          settle(item.local, null)
          const d = box.drafts.back({ m: { ...item.m, attachments: undefined }, files: item.m.attachments, olds: [...item.olds, ...(e.draft ? [e.draft] : [])], unsure: item.unsure })
          box.drafts.close(d)
          toast(`"${item.email.subject || '(no subject)'}" wasn't sent (${e.message.replace(/\.$/, '')}). It's in Drafts.`, 'error')
        }
        await done(item)
      }
      if (!outbox.length) clearInterval(retry)
    })().finally(() => (flushing = null))
    return flushing
  }

  // restoreOutbox shows what was on its way when the page last went (or a tab
  // since closed), and sends it.
  let restoring = null
  const restoreOutbox = () => (restoring ??= (async () => {
    const sent = box.byRole('sent')?.id
    if (!sent) return
    for (const at of await kvKeys(outKey(''))) {
      const key = at.slice(at.lastIndexOf(':') + 1)
      if (outbox.some((x) => x.key === key)) continue
      const lock = await hold('os-send-' + key)
      if (!lock) {
        takeUpAfter('os-send-' + key) // another tab is sending it, or was
        continue
      }
      const s = await kvGet(at)
      if (!s || s.user !== boot.value?.mail?.address) {
        lock()
        continue
      }
      const item = { ...s, local: showLocal(s.email, s.m, sent, { $seen: true }), lock }
      outbox.push(item)
      waits(item)
    }
    await flushOutbox()
  })().finally(() => (restoring = null)))

  // takeUp goes on with what this device still has to send or save: as the
  // app starts, with or without a connection, and whenever one comes back.
  const takeUp = async () => {
    if (!box.maySend()) return
    // One record held the whole outbox until January 2027.
    const was = await kvGet(store() + ':outbox')
    if (was?.user === boot.value?.mail?.address) for (const { old, ...s } of was.items || []) await keepItem({ ...s, olds: old ? [old] : [], unsure: null })
    if (was) await kvDel(store() + ':outbox')
    const sending = new Set((await Promise.all((await kvKeys(outKey(''))).map(kvGet))).map((s) => s?.draft))
    await Promise.all([restoreOutbox(), box.drafts.restore((uid) => sending.has(uid))])
  }
  window.addEventListener('online', () => takeUp().catch(() => {}))
  // takeUpAfter does so once the tab that has one of them is done or gone.
  const waiting = new Set()
  function takeUpAfter(name) {
    if (waiting.has(name)) return
    waiting.add(name)
    freed(name).then(() => {
      waiting.delete(name)
      return takeUp()
    }).catch(() => {})
  }

  // start paints from the device, then asks the server.
  box.start = async () => {
    const saved = await kvGet(store())
    if (saved?.user === boot.value.mail.address) {
      box.mailboxes.value = saved.mailboxes || []
      box.lists.value = saved.lists || {}
      // Under what the server may already have answered (a link's conversation).
      box.emails.value = { ...saved.emails, ...box.emails.value }
      box.threads.value = { ...saved.threads, ...box.threads.value }
      box.identity.value = saved.identity || null
      box.deliveries.value = saved.deliveries || {}
      countUnread()
      if (!box.group && box.mailboxes.value.length) mailReady.value = true
    }
    // The groups remembered on the device may be out of date (one deleted, or
    // the person taken off it): a group's mailbox is asked for only once the
    // server has said the person still belongs to it. The server's answer is
    // read here, not from groupBoxes: the effect that prunes that map starts
    // only after the own mailbox has loaded, which can be after the answer.
    if (box.group) {
      await whenConfirmed()
      if (!myGroups.value.some((g) => g.id === box.group.id)) {
        if (groupBoxes.get(box.group.id) === box) groupBoxes.delete(box.group.id)
        return
      }
      if (groupBoxes.get(box.group.id) !== box) return
    }
    takeUp().catch(() => {}) // does not wait for the server
    const calls = [['Mailbox/get', { properties: BOXES }]]
    if (box.maySend()) calls.push(['Identity/get', {}])
    // The own mailbox also asks what failed while the person was away.
    const [mb, idn, , ug] = await call([...calls, ...undeliveredCalls()])
    setMailboxes(mb.list || [])
    tellUndelivered(ug)
    // A person's own mailbox also lists their groups' addresses; each is sent
    // from its own box, so the copy lands in the right Sent.
    box.identity.value = idn?.list?.find((i) => i.email.toLowerCase() === box.address().toLowerCase()) || null
    if (!box.group) mailReady.value = true
    takeUp().catch(() => {})
    const inbox = box.byRole('inbox')
    if (inbox) await box.loadList(inbox.id)
    // The other standard folders are fetched once the inbox is in, so the
    // first visit to one is not blank.
    const others = box.mailboxes.value.filter((m) => m.role && m.role !== 'inbox').map((m) => m.id)
    idle(() => box.loadLists(others).catch(() => {}))
  }

  // changed reloads what a push says is out of date.
  box.changed = debounce(() => {
    box.refreshCounts().catch(() => {})
    const keys = Object.keys(box.lists.value).filter((key) => !key.startsWith('q:') && Date.now() - box.lists.value[key].at < 3600000)
    box.loadLists(keys).catch(() => {})
  }, 400)

  return box
}

export const listKey = (mailboxId, search) => (search ? 'q:' + search : mailboxId)

// STARRED and UNREAD are virtual lists kept like a folder's.
export const STARRED = 'starred'
export const UNREAD = 'unread'

// textFilter is what a search asks the engine for. Words without a letter
// or a digit (a lone "-" between two words) are left out: the engine reads
// them as operators and then finds nothing.
export function textFilter(search) {
  const words = search.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w))
  return { text: words.join(' ') || search }
}

// searchText is what localSearch looks through in a message, worked out once
// for each: a search goes over every mailbox on every key.
const searchTexts = new WeakMap()
function searchText(e) {
  let text = searchTexts.get(e)
  if (text === undefined) {
    const people = [...(e.from || []), ...(e.to || []), ...(e.cc || [])].map((a) => (a.name || '') + ' ' + a.email).join(' ')
    const body = Object.values(e.bodyValues || {}).map((v) => v.value.replace(/<[^>]*>/g, ' ')).join(' ')
    text = (people + ' ' + (e.subject || '') + ' ' + (e.preview || '') + ' ' + body).toLowerCase()
    searchTexts.set(e, text)
  }
  return text
}

// --- invitations ---------------------------------------------------------------

const isCalendar = (a) => a.type === 'text/calendar' || a.type === 'application/ics' || /\.ics$/i.test(a.name || '')
export const calendarPart = (email) => (email.attachments || []).find(isCalendar)
// The invitation card stands for the calendar parts, so they are not listed as files.
export const notCalendar = (a) => !isCalendar(a)

// invitations holds each calendar part parsed (null for one that is not
// readable), by blob id. A conversation's are fetched with the conversation,
// so its card is drawn with the message.
export const invitations = signal({})
const asking = new Set()
export function loadInvitation(part) {
  if (!part || part.blobId in invitations.value || asking.has(part.blobId)) return
  asking.add(part.blobId)
  fetch(`/api/mail/blob/${part.blobId}/invite.ics?type=text%2Fcalendar&dl=1`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.text() : ''))
    .then((text) => (invitations.value = { ...invitations.value, [part.blobId]: text ? parseICS(text) : null }))
    .catch(() => {})
    .finally(() => asking.delete(part.blobId))
}

// A message being sent has a local id until the server gives it one.
export const isLocal = (id) => id.startsWith('local-')

// splitAddrs splits an address field the way people type or paste one:
// commas, semicolons and new lines separate entries, except inside quotes or
// <…> ("Smith, Isabel" <i@x.com> is one), and spaces separate bare addresses
// (a@x.com b@y.com) but not the words of a name.
const BARE = /^[^@\s<>",;]+@[^@\s<>",;]+\.[^@\s<>",;]+$/
export function splitAddrs(text) {
  const parts = ['']
  let quoted = false, angled = false
  for (const ch of text || '') {
    if (ch === '"') quoted = !quoted
    else if (!quoted && ch === '<') angled = true
    else if (!quoted && ch === '>') angled = false
    else if (!quoted && !angled && /[,;\n]/.test(ch)) { parts.push(''); continue }
    parts[parts.length - 1] += ch
  }
  return parts.flatMap((p) => {
    const words = p.trim().split(/\s+/).filter(Boolean)
    return words.length > 1 && words.every((w) => BARE.test(w)) ? words : words.length ? [p.trim()] : []
  })
}

// addrText writes one address for an address field, quoting a name that
// splitAddrs would otherwise split.
export const addrText = (a) => !a.name || !a.email ? a.email || a.name || '' : /[,;"<>]/.test(a.name) ? `"${a.name.replace(/"/g, '')}" <${a.email}>` : `${a.name} <${a.email}>`

// The person's own mailbox. Other parts of the suite (home, calendar, search)
// work with it through these names.
export const own = makeBox(null)
export const { mailboxes, lists, emails, threads, identity } = own
export const boxByRole = own.byRole
export const ensureMailbox = own.ensureMailbox

// Group mailboxes, made as the person joins groups and dropped as they leave.
const groupBoxes = new Map() // group id -> box

// countUnread sets the Mail badge: unread mail the person is expected to
// answer, in their own inbox and the inboxes of the groups they send from.
// Groups they only view are left out.
function countUnread() {
  let n = own.byRole('inbox')?.unreadEmails || 0
  for (const b of groupBoxes.values()) if (b.maySend()) n += b.byRole('inbox')?.unreadEmails || 0
  if (n !== unread.value.mail) unread.value = { ...unread.value, mail: n }
}

const whenConfirmed = () =>
  confirmed.value ? Promise.resolve() : new Promise((resolve) => {
    const stop = effect(() => {
      if (confirmed.value) {
        stop?.()
        resolve()
      }
    })
  })

// boxFor returns the mailbox of a group the person belongs to (own for none).
export function boxFor(group) {
  if (!group) return own
  let box = groupBoxes.get(group.id)
  if (!box) {
    box = makeBox(group)
    groupBoxes.set(group.id, box)
    box.start().catch(() => {})
  }
  box.group = group
  return box
}

// allBoxes: every mailbox the person can open, their own first.
export const allBoxes = () => [own, ...myGroups.value.map(boxFor)]

let events = null
let stopGroups = null

export async function startMail() {
  if (events || !boot.value?.mail?.ready) return
  // New mail arrives as a push, not a poll. One stream carries every
  // mailbox the person can open, each change under its account's id. It is
  // opened alongside the first fetch, and each time it (re)connects the lists
  // asked for before then are asked again (catchUp): what changed while it
  // was not listening is never pushed.
  events = new EventSource('/api/mail/events')
  events.addEventListener('open', () => {
    const listening = Date.now()
    own.catchUp(listening)
    for (const box of groupBoxes.values()) box.catchUp(listening)
  })
  events.addEventListener('state', (e) => {
    let changed = {}
    try {
      changed = JSON.parse(e.data).changed || {}
    } catch {}
    const types = Object.assign({}, ...Object.values(changed))
    if (!Object.keys(types).length) own.changed()
    for (const [account, kinds] of Object.entries(changed)) {
      if (!kinds.Email && !kinds.Mailbox) continue
      if (account === boot.value?.mail?.accountId) own.changed()
      for (const box of groupBoxes.values()) if (box.group.accountId === account) box.changed()
    }
    // Calendar and contacts subscribe for their own kinds.
    for (const fn of onPush) fn(types)
  })
  try {
    await own.start()
  } catch {}
  if (!events) return // stopped meanwhile
  stopGroups = effect(() => {
    const mine = new Set(myGroups.value.map((g) => g.id))
    for (const id of groupBoxes.keys()) if (!mine.has(id)) groupBoxes.delete(id)
    myGroups.value.forEach(boxFor)
    untracked(countUnread)
  })
}

// onPush: functions called with the kinds of data that just changed.
export const onPush = new Set()

export function stopMail() {
  events?.close()
  events = null
  stopGroups?.()
  stopGroups = null
  groupBoxes.clear()
}
