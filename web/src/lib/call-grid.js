// How the call screen lays out its people (apps/room.jsx). Pure, for
// tests/meet-unit.mjs.

export const GAP = 10 // between tiles, as in meet.css

// columns picks how many columns n people get on a stage of w x h: the one
// that shows each of them biggest. A tile is judged by the largest picture
// of shape `shape` it holds, 4:3 on a wide stage and square on a tall one
// (phone cameras send upright video), so two people stand side by side on a
// computer and one above the other on a phone held upright.
export function columns(n, w, h) {
  if (n <= 1) return 1
  if (!w || !h) return n <= 4 ? 2 : n <= 9 ? 3 : 4 // not measured yet
  const shape = h > w ? 1 : 4 / 3
  let best = 1
  let most = 0
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    const cw = (w - GAP * (cols - 1)) / cols
    const ch = (h - GAP * (rows - 1)) / rows
    const pw = Math.min(cw, ch * shape)
    const area = pw * (pw / shape)
    if (area > most * 1.001) {
      most = area
      best = cols
    }
  }
  return best
}
