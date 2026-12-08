// The phone's More sheet: the sections that are not in the bottom bar, the
// account and Sign out, in a sheet over the screen. It is an overlay
// (pushBack in lib/router.js), so Back and Escape close it; so do a tap
// outside and a swipe down. Choosing a section navigates, which takes the
// sheet's step off the history first, so Back from there returns to the
// screen the sheet was opened over.
import { signal } from '@preact/signals'
import { useRef } from 'preact/hooks'
import { LogOut } from 'lucide-preact'
import { pushBack, navigate } from '../lib/router.js'
import { cx } from '../lib/util.js'
import { Avatar } from '../ui.jsx'

export const moreOpen = signal(false)
let release = null

// Registered on open, not in an effect, so Escape pressed before the first
// paint already closes it.
export function openMore() {
  if (moreOpen.value) return
  moreOpen.value = true
  release = pushBack(() => {
    release = null
    moreOpen.value = false
  })
}

// closeMore: the sheet closing by itself (a tap outside, a swipe, More again).
export function closeMore() {
  if (!moreOpen.value) return
  moreOpen.value = false
  const r = release
  release = null
  r?.()
}

function go(to) {
  const url = new URL(to, location.origin)
  if (url.pathname + url.search === location.pathname + location.search) return closeMore()
  navigate(to)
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
