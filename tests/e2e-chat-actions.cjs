// End-to-end check of what can be done with a chat message, against a live
// Open Suite: the administrator and the colleague react to, edit, reply in a
// thread to, and delete messages in their direct conversation, and each
// change reaches the other side live. Fails on any console error or failed
// request.
//
//   OS_BASE=https://office.example OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-chat-actions.cjs
//
// The colleague is the one tests/e2e.cjs added (tests/.state.json), with the
// password in OS_E2E_COLLEAGUE_PASS.
const { connect, login, collect, BASE } = require('./browser.cjs')

const { state } = require('./browser.cjs').remember()
const ADMIN = { user: process.env.OS_E2E_USER, pass: process.env.OS_E2E_PASS }
const COLLEAGUE_PASS = process.env.OS_E2E_COLLEAGUE_PASS || 'compilers-are-great-07'
if (!ADMIN.user || !ADMIN.pass) throw new Error('set OS_E2E_USER and OS_E2E_PASS to an administrator account')
if (!state.colleague?.changed) throw new Error('run tests/e2e.cjs first: it adds the colleague this check works with')

const row = (text) => `.chat-main .bubble-row:has(.text:has-text("${text}"))`
const threadRow = (text) => `.chat-thread .bubble-row:has(.text:has-text("${text}"))`

