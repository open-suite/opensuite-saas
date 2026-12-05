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

// fileMessage is what a picked file becomes: the echo shown at once (drawn
// from the device, at its final size when it is a picture) and the content
// sent once it is uploaded. dims is the picture's { w, h } as read from the
// file, or null when the browser cannot show it, which makes it a file.
export function fileMessage(file, local, dims) {
  const info = { mimetype: file.type, size: file.size, ...dims }
  return {
    echo: { kind: dims ? 'image' : 'file', body: file.name, size: file.size, local, ...dims },
    content: (url) => ({ msgtype: dims ? 'm.image' : 'm.file', body: file.name, url, info }),
  }
}

// keepsEnd says whether the timeline shows its end after a message is added:
// when the reader was already there, and always when they sent it.
export const keepsEnd = (atEnd, last, me) => atEnd || (!!last?.pending && last.sender === me)
