// The admin console's overview: the organisation's domains with their DNS
// records, its storage use, and the removals of people that are still
// completing. Kept on the device, so Admin paints its real
// content at once, and fetched again at idle after start and whenever Admin
// opens. People, groups and the plan's limits come from the boot object.
import { stored } from './store.js'
import { get } from './api.js'

export const overview = stored('os:admin')

// setDomains keeps a domain change's answer (the list after it).
export const setDomains = (domains) => (overview.value = { ...overview.value, domains })

// setLeaving keeps what a removal answered: the removal as it stands while
// the mail or chat service has not confirmed its part, nothing once it has.
export const setLeaving = (id, removal) =>
  (overview.value = { ...overview.value, removing: [...(overview.value?.removing || []).filter((x) => x.id !== id), ...(removal ? [removal] : [])] })

export const loadAdmin = () => get('/api/admin/overview').then(({ people, ...o }) => (overview.value = o)).catch(() => {})