;(async () => {
  const b = await connect()
  const problems = []
  const ok = (msg) => console.log('  ok  ' + msg)
  const tag = Date.now().toString(36)
  try {
    const A = await b.open()
    const B = await b.open()
    collect(A, 'admin', problems)
    collect(B, 'colleague', problems)
    await login(A, ADMIN.user, ADMIN.pass)
    await login(B, state.colleague.user, COLLEAGUE_PASS)
    ok('both signed in')
    const graceName = (await A.evaluate((email) => fetch('/api/boot').then((r) => r.json()).then((b) => b.people.find((p) => p.email === email)?.name), state.colleague.user))

    // The administrator writes; the colleague has the conversation open.
    const first = `Release ${tag} is ready`
    await A.goto(BASE + '/chat')
    await A.click(`.conv >> text=${graceName}`)
    await A.waitForSelector('.composer textarea')
    await A.fill('.chat-main .composer textarea', first)
    await A.keyboard.press('Enter')
    await A.waitForSelector(`${row(first)}:not(.pending)`, { timeout: 10000 })
    await B.goto(BASE + '/chat')
    await B.click(`a.conv:has-text("${tag}")`, { timeout: 15000 })
    await B.waitForSelector(row(first), { timeout: 10000 })
    ok('message delivered')

    // Reactions: a quick one from the hover bar, one from the picker, and
    // one taken back; both sides see the same counts.
    await B.hover(row(first))
    await B.click(`${row(first)} .ch-actions [aria-label="React with 👍"]`)
    await B.waitForSelector(`${row(first)} .ch-react.mine:has-text("👍")`, { timeout: 3000 })
    await A.waitForSelector(`${row(first)} .ch-react:not(.mine):has-text("👍")`, { timeout: 10000 })
    ok('a quick reaction shows at once and reaches the other side')
    await A.hover(row(first))
    await A.click(`${row(first)} .ch-actions [aria-label="Add reaction"]`)
    await A.fill('.ch-emoji input', 'party')
    await A.keyboard.press('Enter')
    await A.waitForSelector(`${row(first)} .ch-react.mine:has-text("🎉")`, { timeout: 3000 })
    await A.click(`${row(first)} .ch-react:has-text("👍")`)
    const both = `${row(first)} .ch-react:has-text("👍"):has(.n:text-is("2"))`
    await A.waitForSelector(both, { timeout: 3000 })
    await B.waitForSelector(both, { timeout: 10000 })
    await B.waitForSelector(`${row(first)} .ch-react:has-text("🎉")`, { timeout: 10000 })
    await A.click(`${row(first)} .ch-react.mine:has-text("🎉")`)
    await B.waitForSelector(`${row(first)} .ch-react:has-text("🎉")`, { state: 'detached', timeout: 10000 })
    ok('reactions from the picker add up per emoji and can be taken back, live on both sides')

    // Editing: in place from the hover bar, and with Up in an empty box.
    const edited = `Release ${tag} is ready for review`
    await A.hover(row(first))
    await A.click(`${row(first)} .ch-actions [aria-label="Edit message"]`)
    await A.fill('.ch-edit textarea', edited)
    await A.keyboard.press('Enter')
    await A.waitForSelector(`${row(edited)} .ch-edited`, { timeout: 3000 })
    await B.waitForSelector(`${row(edited)} .ch-edited`, { timeout: 10000 })
    if (await B.$(`.chat-main .text:text-is("${first}")`)) throw new Error('the colleague still sees the old text')
    ok('an edit shows at once, marked edited, and replaces the text for the other side')
    const second = `Second ${tag}`
    await A.fill('.chat-main .composer textarea', second)
    await A.keyboard.press('Enter')
    await A.waitForSelector(`${row(second)}:not(.pending)`, { timeout: 10000 })
    await A.click('.chat-main .composer textarea')
    await A.keyboard.press('ArrowUp')
    await A.waitForSelector('.chat-main .bubble-row.ch-editing .ch-edit textarea', { timeout: 3000 })
    if ((await A.inputValue('.ch-edit textarea')) !== second) throw new Error('Up opened the wrong message: ' + (await A.inputValue('.ch-edit textarea')))
    await A.keyboard.press('Escape')
    await A.waitForSelector('.ch-edit', { state: 'detached', timeout: 3000 })
    if (await A.$(`${row(second)} .ch-edited`)) throw new Error('a cancelled edit changed the message')
    ok('Up in an empty box edits the last message; Escape cancels')

    // Threads: the colleague replies in a thread; the reply stays out of the
    // conversation and the administrator sees it summed up under the message.
    const reply = `Looks good ${tag}`
    await B.hover(row(edited))
    await B.click(`${row(edited)} .ch-actions [aria-label="Reply in thread"]`)
    await B.waitForSelector('.chat-thread .composer textarea')
    await B.waitForSelector(`.chat-thread .text:has-text("${edited}")`)
    await B.fill('.chat-thread .composer textarea', reply)
    await B.keyboard.press('Enter')
    await B.waitForSelector(`${threadRow(reply)}:not(.pending)`, { timeout: 15000 })
    if (await B.$(row(reply))) throw new Error('a thread reply showed in the conversation')
    await B.waitForSelector(`${row(edited)} .ch-thread-link:has-text("1 reply")`, { timeout: 3000 })
    await A.waitForSelector(`${row(edited)} .ch-thread-link:has-text("1 reply")`, { timeout: 10000 })
    if (await A.$(row(reply))) throw new Error('a thread reply showed in the conversation on the other side')
    await A.click(`${row(edited)} .ch-thread-link`)
    await A.waitForSelector(threadRow(reply), { timeout: 10000 })
    if (!A.url().includes('?thread=')) throw new Error('the thread has no address of its own: ' + A.url())
    ok('a thread reply stays out of the conversation and is counted under its message on both sides')
    const answer = `Thanks ${tag}`
    await A.fill('.chat-thread .composer textarea', answer)
    await A.keyboard.press('Enter')
    await B.waitForSelector(threadRow(answer), { timeout: 10000 })
    await A.waitForSelector(`${row(edited)} .ch-thread-link:has-text("2 replies")`, { timeout: 10000 })
    await A.click('.chat-thread [aria-label="Close thread"]')
    await A.waitForSelector('.chat-thread', { state: 'detached', timeout: 3000 })
    ok('answers in the thread arrive live; the thread closes')

    // Deleting: after confirmation, gone for both. A message that started a
    // thread leaves a marker so its replies keep their place.
    await A.hover(row(second))
    await A.click(`${row(second)} .ch-actions [aria-label="Delete message"]`)
    await A.click('.modal button:text-is("Delete")')
    await A.waitForSelector(row(second), { state: 'detached', timeout: 3000 })
    await B.waitForSelector(row(second), { state: 'detached', timeout: 10000 })
    ok('a deleted message goes at once, and for the other side')
    await A.hover(row(edited))
    await A.click(`${row(edited)} .ch-actions [aria-label="Delete message"]`)
    await A.click('.modal button:text-is("Delete")')
    await B.waitForSelector('.chat-main .bubble-row.ch-gone:has(.ch-thread-link:has-text("2 replies"))', { timeout: 10000 })
    await A.waitForSelector('.chat-main .bubble-row.ch-gone:has(.ch-thread-link:has-text("2 replies"))', { timeout: 3000 })
    ok('a deleted message with replies leaves a marker that still opens its thread')

    // Only one's own messages can be edited or deleted.
    await B.fill('.chat-main .composer textarea', `Mine ${tag}`)
    await B.keyboard.press('Enter')
    await A.waitForSelector(row(`Mine ${tag}`), { timeout: 10000 })
    await A.hover(row(`Mine ${tag}`))
    if (await A.$(`${row(`Mine ${tag}`)} .ch-actions [aria-label="Edit message"]`)) throw new Error("someone else's message offers Edit")
    if (await A.$(`${row(`Mine ${tag}`)} .ch-actions [aria-label="Delete message"]`)) throw new Error("someone else's message offers Delete")
    ok("someone else's message cannot be edited or deleted")

    // After a reload, everything is as it was.
    await A.reload()
    await A.waitForSelector(row(`Mine ${tag}`), { timeout: 10000 })
    if (!(await A.$('.chat-main .bubble-row.ch-gone .ch-thread-link'))) throw new Error('the thread marker is gone after a reload')
    if (await A.$(row(second))) throw new Error('a deleted message came back after a reload')
    ok('all of it survives a reload')

    if (problems.length) throw new Error('problems:\n' + problems.join('\n'))
    console.log('chat actions: all checks passed')
  } finally {
    await b.close()
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
