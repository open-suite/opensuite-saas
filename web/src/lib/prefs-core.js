// Pure helpers for configurable Mail conversation toolbar and mobile bottom bar.
// Kept free of DOM/JSX imports so Node unit tests can import it directly.

export const DEFAULT_THREAD_ACTIONS = ['replyAll', 'archive', 'delete', 'forward', 'star', 'unread', 'reply']
export const DEFAULT_THREAD_CUTOFF = 3
export const DEFAULT_NAV_PINS = ['home', 'mail', 'calendar', 'chat']
export const MAX_NAV_PINS = 4

// normalizeThreadActions keeps valid action IDs in user order and appends any
// missing defaults so upgrades never lose an action.
export function normalizeThreadActions(saved) {
  const valid = new Set(DEFAULT_THREAD_ACTIONS)
  const out = []
  for (const id of Array.isArray(saved) ? saved : []) {
    if (valid.has(id) && !out.includes(id)) out.push(id)
  }
  for (const id of DEFAULT_THREAD_ACTIONS) {
    if (!out.includes(id)) out.push(id)
  }
  return out
}

// splitThreadActions splits the available action objects into those shown
// directly in the top bar (first `cutoff`) and those demoted to the overflow menu.
export function splitThreadActions(availableById, savedOrder, cutoff = DEFAULT_THREAD_CUTOFF) {
  const order = normalizeThreadActions(savedOrder)
  const list = order.map((id) => availableById[id]).filter(Boolean)
  const n = Math.max(1, Math.min(list.length, Number.isFinite(Number(cutoff)) ? Math.round(Number(cutoff)) : DEFAULT_THREAD_CUTOFF))
  return {
    visible: list.slice(0, n),
    overflow: list.slice(n),
  }
}

// resolveNavPins picks up to MAX_NAV_PINS items for the mobile bottom bar from
// `available` ({ key, ... }), falling back to DEFAULT_NAV_PINS for any empty slots.
export function resolveNavPins(savedKeys, available) {
  const byKey = new Map(available.map((it) => [it.key, it]))
  const pinnedKeys = []
  const source = Array.isArray(savedKeys) && savedKeys.length ? savedKeys : DEFAULT_NAV_PINS
  for (const k of source) {
    if (byKey.has(k) && !pinnedKeys.includes(k) && pinnedKeys.length < MAX_NAV_PINS) {
      pinnedKeys.push(k)
    }
  }
  for (const k of DEFAULT_NAV_PINS) {
    if (byKey.has(k) && !pinnedKeys.includes(k) && pinnedKeys.length < MAX_NAV_PINS) {
      pinnedKeys.push(k)
    }
  }
  for (const it of available) {
    if (!pinnedKeys.includes(it.key) && pinnedKeys.length < MAX_NAV_PINS) {
      pinnedKeys.push(it.key)
    }
  }
  const pinnedSet = new Set(pinnedKeys)
  return {
    pinned: pinnedKeys.map((k) => byKey.get(k)),
    more: available.filter((it) => !pinnedSet.has(it.key)),
  }
}
