// Charts and pictures on a spreadsheet: the layer that floats them over the
// grid, and the panel that edits a chart. Charts' definitions and data come
// from sheet-charts.js; pictures are items in sheet-meta.js.
import { Component } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { X, Trash2, Crosshair, ChartColumn, ChartBar, ChartLine, ChartArea, ChartPie, ChartScatter } from 'lucide-preact'
import './side-panel.css'
import './charts.css'
import { cx } from '../lib/util.js'
import { Button, IconButton, Field } from '../ui.jsx'
import { useBack } from '../lib/router.js'
import { HW, HH } from './sheet-core.js'
import { Chart, chartTypes } from './chart-draw.jsx'
import { addMeta, updateMeta, removeMeta, MIN_PICTURE } from './sheet-meta.js'
import { pictureSrc, pictureTray, imageSize, asPlain } from '../lib/pictures.js'
import { readCharts, addChart, updateChart, removeChart, chartData, guessChart, parseRange, rangeText } from './sheet-charts.js'

const MIN_W = 220
const MIN_H = 150
const icons = { column: ChartColumn, bar: ChartBar, line: ChartLine, area: ChartArea, pie: ChartPie, scatter: ChartScatter }

// insertChart draws the selection (or the block of data around the selected
// cell) as a column chart placed beside it, and returns the new chart's id.
// Beside means past the table the data is part of, not just past the
// selection: charting the first columns must not cover the rest.
export function insertChart(s) {
  const { ref, headers, labels } = guessChart(s)
  const m = s.model
  let c2 = Math.min(ref.c2, s.C)
  const last = Math.min(ref.r2, ref.r1 + 2000)
  const filled = (c) => { for (let r = ref.r1; r <= last; r++) if (m.getFormattedCellValue(s.sheet, r, c) !== '') return true; return false }
  while (c2 < s.C && filled(c2 + 1)) c2++
  let x = Math.round(s.colX[c2] + 24)
  let y = Math.round(s.rowY[Math.min(ref.r1, s.R) - 1] + 8)
  // Never exactly on top of a chart that is already there.
  const here = readCharts(s).filter((c) => c.sheet === s.sheetId)
  while (here.some((c) => Math.abs(c.x - x) < 16 && Math.abs(c.y - y) < 16)) {
    x += 28
    y += 28
  }
  return addChart(s, { type: 'column', sheet: s.sheetId, x, y, w: 480, h: 300, headers, labels, legend: 'bottom', title: '' }, ref)
}

// insertPicture puts a picture at the selected cell and returns its id. It is
// on screen at once; its upload follows.
export async function insertPicture(s, file) {
  const tray = pictureTray()
  const src = await tray.put(await asPlain(file))
  tray.send()
  const size = await imageSize(pictureSrc(src))
  const k = Math.min(1, 640 / size.w, 480 / size.h)
  const x = Math.round(s.colX[Math.min(s.sel.col, s.C) - 1])
  const y = Math.round(s.rowY[Math.min(s.sel.row, s.R) - 1])
  return s.act((m) => addMeta(m, { kind: 'picture', sheet: s.sheetId, x, y, w: Math.max(MIN_PICTURE, Math.round(size.w * k)), h: Math.max(MIN_PICTURE, Math.round(size.h * k)), src, alt: file.name.replace(/\.[^.]+$/, '') }))
}

export const readPictures = (s) => s.meta('picture').filter((p) => p.sheet === s.sheetId)

export function removePicture(s, id) {
  const p = s.meta('picture').find((x) => x.id === id)
  if (p) s.act((m) => removeMeta(m, p))
}

// place moves or resizes a chart or picture.
function place(s, id, box) {
  const p = s.meta('picture').find((x) => x.id === id)
  if (p) s.act((m) => updateMeta(m, p, box))
  else updateChart(s, id, box)
}

// Redrawn only when the workbook or the chart's size changes, not on every
// movement of the selection.
class Drawn extends Component {
  shouldComponentUpdate(next) {
    const p = this.props
    return next.rev !== p.rev || next.w !== p.w || next.h !== p.h || next.s !== p.s
  }

  render({ s, chart, w, h }) {
    return <Chart chart={chart} data={chartData(s, chart)} w={w} h={h} />
  }
}

