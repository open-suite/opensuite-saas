// hold takes a lock that only one tab of this browser can have. It resolves
// to a function that lets it go (closing the tab does too), or to null when
// another tab has it; with wait, only once it can be had. A browser without
// locks is taken to have one tab.
export function hold(name, wait = false) {
  if (!navigator.locks) return Promise.resolve(() => {})
  return new Promise((resolve) => {
    navigator.locks.request(name, { ifAvailable: !wait }, (lock) => (lock ? new Promise((release) => resolve(release)) : resolve(null))).catch(() => resolve(() => {}))
  })
}

// freed resolves once no other tab has it. One that is closing can keep it a
// moment into the next start of the app.
export const freed = (name) => navigator.locks.request(name, () => {})
