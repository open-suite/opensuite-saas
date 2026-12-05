// Mail data layer: JMAP through the suite's own endpoint. Folders, message
// lists and opened conversations are kept on the device, so the inbox paints
// from local data and opening a message does not wait on the network.
//
// A person has their own mailbox and one more for each group they belong to
// (a shared inbox such as sales@). Each is a box with the same shape; the
// server picks the group's mailbox from ?group= and decides by the person's
// role what they may do in it.
import { signal, computed, effect, untracked } from '@preact/signals'
import { boot, unread, user, toast } from './store.js'
import { navigate } from './router.js'
import { api } from './api.js'
import { kvGet, kvSet } from './idb.js'
import { debounce, idle } from './util.js'
import { isPdf, keepPdf, pdfKey } from './pdf.js'

export const mailReady = signal(false)

const SUMMARY = ['id', 'threadId', 'mailboxIds', 'keywords', 'from', 'to', 'cc', 'subject', 'receivedAt', 'preview', 'hasAttachment']
const FULL = [...SUMMARY, 'bcc', 'replyTo', 'messageId', 'inReplyTo', 'references', 'sentAt', 'htmlBody', 'textBody', 'bodyValues', 'attachments']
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

// The groups whose mail this person can open, with their role in each.
export const myGroups = computed(() => (boot.value?.groups || []).filter((g) => g.role))

// groupQuery is what every mail request adds to work in a group's mailbox.
export const groupQuery = (group, sep = '?') => (group ? sep + 'group=' + encodeURIComponent(group.id) : '')

// attachmentURL is where an attachment's bytes are served; extra adds query
// parameters ('&dl=1' for a download).
export const attachmentURL = (a, group, extra = '') => `/api/mail/blob/${a.blobId}/${encodeURIComponent(a.name || 'attachment')}?type=${encodeURIComponent(a.type)}${extra}${groupQuery(group, '&')}`

// zipURL downloads several attachments as one zip ("Download all").
export const zipURL = (list, name, group) =>
  `/api/mail/zip/${encodeURIComponent(name)}?` + list.map((a) => `b=${encodeURIComponent(a.blobId)}&n=${encodeURIComponent(a.name || 'attachment')}&t=${encodeURIComponent(a.type || '')}`).join('&') + groupQuery(group, '&')

