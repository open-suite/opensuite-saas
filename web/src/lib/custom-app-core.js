// Pure logic for custom apps (delta merging and permission resolution).
// Kept free of DOM/JSX imports so Node unit tests can import it directly.

export function applyRecordsDelta(current, { records = [], gone = [] }, pendingIds = new Set()) {
  const goneSet = new Set(gone)
  const map = new Map()
  for (const r of current) {
    if (!goneSet.has(r.id) || pendingIds.has(r.id)) map.set(r.id, r)
  }
  for (const r of records) {
    if (!pendingIds.has(r.id)) map.set(r.id, r)
  }
  return [...map.values()]
}

export function resolveAppAccess(appsList, slug) {
  const a = (appsList || []).find((x) => x.slug === slug)
  if (!a || !a.enabled || !a.role) {
    return {
      allowed: false,
      role: '',
      canWrite: false,
      canAdmin: false,
      allTabs: false,
      tabs: [],
      canTab: () => false,
    }
  }
  const allTabs = !!a.allTabs || (a.tabs || []).includes('*')
  const tabs = allTabs ? ['*'] : (a.tabs || [])
  return {
    allowed: true,
    role: a.role,
    canWrite: a.role === 'editor' || a.role === 'admin',
    canAdmin: a.role === 'admin',
    allTabs,
    tabs,
    canTab: (tabId) => allTabs || !tabId || tabs.includes(tabId),
  }
}
