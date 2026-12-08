// The phone's More sheet: the sections that are not in the bottom bar, the
// account and Sign out, in a sheet over the screen. It is a history layer
// (lib/router.js), so Back closes it; so do Escape, a tap outside and a swipe
// down. Choosing a section takes the layer's place in the history, so Back
// from there returns to the screen the sheet was opened over, not to it.
import { signal } from '@preact/signals'
import { useRef } from 'preact/hooks'
import { LogOut } from 'lucide-preact'
import { layer, openLayer, closeLayer, navigate } from '../lib/router.js'
import { cx } from '../lib/util.js'
import { Avatar } from '../ui.jsx'

const MORE = 'more'
export const moreOpen = signal(!!layer(MORE))
addEventListener('popstate', () => (moreOpen.value = !!layer(MORE)))
// Listening from the start, not from an effect: an effect runs after the
// paint, and an Escape pressed in between was lost.
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !moreOpen.value) return
  e.preventDefault()
  closeMore()
})

export function openMore() {
  if (moreOpen.value) return
  openLayer(MORE)
  moreOpen.value = true
}

// closeMore hides the sheet in this frame; the history step goes after it.
export function closeMore() {
  if (!moreOpen.value) return
  moreOpen.value = false
  closeLayer(MORE)
}

function go(to) {
  const url = new URL(to, location.origin)
  if (url.pathname + url.search === location.pathname + location.search) return closeMore()
  moreOpen.value = false
  navigate(to, { replace: !!layer(MORE) })
}

// items: { to | onSelect, key, icon, label, count } for every section the
// bar does not show. section: the screen on show, marked in the sheet.
export function MoreSheet({ items, section, me, onSignOut }) {
  const sheet = useRef()

  // A swipe down from the top of the sheet drags it, and past 70 px closes
  // it. The drag moves the element directly: no render per touch.
  const drag = useRef(null)
  const onTouchStart = (e) => {
    drag.current = sheet.current.scrollTop > 0 ? null : { y: e.touches[0].clientY, dy: 0 }
  }
  const onTouchMove = (e) => {
    const d = drag.current
    if (!d) return
    d.dy = Math.max(0, e.touches[0].clientY - d.y)
    sheet.current.style.transform = d.dy ? `translateY(${d.dy}px)` : ''
  }
  const onTouchEnd = () => {
    const d = drag.current
    drag.current = null
    if (!d) return
    if (d.dy > 70) closeMore()
    else sheet.current.style.transform = ''
  }

  const pick = (it) => (e) => {
    if (it.onSelect) {
      closeMore()
      it.onSelect()
      return
    }
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    go(it.to)
  }
  return (
    <>
      <div class="more-back" onClick={closeMore} />
      <div ref={sheet} class="more-sheet" role="dialog" aria-modal="true" aria-label="More" onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}>
        <div class="more-grip" aria-hidden="true" />
        <a class={cx('more-me', section === 'account' && 'on')} href="/account" onClick={pick({ to: '/account' })}>
          <Avatar name={me.name} id={me.id} size={44} />
          <span class="grow">
            <b class="ellipsis">{me.name}</b>
            <span class="ellipsis">{me.email}</span>
          </span>
          <span class="more-me-go">Your account</span>
        </a>
        <nav class="more-grid" aria-label="More sections">
          {items.map((it) => {
            const Icon = it.icon
            const body = (
              <>
                <span class="more-icon"><Icon size={26} strokeWidth={1.8} /></span>
                <span class="more-label">{it.label}</span>
                {it.count > 0 && <span class="count">{it.count > 99 ? '99+' : it.count}</span>}
              </>
            )
            const cls = cx('more-item', section === it.key && 'on')
            return it.to
              ? <a key={it.key} class={cls} href={it.to} onClick={pick(it)} aria-current={section === it.key ? 'page' : undefined}>{body}</a>
              : <button key={it.key} type="button" class={cls} onClick={pick(it)}>{body}</button>
          })}
        </nav>
        <button type="button" class="more-row" onClick={pick({ onSelect: onSignOut })}><LogOut size={20} />Sign out</button>
      </div>
    </>
  )
}
