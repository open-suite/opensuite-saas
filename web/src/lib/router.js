import { signal, computed } from '@preact/signals'

export const path = signal(location.pathname)
export const query = signal(location.search)

export const parts = computed(() => path.value.split('/').filter(Boolean))

// previous is the in-app path before the current one (null after a load),
// for screens that offer a way back to where the person came from.
export let previous = null

export function navigate(to, { replace = false } = {}) {
  const url = new URL(to, location.origin)
  if (url.pathname === path.value && url.search === query.value) return
  history[replace ? 'replaceState' : 'pushState'](null, '', url.pathname + url.search)
  if (!replace) previous = path.value
  path.value = url.pathname
  query.value = url.search
}

// A layer is something opened over a screen without leaving it (a mail
// conversation over the list). Opening one adds a step to the history, so the
// phone's Back closes it instead of leaving the screen; its state (data)
// lives in that step, so coming back to the screen reopens it.
export const layer = (name) => (history.state?.layer === name ? history.state : null)
export function openLayer(name, data) {
  const here = location.pathname + location.search
  if (layer(name)) history.replaceState({ ...data, layer: name }, '', here)
  else history.pushState({ ...data, layer: name }, '', here)
}
// closeLayer goes back a step when the layer has one; the popstate then
// closes it on screen.
export function closeLayer(name) {
  if (!layer(name)) return false
  history.back()
  return true
}

addEventListener('popstate', () => {
  previous = path.value
  path.value = location.pathname
  query.value = location.search
})

// In-app links are plain <a href>; this turns them into instant navigations.
addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const a = e.target.closest?.('a[href]')
  if (!a || a.target || a.hasAttribute('download')) return
  const url = new URL(a.href, location.origin)
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return
  e.preventDefault()
  navigate(url.pathname + url.search)
})