export async function jmap(calls, group) {
  // passive: mail traffic never changes what /api/boot reports
  const res = await api('POST', '/api/mail/jmap' + groupQuery(group), { methodCalls: calls.map((c, i) => [c[0], c[1], c[2] || String(i)]) }, { passive: true })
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
  const call = (calls) => jmap(calls, box.group)
  const store = () => (box.group ? 'mail:' + box.group.id : 'mail')
  // Users and group admins may write in a group's mailbox; viewers only read.
  box.maySend = () => !box.group || box.group.role !== 'viewer'
  box.address = () => (box.group ? box.group.email : boot.value?.mail?.address)

  const persist = debounce(() => {
    // Keep the device copy bounded: summaries for what is listed, bodies for
    // the most recently opened conversations.
    const keep = new Set()
    for (const l of Object.values(box.lists.value)) l.ids.slice(0, PAGE).forEach((id) => keep.add(id))
    const slim = {}
    let bodies = 0
    for (const [id, e] of Object.entries(box.emails.value)) {
      if (!keep.has(id)) continue
      slim[id] = e.bodyValues && bodies++ > 40 ? Object.fromEntries(SUMMARY.map((k) => [k, e[k]])) : e
    }
    const deliveries = Object.fromEntries(Object.entries(box.deliveries.value).filter(([id]) => slim[id]))
    kvSet(store(), { user: boot.value?.mail?.address, mailboxes: box.mailboxes.value, lists: box.lists.value, emails: slim, threads: box.threads.value, identity: box.identity.value, deliveries })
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

  function mergeEmails(list) {
    const next = { ...box.emails.value }
    for (const e of list) next[e.id] = { ...next[e.id], ...e }
    box.emails.value = next
  }

  box.byRole = (role) => box.mailboxes.value.find((m) => m.role === role)

  // loadList fetches one page of conversations for a folder or a search.
  box.loadList = async (mailboxId, { search = '', more = false } = {}) => {
    const key = listKey(mailboxId, search)
    const cur = box.lists.value[key]
    const position = more && cur ? cur.ids.length : 0
    const filter = search ? textFilter(search) : mailboxId === STARRED ? { hasKeyword: '$flagged' } : { inMailbox: mailboxId }
    const [q, g, t, mb] = await call([
      ['Email/query', { filter, sort: [{ property: 'receivedAt', isAscending: false }], collapseThreads: true, position, limit: PAGE, calculateTotal: true }, 'q'],
      ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: SUMMARY }, 'g'],
      ['Thread/get', { '#ids': { resultOf: 'g', name: 'Email/get', path: '/list/*/threadId' } }, 't'],
      ['Mailbox/get', { properties: BOXES }, 'm'],
    ])
    mergeEmails(g.list || [])
    box.threads.value = { ...box.threads.value, ...Object.fromEntries((t.list || []).map((x) => [x.id, x.emailIds])) }
    if (mb.list) setMailboxes(mb.list)
    const ids = more && cur ? [...cur.ids, ...q.ids.filter((id) => !cur.ids.includes(id))] : q.ids
    box.lists.value = { ...box.lists.value, [key]: { ids, total: q.total ?? ids.length, at: Date.now() } }
    persist()
    // Warm the conversations at the top of the list so opening one is instant.
    // Their PDFs are put on the device too, in the background.
    if (!more) idle(() => (g.list || []).slice(0, 8).forEach((e) => box.loadThread(e.threadId, true).then(() => keepThreadFiles(e.threadId))))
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

  const loading = new Map()
  const asked = new Set() // conversations whose deliveries were asked for this session

  // loadThread fetches every message of a conversation with bodies.
  box.loadThread = (threadId, quiet = false) => {
    const have = box.threads.value[threadId]
    if (have && have.every((id) => box.emails.value[id]?.bodyValues)) return Promise.resolve()
    if (loading.has(threadId)) return loading.get(threadId)
    // A group's viewers may not ask what happened to the group's mail.
    if (box.maySend()) asked.add(threadId)
    const p = call([
      ['Thread/get', { ids: [threadId] }, 't'],
      ['Email/get', { '#ids': { resultOf: 't', name: 'Thread/get', path: '/list/*/emailIds' }, properties: FULL, fetchHTMLBodyValues: true, fetchTextBodyValues: true, maxBodyValueBytes: 1500000 }, 'g'],
      ...(box.maySend() ? submissionCalls(threadId) : []),
    ])
      .then(([t, g, , sg]) => {
        mergeEmails(g.list || [])
        mergeDeliveries(sg)
        if (t.list?.[0]) box.threads.value = { ...box.threads.value, [threadId]: t.list[0].emailIds }
        persist()
      })
      .catch((e) => {
        if (!quiet) throw e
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
    await call([['Email/set', { update: Object.fromEntries(ids.map((id) => [id, patch])) }]])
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
  box.markRead = (ids) => box.setKeywords(ids, box.group ? { $seen: true, [readMark(user.value.id)]: true } : { $seen: true })
  // markUnread is its opposite, for the people who may write here: in a
  // group the conversation stops saying that they read it.
  box.markUnread = (ids) => box.setKeywords(ids, box.group ? { $seen: false, [readMark(user.value.id)]: false } : { $seen: false })

  // countMatches says how many conversations here a search finds.
  box.countMatches = async (search) => {
    const [q] = await call([['Email/query', { filter: textFilter(search), collapseThreads: true, limit: 1, calculateTotal: true }]])
    return q.total || 0
  }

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

  box.uploadAttachment = async (file) => {
    const res = await api('POST', '/api/mail/upload' + groupQuery(box.group), file, { type: file.type || 'application/octet-stream', passive: true })
    return { blobId: res.blobId, type: file.type || 'application/octet-stream', name: file.name, size: file.size }
  }

  // draftEmail is a message in Drafts, as JMAP creates it.
  function draftEmail({ to, cc, bcc, subject, html, text, attachments = [], inReplyTo, references }) {
    const me = box.identity.value
    const email = {
      mailboxIds: { [box.byRole('drafts')?.id]: true },
      keywords: { $draft: true, $seen: true },
      from: [{ name: box.group ? box.group.name : me?.name || user.value?.name, email: me?.email || box.address() }],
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

  // saveDraft keeps an unsent message in Drafts. A message cannot be edited,
  // so each save is a new one that replaces the copy saved before. It
  // resolves to the new copy's id.
  box.saveDraft = async (m, replaces) => {
    const [set] = await call([['Email/set', { create: { d: draftEmail(m) }, ...(replaces ? { destroy: [replaces] } : {}) }]])
    if (set.notCreated?.d) throw new Error(set.notCreated.d.description || "That draft couldn't be saved.")
    // Drafts is on the device before it is opened.
    const drafts = box.byRole('drafts')?.id
    if (drafts && !box.lists.value[drafts]) box.loadList(drafts).catch(() => {})
    box.changed()
    return set.created.d.id
  }

  box.dropDraft = async (id) => {
    await call([['Email/set', { destroy: [id] }]])
    box.changed()
  }

  // send stores the message and submits it in one request (replacing the
  // draft it was written in, if any); the server moves it from Drafts to
  // Sent once it has been accepted for delivery. A reply from a group marks
  // the message it answers, so the group sees who did.
  box.send = async ({ replaces, answers, ...m }) => {
    const drafts = box.byRole('drafts')?.id
    const sent = box.byRole('sent')?.id
    const me = box.identity.value
    const email = draftEmail(m)
    const [set, sub] = await call([
      ['Email/set', { create: { m: email }, ...(replaces ? { destroy: [replaces] } : {}) }],
      ['EmailSubmission/set', {
        create: { s: { identityId: me.id, emailId: '#m' } },
        onSuccessUpdateEmail: { '#s': { ['mailboxIds/' + drafts]: null, ['mailboxIds/' + sent]: true, 'keywords/$draft': null } },
      }],
    ])
    const err = set.notCreated?.m || sub.notCreated?.s
    if (err) {
      // A message stored but not submitted stays in Drafts as the draft.
      throw Object.assign(new Error(err.description || "That message couldn't be sent."), { draft: set.created?.m?.id })
    }
    if (box.group && answers) box.setKeywords([answers], { $answered: true, [replyMark(user.value.id)]: true }).catch(() => {})
    else box.refreshCounts()
  }

  // start paints from the device, then asks the server.
  box.start = async () => {
    const saved = await kvGet(store())
    if (saved?.user === boot.value.mail.address) {
      box.mailboxes.value = saved.mailboxes || []
      box.lists.value = saved.lists || {}
      box.emails.value = saved.emails || {}
      box.threads.value = saved.threads || {}
      box.identity.value = saved.identity || null
      box.deliveries.value = saved.deliveries || {}
      countUnread()
      if (!box.group && box.mailboxes.value.length) mailReady.value = true
    }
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
    const inbox = box.byRole('inbox')
    if (inbox) await box.loadList(inbox.id)
  }

  // changed reloads what a push says is out of date.
  box.changed = debounce(() => {
    box.refreshCounts().catch(() => {})
    for (const key of Object.keys(box.lists.value)) {
      if (!key.startsWith('q:') && Date.now() - box.lists.value[key].at < 3600000) box.loadList(key).catch(() => {})
    }
  }, 400)

  return box
}

export const listKey = (mailboxId, search) => (search ? 'q:' + search : mailboxId)

// STARRED is the list of starred conversations, kept like a folder's.
export const STARRED = 'starred'

// textFilter is what a search asks the engine for. Words without a letter
// or a digit (a lone "-" between two words) are left out: the engine reads
// them as operators and then finds nothing.
export function textFilter(search) {
  const words = search.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w))
  return { text: words.join(' ') || search }
}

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

let events = null
let stopGroups = null

export async function startMail() {
  if (events || !boot.value?.mail?.ready) return
  try {
    await own.start()
  } catch {}
  stopGroups = effect(() => {
    const mine = new Set(myGroups.value.map((g) => g.id))
    for (const id of groupBoxes.keys()) if (!mine.has(id)) groupBoxes.delete(id)
    myGroups.value.forEach(boxFor)
    untracked(countUnread)
  })
  // New mail arrives as a push, not a poll. One stream carries every
  // mailbox the person can open, each change under its account's id.
  events = new EventSource('/api/mail/events')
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
