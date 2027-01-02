// Pure helpers for the chat screen, kept free of imports so they can be
// checked without a browser (tests/chat-unit.mjs).

// layout says, for each timeline event, whether a day divider goes before it
// and whether a message starts a run from one sender. Notes (joined, left,
// added) end a run but never the day.
export function layout(timeline) {
  let day = ''
  let prev = null
  return timeline.map((e) => {
    const d = new Date(e.ts).toDateString()
    const newDay = d !== day
    day = d
    if (e.kind === 'note') {
      prev = null
      return { e, newDay, first: false }
    }
    const first = newDay || !prev || prev.sender !== e.sender || e.ts - prev.ts > 300000
    prev = e
    return { e, newDay, first }
  })
}

// listNames: "Ben", "Ben and Hana", "Ben, Hana and Jo".
export const listNames = (names) => (names.length <= 2 ? names.join(' and ') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1])

export const MEET_NOTE = 'Join the meeting: '

// meetCodeIn finds the newest meeting posted by the Meet button in a
// timeline, so a conversation keeps one room instead of a new one per call.
// Returns { code, sender } or null.
export function meetCodeIn(timeline, origin) {
  const at = MEET_NOTE + origin + '/meet/'
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i]
    if (e.kind !== 'text' || e.failed || !e.body.startsWith(at)) continue
    const code = e.body.slice(at.length)
    if (/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(code)) return { code, sender: e.sender }
  }
  return null
}

// shotBox is the size a picture is drawn at (at most 420 wide, 320 high),
// known before it loads when the sender sent its dimensions.
export function shotBox(w, h) {
  if (!(w > 0 && h > 0)) return null
  return { width: Math.round(Math.min(420, w, (320 * w) / h)), aspectRatio: `${w} / ${h}` }
}

// tileBox is a picture's size among others in one message: all of a height,
// so they line up, and never so narrow or wide that they cannot be made out.
export function tileBox(w, h) {
  return { width: w > 0 && h > 0 ? Math.round(Math.max(90, Math.min(260, (150 * w) / h))) : 150, height: 150 }
}

// lineOf is a message in one line (the conversation list, Home): its text,
// or what its files are.
export function lineOf(e) {
  if (e.body || !e.files?.length) return e.body || ''
  const n = e.files.length
  if (e.files.every((f) => f.kind === 'image')) return n === 1 ? 'Photo' : n + ' photos'
  return n === 1 ? e.files[0].name : n + ' files'
}

// pastedFiles is the files a paste brings, or none when it is a paste of
// text: cells and formatted text come with a picture of themselves.
export function pastedFiles(data) {
  const files = [...(data?.files || [])]
  return files.length && data.types.includes('text/html') && data.getData('text/plain').trim() ? [] : files
}

// keepsEnd says whether the timeline shows its end after a message is added:
// when the reader was already there, and always when they sent it.
export const keepsEnd = (atEnd, last, me) => atEnd || (!!last?.pending && last.sender === me)

// picturesIn lists the addresses of the pictures in a timeline. One that has
// not been sent yet has none.
export const picturesIn = (timeline) => timeline.flatMap((e) => e.files || []).filter((f) => f.kind === 'image' && f.url).map((f) => f.url)
