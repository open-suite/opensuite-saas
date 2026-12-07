// Groups: shared mailboxes with an address of their own (sales@, support@).
// Everyone in the organisation sees them in the boot object; changes go
// through the public API, which applies the same rules to the app as to
// programs, and the boot object is refreshed after each.
import { computed } from '@preact/signals'
import { boot, isAdmin, org, patchBoot, people, peopleById, user } from './store.js'
import { api, refreshBoot } from './api.js'

export const groups = computed(() => boot.value?.groups || [])

// shortName is a group's name inside its own organisation, where the
// organisation's name in front of it ("Kenton Asian Bookings") says nothing
// and pushes the part that does out of a narrow list. Outside, the
// organisation's name goes in front (senderName).
export function shortName(g) {
  const prefix = (org.value?.name || '').trim()
  if (!prefix || g.name.length <= prefix.length || g.name.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return g.name
  const rest = g.name.slice(prefix.length).replace(/^[\s\-–—:·|]+/, '')
  return rest && rest !== g.name.slice(prefix.length) ? rest : g.name
}

// senderName is the name a group's mail goes out under: "Acme Sales",
// so a recipient sees who wrote. A group named with the organisation's name
// already keeps its name. server/groups.go senderName does the same for the
// API.
export function senderName(g) {
  const o = (org.value?.name || '').trim()
  const name = g.name.trim()
  return !o || name.toLowerCase().startsWith(o.toLowerCase()) ? name : o + ' ' + name
}

export const roleName = { viewer: 'Viewer', user: 'User', admin: 'Group admin' }
export const roleHelp = {
  viewer: 'Reads the group’s mail',
  user: 'Reads, and sends and replies as the group',
  admin: 'Also manages viewers and users',
}

export const postingName = (orgName) => ({
  anyone: 'Anyone, including people outside ' + orgName,
  organisation: 'Only people in ' + orgName,
  members: 'Only the group’s members',
})

// mayManage: the organisation's administrators manage every group, group
// admins their own.
export const mayManage = (g) => isAdmin.value || g.role === 'admin'

// mayAppoint: only the organisation's administrators make or unmake group
// admins.
export const mayAppoint = () => isAdmin.value

// addressProblem says, as one types, what is wrong with a new person's or
// group's address, from what the device already knows (the server checks
// again, and also refuses reserved names); "" if nothing.
const localPart = /^[a-z0-9][a-z0-9._-]{0,30}[a-z0-9]$/
export function addressProblem(username, domain) {
  const name = username.trim().toLowerCase()
  if (!localPart.test(name)) return 'Use 2 to 32 letters, digits, dots or dashes.'
  const email = name + '@' + domain
  if (people.value.some((p) => p.email.toLowerCase() === email) || groups.value.some((g) => g.email.toLowerCase() === email)) return 'That address is taken.'
  return ''
}

const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })

// put replaces one group on the device (null removes it).
function put(id, g) {
  const rest = groups.value.filter((x) => x.id !== id)
  patchBoot({ groups: g ? [...rest, g].sort((a, b) => byName(a.name, b.name)) : rest })
}

// A change shows on the device at once and is sent behind, one at a time per
// group, so the server applies them in the order they were made (add, then
// change the role, then remove must not land the other way round). The
// server answers with the group as it now is; that answer is put in only
// once no other change to the group is on its way (an earlier answer would
// take a later change off the screen for a moment). If every change failed,
// the group goes back to how it was. A refusal is thrown for the caller.
const inflight = new Map() // group id → { n, before, after, queue }
async function change(g, method, path, body, edit) {
  let f = inflight.get(g.id)
  if (!f) inflight.set(g.id, (f = { n: 0, before: groups.value.find((x) => x.id === g.id) || null, after: undefined, queue: Promise.resolve() }))
  f.n++
  const now = groups.value.find((x) => x.id === g.id)
  if (now) put(g.id, edit(now))
  const sent = f.queue.then(() => api(method, '/api/v1/groups/' + g.id + path, body))
  f.queue = sent.catch(() => {})
  try {
    const out = await sent
    f.after = out?.id ? out : null
  } finally {
    if (--f.n === 0) {
      inflight.delete(g.id)
      put(g.id, f.after === undefined ? f.before : f.after)
      // The mailboxes a member sees follow the boot object.
      refreshBoot()
    }
  }
}

// withMember sets one member's role (role '' removes them), in the order the
// server keeps (by name).
function withMember(g, id, role) {
  const name = (m) => peopleById.value[m.id]?.name || ''
  const members = g.members.filter((m) => m.id !== id)
  if (role) members.push({ id, role })
  // A role of one's own shown before the server has it is marked pending:
  // the group's mailbox opens only once the server says so (lib/mail.js).
  const mine = id === user.value?.id ? { role: role || undefined, pending: true } : {}
  return { ...g, ...mine, members: members.sort((a, b) => byName(name(a), name(b))) }
}

// createGroup waits for the server: the mailbox is made in the mail engine
// and the group's id comes from there.
export async function createGroup(form) {
  const out = await api('POST', '/api/v1/groups', form)
  put(out.id, out)
  refreshBoot()
  return out
}
export const updateGroup = (g, patch) => change(g, 'PATCH', '', patch, (x) => ({ ...x, name: patch.name.trim(), description: patch.description.trim(), posting: patch.posting }))
export const deleteGroup = (g) => change(g, 'DELETE', '', undefined, () => null)
export const setMember = (g, id, role) => change(g, 'PUT', `/members/${id}`, { role }, (x) => withMember(x, id, role))
export const removeMember = (g, id) => change(g, 'DELETE', `/members/${id}`, undefined, (x) => withMember(x, id, ''))
