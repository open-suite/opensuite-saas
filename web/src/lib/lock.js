// hold takes a lock that only one tab of this browser can have. It resolves
// to a function that lets it go (closing the tab does too), or to null when
// another tab has it. A browser without locks is taken to have one tab.
export function hold(name) {
  if (!navigator.locks) return Promise.resolve(() => {})
  return new Promise((resolve) => {
    navigator.locks.request(name, { ifAvailable: true }, (lock) => (lock ? new Promise((release) => resolve(release)) : resolve(null))).catch(() => resolve(() => {}))
  })
}
