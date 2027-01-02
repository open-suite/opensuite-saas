// The one component kit every part of the suite draws from.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { X } from 'lucide-preact'
import { toasts, photoFor } from './lib/store.js'
import { useBack } from './lib/router.js'
import { update, applyUpdate } from './lib/update.js'
import { cx, initials, colorFor } from './lib/util.js'
import { waits, transfers, spoken, doingOf, progressOf, loadedOf, forgetWait, downloadFile, downloadKey } from './lib/progress.js'

// A person's picture if they have one (id may be their member id, address
// or chat id; email is for callers that know only the address), otherwise
// their initials on their colour.
export function Avatar({ name, id, email, size = 32 }) {
  const photo = photoFor(id) || photoFor(email)
  return (
    <span class="avatar" style={{ width: size, height: size, fontSize: size * 0.4, background: colorFor(id || name) }} aria-hidden="true">
      {initials(name)}
      {photo && <img class="avatar-photo" src={photo} alt="" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none' }} />}
    </span>
  )
}

// busy: what it started is under way, which a bar along its edge shows.
export function Button({ kind = 'default', icon: Icon, children, class: cls, busy, disabled, ...rest }) {
  return (
    <button type="button" class={cx('btn', 'btn-' + kind, busy && 'btn-busy', cls)} {...rest} disabled={!!busy || disabled} aria-busy={busy ? 'true' : undefined}>
      {Icon && <Icon size={16} />}
      {children}
      {busy && <Bar label="Working" />}
    </button>
  )
}

// --- waits (lib/progress.js) ---

// Bar is a progress bar: part is 0 to 1, or null when how far it is isn't
// known, which shows as a moving stripe.
export function Bar({ part = null, label }) {
  const pct = part === null ? undefined : Math.floor(part * 100)
  return (
    <span class={cx('wait-bar', part === null && 'wait-any')} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <i style={part === null ? undefined : { width: pct + '%' }} />
    </span>
  )
}

const percent = (part) => (part === null ? '' : Math.floor(part * 100) + '%')

// Wait draws the wait of k (lib/progress.js during) inside the component it
// belongs to: what is happening, how far it is, and after a failure why, with
// Retry. Nothing while there is none. names: say which file it is, where the
// component does not. onClose adds a way to put a failure away.
export function Wait({ k, class: cls, names = false, onClose }) {
  const w = waits.value[k]
  // A failure is told once: gone with the component that showed it.
  useEffect(() => () => waits.peek()[k]?.failed && forgetWait(k), [k])
  if (!w) return null
  // It may stand in a row or a card that is a link itself.
  const stop = (e) => { e.stopPropagation(); e.preventDefault() }
  if (w.failed) {
    return (
      <span class={cx('wait wait-failed', cls)} onClick={stop}>
        <span class="wait-why" title={w.failed}>{names && w.name ? w.name + ': ' : ''}{w.failed}</span>
        <button type="button" class="wait-do" onClick={(e) => { e.preventDefault(); w.retry() }}>Retry</button>
        {onClose && <button type="button" class="wait-do" aria-label="Dismiss" onClick={onClose}><X size={14} /></button>}
      </span>
    )
  }
  const part = progressOf(w)
  return (
    <span class={cx('wait', w.late && 'wait-late', cls)} onClick={stop}>
      <span class="wait-line"><span class="ellipsis">{doingOf(w)}{names && w.name ? ' ' + w.name : ''}</span><span class="wait-n">{percent(part) || loadedOf(w)}</span></span>
      <Bar part={part} label={`${doingOf(w)} ${w.name || ''}`.trim()} />
    </span>
  )
}

// Loading fills the place of something on its way: from names the download it
// waits for (lib/progress.js transfers), if that is what holds it up.
export function Loading({ doing = 'Opening', from, name = '', class: cls }) {
  const down = from && transfers.value[from]
  const w = down || {}
  const what = down ? 'Downloading' : doing
  const part = progressOf(w)
  return (
    <div class={cx('loading', cls)}>
      <span class="wait-line"><span>{what}</span><span class="wait-n">{percent(part) || loadedOf(w)}</span></span>
      <Bar part={part} label={`${what} ${name}`.trim()} />
    </div>
  )
}

// Arriving lies over an editor whose document is not on this device yet. The
// connection is tried again by itself, so there is nothing to press.
export function Arriving({ kind, offline }) {
  return (
    <div class="arriving">
      {offline ? <div class="loading loading-failed" role="status">This {kind} isn't on this device yet. It opens by itself once there is a connection.</div> : <Loading name={kind} />}
    </div>
  )
}

// Failed stands where something could not be shown: why, and Retry.
export function Failed({ why, onRetry, class: cls }) {
  return (
    <div class={cx('loading loading-failed', cls)} role="alert">
      <span>{why}</span>
      <Button onClick={onRetry}>Retry</Button>
    </div>
  )
}

// WaitOver shows the wait of k over a button that started it: the percentage
// and a bar in its place, then "Retry" (a click on the button tries again).
export function WaitOver({ k }) {
  const w = waits.value[k]
  useEffect(() => () => waits.peek()[k]?.failed && forgetWait(k), [k])
  if (!w) return null
  if (w.failed) return <span class="wait-over wait-over-failed" title={w.failed}>Retry<span class="sr">: {w.failed}</span></span>
  const part = progressOf(w)
  return <span class="wait-over"><span class="wait-n">{percent(part) || loadedOf(w) || '…'}</span><Bar part={part} label={`${w.doing} ${w.name || ''}`.trim()} /></span>
}

// DownloadLink downloads a file, showing how far it is: over the link itself,
// or, with quiet, in the component around it (a Wait of downloadKey(href)).
// It stays a link, so "Save link as" and opening it in a tab work.
export function DownloadLink({ href, name, size = 0, quiet = false, onClick, children, class: cls, ...rest }) {
  const k = downloadKey(href)
  const click = (e) => {
    onClick?.(e)
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return
    e.preventDefault()
    downloadFile(href, name, size)
  }
  return (
    <a class={cx(!quiet && 'has-over', cls)} href={href} download={name} {...rest} onClick={click}>
      {children}
      {!quiet && <WaitOver k={k} />}
    </a>
  )
}

export function IconButton({ icon: Icon, label, active, size = 18, class: cls, ...rest }) {
  return (
    <button type="button" class={cx('icon-btn', active && 'on', cls)} title={label} aria-label={label} aria-pressed={active} {...rest}>
      <Icon size={size} />
    </button>
  )
}

// Menu: a button that opens a list of actions. Closes on outside click,
// Back or Escape, or after a choice. `fixed` is for a trigger inside a scrolling
// strip (the sheet tabs): a scrolling box clips everything absolutely
// positioned inside it, so the list is placed on the window instead.
export function Menu({ trigger, items, align = 'left', fixed, class: cls }) {
  const [open, setOpen] = useState(false)
  const ref = useRef()
  const list = useRef()
  useLayoutEffect(() => {
    if (!open || !fixed) return
    const at = ref.current.getBoundingClientRect()
    const el = list.current
    el.style.left = `${Math.max(8, Math.min(at.left, innerWidth - 8 - el.offsetWidth))}px`
    el.style.top = `${align === 'up' ? Math.max(8, at.top - 4 - el.offsetHeight) : at.bottom + 4}px`
  }, [open])
  useBack(open, () => setOpen(false))
  useEffect(() => {
    if (!open) return
    const off = (e) => !ref.current?.contains(e.target) && setOpen(false)
    addEventListener('pointerdown', off, true)
    return () => removeEventListener('pointerdown', off, true)
  }, [open])
  return (
    <span class={cx('menu-wrap', cls)} ref={ref}>
      <span onClick={() => setOpen(!open)}>{trigger}</span>
      {open && (
        <div ref={list} class={cx('menu', fixed ? 'menu-fixed' : 'menu-' + align)} role="menu">
          {items.filter(Boolean).map((it, i) =>
            it.divider ? (
              <div class="menu-sep" key={i} />
            ) : it.heading ? (
              <div class="menu-head" key={i}>{it.heading}</div>
            ) : (
              <button
                key={i}
                type="button"
                role="menuitem"
                class={cx('menu-item', it.danger && 'danger', it.active && 'on')}
                disabled={it.disabled}
                onClick={() => {
                  setOpen(false)
                  it.onSelect?.()
                }}
              >
                {it.icon && <it.icon size={16} />}
                <span>{it.label}</span>
                {it.hint && <kbd>{it.hint}</kbd>}
              </button>
            ),
          )}
        </div>
      )}
    </span>
  )
}

// keepFocus goes on a toolbar's mousedown: its buttons act on the text or
// grid without taking the caret away from it, so typing can carry straight
// on. Dropdowns and text fields still take focus as they must.
export const keepFocus = (e) => e.target.closest('select, input') || e.preventDefault()

// Popover: an icon button that opens a small panel (colour pickers).
export function Popover({ icon, label, children }) {
  const [open, setOpen] = useState(false)
  const ref = useRef()
  useBack(open, () => setOpen(false))
  useEffect(() => {
    if (!open) return
    const off = (e) => !ref.current?.contains(e.target) && setOpen(false)
    addEventListener('pointerdown', off, true)
    return () => removeEventListener('pointerdown', off, true)
  }, [open])
  return (
    <span class="menu-wrap" ref={ref}>
      <IconButton icon={icon} label={label} onClick={() => setOpen(!open)} />
      {open && <div class="menu menu-left" onClick={() => setOpen(false)}>{children}</div>}
    </span>
  )
}

export function Swatches({ colors, onPick, clear }) {
  return (
    <div>
      <div class="swatches">{colors.map((c) => <button key={c} class="swatch" style={{ background: c }} aria-label={c} onClick={() => onPick(c)} />)}</div>
      <button class="menu-item" onClick={() => onPick(null)}>{clear}</button>
    </div>
  )
}

export const inkColors = ['#102033', '#617385', '#c8321f', '#c2410c', '#a16207', '#15803d', '#0891b2', '#1269e8', '#4f46e5', '#7c3aed', '#be185d', '#ffffff']
export const markColors = ['#fff3a3', '#ffd6a5', '#ffc9c9', '#d3f9d8', '#c5f6fa', '#d0ebff', '#e5dbff', '#fcc2d7', '#e9ecef', '#b2f2bb', '#a5d8ff', '#ffec99']

export function Modal({ title, onClose, children, footer, width = 460 }) {
  // Back and Escape close it (lib/router.js), from its first paint.
  useBack(true, onClose)
  return (
    <div class="modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div class="modal" style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <IconButton icon={X} label="Close" onClick={onClose} />
        </header>
        <div class="modal-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  )
}

export function Field({ label, hint, error, children }) {
  return (
    <label class="field">
      {label && <span class="field-label">{label}</span>}
      {children}
      {error ? <span class="field-error">{error}</span> : hint ? <span class="field-hint">{hint}</span> : null}
    </label>
  )
}

export function Empty({ icon: Icon, title, text, children }) {
  return (
    <div class="empty">
      {Icon && <Icon size={28} />}
      <h3>{title}</h3>
      {text && <p>{text}</p>}
      {children}
    </div>
  )
}

// A newer build of the app is on the device (lib/update.js): offered until
// taken, never applied under the person.
function UpdateToast({ u }) {
  const text = u.stuck ? 'Some changes are not saved yet. Update once you are back online.'
    : u.required ? 'An important update is ready.' : 'A new version of Open Suite is ready.'
  return (
    <div class={cx('toast', 'toast-act', 'toast-update', u.required && 'toast-required')} role="status">
      {text}
      <button onClick={applyUpdate} disabled={u.saving}>{u.saving ? 'Saving…' : 'Update'}</button>
    </div>
  )
}

export function Toasts() {
  const u = update.value
  return (
    <div class="toasts">
      {/* Work with no component of its own (lib/progress.js). */}
      {Object.entries(waits.value).filter(([, w]) => w.place === 'toast').map(([k, w]) => (
        <div key={k} class={cx('toast toast-wait', w.late && 'toast-late')}><Wait k={k} names onClose={() => forgetWait(k)} /></div>
      ))}
      <div class="toasts-said" aria-live="polite">
        {u && <UpdateToast u={u} />}
        {toasts.value.map((t) => (
          <div key={t.id} class={cx('toast', 'toast-' + t.kind, t.action && 'toast-act')}>
            {t.text}
            {t.action && <button onClick={t.action.run}>{t.action.label}</button>}
          </div>
        ))}
      </div>
      <div class="sr" role="status">{spoken.value}</div>
    </div>
  )
}

export function Logo({ size = 28 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-label="Open Suite" role="img">
      <rect width="64" height="64" rx="14" fill="#ff5a1f" />
      <circle cx="32" cy="32" r="15" fill="none" stroke="#071c2f" stroke-width="8" />
    </svg>
  )
}