export function ChartLayer({ s, selected, onSelect, onEdit }) {
  const layer = useRef()
  const pan = useRef()
  const [drag, setDrag] = useState(null) // { id, x, y, w, h } while moving or resizing
  // The layer follows the grid's scrolling directly, without a re-render.
  useLayoutEffect(() => {
    const follow = () => {
      if (!layer.current) return
      layer.current.style.width = Math.max(0, s.scroll.clientWidth - HW) + 'px'
      layer.current.style.height = Math.max(0, s.scroll.clientHeight - HH) + 'px'
      pan.current.style.transform = `translate(${-s.scroll.scrollLeft}px, ${-s.scroll.scrollTop}px)`
    }
    s.onView = follow
    follow()
    return () => {
      if (s.onView === follow) s.onView = null
    }
  })

  const items = [...readPictures(s), ...readCharts(s).filter((c) => c.sheet === s.sheetId)]
  const grab = (e, c, mode) => {
    const minW = c.src ? MIN_PICTURE : MIN_W
    const minH = c.src ? MIN_PICTURE : MIN_H
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    onSelect(c.id)
    s.wrap.focus()
    if (!s.canEdit) return
    const from = { x: c.x, y: c.y, w: c.w, h: c.h }
    let to = null
    const move = (ev) => {
      const dx = ev.clientX - e.clientX
      const dy = ev.clientY - e.clientY
      if (!to && Math.abs(dx) + Math.abs(dy) < 3) return
      to = { ...from }
      if (mode === 'move') {
        to.x = Math.max(0, from.x + dx)
        to.y = Math.max(0, from.y + dy)
      } else {
        if (mode.includes('e')) to.w = Math.max(minW, from.w + dx)
        if (mode.includes('s')) to.h = Math.max(minH, from.h + dy)
        if (mode.includes('w')) to.w = Math.max(minW, from.w - dx)
        if (mode.includes('n')) to.h = Math.max(minH, from.h - dy)
        // A picture keeps its shape when a corner is dragged.
        if (c.src && mode.length === 2) {
          const k = Math.max(to.w / from.w, to.h / from.h)
          to.w = from.w * k
          to.h = from.h * k
        }
        if (mode.includes('w')) to.x = Math.max(0, from.x + from.w - to.w)
        if (mode.includes('n')) to.y = Math.max(0, from.y + from.h - to.h)
      }
      for (const k in to) to[k] = Math.round(to[k])
      setDrag({ id: c.id, ...to })
    }
    const up = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      if (to) place(s, c.id, to)
      setDrag(null)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  }

  return (
    <div class="chart-layer" ref={layer} style={{ left: HW, top: HH }} onWheel={(e) => { s.scroll.scrollLeft += e.deltaX; s.scroll.scrollTop += e.deltaY }}>
      <div class="chart-pan" ref={pan}>
        {items.map((c) => {
          const box = drag?.id === c.id ? drag : c
          const on = selected === c.id
          return (
            <div key={c.id} class={cx('chart', c.src && 'picture', on && 'on', drag?.id === c.id && 'moving')} data-chart={c.id} style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
              onPointerDown={(e) => grab(e, c, 'move')} onDblClick={() => s.canEdit && !c.src && onEdit(c.id)}>
              {c.src ? <img src={pictureSrc(c.src)} alt={c.alt || ''} draggable={false} /> : <Drawn s={s} chart={c} rev={s.rev} w={box.w - 2} h={box.h - 2} />}
              {on && s.canEdit && ['nw', 'ne', 'sw', 'se', 'e', 's'].map((m) => <span key={m} class={'chart-grip grip-' + m} onPointerDown={(e) => grab(e, c, m)} />)}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// A text box that commits on Enter or when left, and is never overwritten
// while someone is typing in it. Given the sheet `s`, what is typed is also
// committed when the box goes away or the sheet closes, so leaving without
// pressing Enter loses nothing. `live` (ms) commits while typing, after that
// pause; for text whose half-typed form is still valid, like a title.
export function TextField({ value, onCommit, error, s, live, ...rest }) {
  const [v, setV] = useState(value)
  const focused = useRef(false)
  const at = useRef({}) // { commit, sent, timer }: the latest commit, and what it last sent
  const box = useRef()
  useEffect(() => {
    if (!focused.current) setV(value)
    at.current.sent = undefined
  }, [value])
  const commit = (text = v) => {
    clearTimeout(at.current.timer)
    if (text === value || text === at.current.sent || (s && !s.model)) return
    at.current.sent = text
    onCommit(text)
  }
  at.current.commit = commit
  useEffect(() => {
    if (!s) return
    // The box itself, not the last render: a key pressed just before the
    // tab closes may not have been rendered yet.
    const flush = () => at.current.commit(box.current?.value)
    s.beforeClose.add(flush)
    return () => {
      s.beforeClose.delete(flush)
      flush()
    }
  }, [s])
  return (
    <input class="input" {...rest} ref={box} value={v} aria-invalid={error || undefined}
      onInput={(e) => {
        const text = e.target.value
        setV(text)
        if (live) {
          clearTimeout(at.current.timer)
          at.current.timer = setTimeout(() => at.current.commit(text), live)
        }
      }}
      onFocus={() => (focused.current = true)}
      onBlur={() => { focused.current = false; commit() }}
      onKeyDown={(e) => e.key === 'Enter' && e.target.blur()} />
  )
}

const Check = ({ label, checked, onChange }) => (
  <label class="chart-check"><input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} />{label}</label>
)

export function ChartPanel({ s, chart, onClose, onDelete }) {
  useBack(true, onClose)
  const [bad, setBad] = useState(false)
  const set = (patch) => updateChart(s, chart.id, patch)
  const setRange = (text) => {
    const ref = parseRange(s.model, text, s.sheet)
    setBad(!ref)
    if (ref) updateChart(s, chart.id, {}, ref)
  }
  const useSelection = () => {
    setBad(false)
    updateChart(s, chart.id, {}, { sheet: s.sheet, r1: s.sel.r1, c1: s.sel.c1, r2: Math.min(s.sel.r2, s.R), c2: Math.min(s.sel.c2, s.C) })
  }
  const stackable = ['column', 'bar', 'area'].includes(chart.type)
  return (
    <aside class="chart-panel" aria-label="Chart options">
      <header class="side-top">
        <h2>Chart</h2>
        <span class="grow" />
        <IconButton icon={X} label="Close chart options" onClick={onClose} />
      </header>
      <div class="chart-form">
        <div class="chart-types" role="radiogroup" aria-label="Chart type">
          {chartTypes.map(([t, label]) => {
            const Icon = icons[t]
            return <button type="button" key={t} role="radio" aria-checked={chart.type === t} title={label} class={cx('chart-type', chart.type === t && 'on')} onClick={() => set({ type: t })}><Icon size={18} />{label}</button>
          })}
        </div>
        <Field label="Data range" error={bad ? 'Enter a range such as A1:C8' : ''}>
          <div class="row">
            <TextField aria-label="Data range" key={chart.id} s={s} spellcheck={false} value={chart.ref ? rangeText(s.model, chart.ref, s.sheet) : ''} error={bad} onCommit={setRange} />
            <IconButton icon={Crosshair} label="Use the selected cells" onClick={useSelection} />
          </div>
        </Field>
        <div class="chart-checks">
          <Check label="First row is headers" checked={chart.headers} onChange={(v) => set({ headers: v })} />
          <Check label="First column is labels" checked={chart.labels} onChange={(v) => set({ labels: v })} />
          <Check label="Switch rows and columns" checked={chart.byRows} onChange={(v) => set({ byRows: v })} />
        </div>
        <Field label="Title"><TextField aria-label="Chart title" key={chart.id} s={s} live={500} value={chart.title || ''} placeholder="Add a title" onCommit={(v) => set({ title: v.trim() })} /></Field>
        {chart.type !== 'pie' && <>
          <Field label="Horizontal axis"><TextField aria-label="Horizontal axis title" key={chart.id} s={s} live={500} value={chart.xTitle || ''} placeholder="Add an axis title" onCommit={(v) => set({ xTitle: v.trim() })} /></Field>
          <Field label="Vertical axis"><TextField aria-label="Vertical axis title" key={chart.id} s={s} live={500} value={chart.yTitle || ''} placeholder="Add an axis title" onCommit={(v) => set({ yTitle: v.trim() })} /></Field>
        </>}
        <Field label="Legend">
          <select class="select" aria-label="Legend" value={chart.legend || 'bottom'} onChange={(e) => set({ legend: e.target.value })}>
            <option value="bottom">Below the chart</option>
            <option value="right">To the right</option>
            <option value="none">Hidden</option>
          </select>
        </Field>
        <div class="chart-checks">
          {stackable && <Check label="Stack the series" checked={chart.stacked} onChange={(v) => set({ stacked: v })} />}
          <Check label="Show values" checked={chart.values} onChange={(v) => set({ values: v })} />
        </div>
        <Button kind="danger" icon={Trash2} onClick={onDelete}>Delete chart</Button>
      </div>
    </aside>
  )
}

export { readCharts, removeChart }
