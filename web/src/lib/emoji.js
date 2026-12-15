// The emoji offered for reactions: a short, common set with the words people
// search them by, so the picker needs no download. Anyone may still react
// with any emoji another app sent; this is only what is offered.
const LIST = `
👍 thumbs up yes like agree +1|👎 thumbs down no dislike -1|❤️ heart love red|😂 joy laugh tears lol|🎉 tada party celebrate hooray|🙏 pray thanks please hands
✅ check done yes tick|👀 eyes looking see watching|🙌 raised hands hooray praise|🔥 fire hot lit|💯 hundred perfect|👏 clap applause bravo
😀 grin smile happy|😃 smiley happy|😄 smile happy laugh|😁 beam grin|😆 laughing|😅 sweat smile phew|🤣 rofl rolling laugh|🙂 slight smile
😉 wink|😊 blush smile|😇 innocent halo|🥰 smiling hearts love|😍 heart eyes love|🤩 star struck wow|😘 kiss|😋 yum tasty
😛 tongue|😜 wink tongue joke|🤪 zany crazy|🤔 thinking hmm|🤨 raised eyebrow sceptical|😐 neutral meh|😑 expressionless|😶 no mouth speechless
🙄 eye roll|😏 smirk|😬 grimace awkward|😌 relieved|😔 pensive sad|😴 sleeping tired zzz|😷 mask sick|🤒 thermometer ill
🤯 mind blown exploding|🥳 partying party birthday|😎 cool sunglasses|🤓 nerd geek|🧐 monocle curious|😕 confused|😟 worried|😮 open mouth wow surprised
😲 astonished shocked|😳 flushed embarrassed|🥺 pleading puppy eyes|😢 cry sad tear|😭 sob crying|😱 scream fear|😤 triumph huff|😡 angry rage mad
🤗 hug hugging|🤭 hand over mouth oops|🤫 shush quiet secret|🤐 zipper mouth|🫡 salute|🫠 melting|🥲 smiling tear|🙃 upside down
👌 ok perfect|✌️ victory peace|🤞 fingers crossed luck|🤝 handshake deal|💪 muscle strong flex|👋 wave hello bye|🫶 heart hands|✋ raised hand stop high five
👉 point right|👆 point up|☝️ index up|👇 point down|🤙 call me shaka|🖖 vulcan|✍️ writing|🙋 raising hand question
💙 blue heart|💚 green heart|💛 yellow heart|🧡 orange heart|💜 purple heart|🖤 black heart|🤍 white heart|💔 broken heart
⭐ star|🌟 glowing star|✨ sparkles|⚡ zap lightning|💡 bulb idea|🚀 rocket launch ship|🎯 target bullseye goal|🏆 trophy win
❌ cross no wrong|⚠️ warning caution|❓ question|❗ exclamation important|➕ plus add|🆗 ok button|🔴 red circle|🟢 green circle
☕ coffee|🍕 pizza|🍰 cake|🍻 beers cheers|🎂 birthday cake|🎁 gift present|🎈 balloon|📌 pin
📅 calendar date|📎 paperclip attachment|📝 memo note|📣 megaphone announce|🔒 lock secure|🔑 key|🐛 bug|🛠️ tools fix
🌍 earth world europe|☀️ sun sunny|🌧️ rain|❄️ snow cold|🌈 rainbow|🐶 dog|🐱 cat|🦄 unicorn
`
  .trim()
  .split(/\||\n/)
  .map((s) => {
    const [char, ...words] = s.trim().split(' ')
    return { char, words: words.join(' ') }
  })

// The three quick reactions on every message.
export const QUICK = ['👍', '✅', '👀']

// findEmoji: the set filtered by a search, best match first (a word that
// starts with the search beats one that only contains it).
export function findEmoji(q) {
  q = q.trim().toLowerCase()
  if (!q) return LIST
  const starts = []
  const has = []
  for (const e of LIST) {
    if (e.words.split(' ').some((w) => w.startsWith(q))) starts.push(e)
    else if (e.words.includes(q)) has.push(e)
  }
  return [...starts, ...has]
}

// Recently used reactions on this device come first in the picker.
const KEY = 'os-emoji-recent'
export function recentEmoji() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || []
  } catch {
    return []
  }
}
export function noteEmoji(char) {
  try {
    localStorage.setItem(KEY, JSON.stringify([char, ...recentEmoji().filter((c) => c !== char)].slice(0, 16)))
  } catch {}
}
