// End-to-end check of files in chat messages, against a live Open Suite:
// pasted, dropped and picked files wait in the box, go with the text as one
// message in a conversation and in a thread, and survive a change of
// conversation, a reload and a failed upload. Also times the two
// interactions (a paste until its preview, Enter until the message shows).
//
//   OS_BASE=https://office.example OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-chat-files.cjs
//
// The colleague is the one tests/e2e.cjs added (tests/.state.json), with the
// password in OS_E2E_COLLEAGUE_PASS. OS_SHOTS=<folder> keeps screenshots.
const { connect, login, collect, remember, BASE } = require('./browser.cjs')

const { state } = remember()
const ADMIN = { user: process.env.OS_E2E_USER, pass: process.env.OS_E2E_PASS }
const COLLEAGUE_PASS = process.env.OS_E2E_COLLEAGUE_PASS || 'compilers-are-great-07'
if (!ADMIN.user || !ADMIN.pass) throw new Error('set OS_E2E_USER and OS_E2E_PASS to an administrator account')
if (!state.colleague?.changed) throw new Error('run tests/e2e.cjs first: it adds the colleague this check works with')

// give hands files to the page as a paste or a drop would, and resolves to
// the milliseconds until `shows` is drawn.
const give = (page, how, selector, files, shows) => page.evaluate(async ({ how, selector, files, shows }) => {
  const dt = new DataTransfer()
  for (const f of files) {
    if (f.pdf) {
      dt.items.add(new File(['%PDF-1.4'], f.name, { type: 'application/pdf' }))
      continue
    }
    const cv = document.createElement('canvas')
    cv.width = f.w || 800
    cv.height = f.h || 600
    const g = cv.getContext('2d')
    const fill = g.createLinearGradient(0, 0, cv.width, cv.height)
    fill.addColorStop(0, f.color)
    fill.addColorStop(1, '#223')
    g.fillStyle = fill
    g.fillRect(0, 0, cv.width, cv.height)
    g.fillStyle = '#fff'
    g.font = 'bold 90px sans-serif'
    g.fillText(f.name.split('.')[0], 50, cv.height / 2)
    dt.items.add(new File([await new Promise((r) => cv.toBlob(r, 'image/png'))], f.name, { type: 'image/png' }))
  }
  const el = document.querySelector(selector)
  const had = shows ? document.querySelectorAll(shows).length : 0
  const t0 = performance.now()
  el.dispatchEvent(how === 'paste'
    ? new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    : new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  while (shows && document.querySelectorAll(shows).length <= had && performance.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 1))
  return performance.now() - t0
}, { how, selector, files, shows })

;(async () => {
  const b = await connect()
  const problems = []
  const ok = (msg) => console.log('  ok  ' + msg)
  const tag = Date.now().toString(36)
  const box = '.chat-main .composer textarea'
  const waiting = '.chat-main .ch-wait-item'
  const row = (text, pane = '.chat-main') => `${pane} .bubble-row:has(.text:has-text("${text}"))`
  const shot = (page, name) => process.env.OS_SHOTS && page.screenshot({ path: `${process.env.OS_SHOTS}/${name}.png` })
  const count = (page, sel) => page.locator(sel).count()
  try {
    const [A, B] = [await b.open(), await b.open()]
    collect(A, 'admin', problems)
    collect(B, 'colleague', problems)
    await Promise.all([login(A, ADMIN.user, ADMIN.pass), login(B, state.colleague.user, COLLEAGUE_PASS)])
    const name = await A.evaluate((email) => fetch('/api/boot').then((r) => r.json()).then((x) => x.people.find((p) => p.email === email)?.name), state.colleague.user)
    await A.goto(BASE + '/chat')
    await A.click(`.conv >> text=${name}`)
    await A.waitForSelector(box)
    await A.fill(box, `Start ${tag}`)
    await A.keyboard.press('Enter')
    await A.waitForSelector(`${row(`Start ${tag}`)}:not(.pending)`, { timeout: 15000 })
    await B.goto(BASE + '/chat')
    await B.click(`a.conv:has-text("${tag}")`, { timeout: 15000 })
    await B.waitForSelector(row(`Start ${tag}`), { timeout: 10000 })
    ok('both in the conversation')

    // Nothing goes by itself, however a file comes.
    const rows = await count(A, '.chat-main .bubble-row')
    const pasted = await give(A, 'paste', box, [{ name: 'Before.png', color: '#c60' }], waiting)
    await A.waitForTimeout(1200)
    if ((await count(A, '.chat-main .bubble-row')) !== rows) throw new Error('a pasted picture was sent at once')
    if ((await count(A, waiting)) !== 1) throw new Error('a pasted picture is not waiting in the box')
    await give(A, 'paste', box, [{ name: 'After.png', color: '#06c', w: 500, h: 700 }, { name: 'Oops.png', color: '#c06' }])
    await give(A, 'drop', '.chat-main .timeline', [{ name: 'Plan.pdf', pdf: true }])
    await A.setInputFiles('.chat-main .composer input[type=file]', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
    await A.waitForFunction((s) => document.querySelectorAll(s).length === 5, waiting)
    await A.click('.chat-main [aria-label="Remove Oops.png"]')
    await A.click('.chat-main [aria-label="Remove notes.txt"]')
    await A.fill(box, `Both sides ${tag}`)
    if ((await count(A, '.chat-main .bubble-row')) !== rows) throw new Error('a file was sent before Send')
    await shot(A, 'composer')
    ok(`pasted, dropped and picked files wait in the box and can be taken out (preview ${pasted.toFixed(0)} ms)`)

    // Sent, it is one message for both.
    const sentIn = await A.evaluate(async ({ box, rows }) => {
      const t0 = performance.now()
      document.querySelector(box).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      while (document.querySelectorAll('.chat-main .bubble-row').length <= rows && performance.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 1))
      return performance.now() - t0
    }, { box, rows })
    const both = row(`Both sides ${tag}`)
    await A.waitForSelector(`${both}:not(.pending)`, { timeout: 20000 })
    await B.waitForSelector(both, { timeout: 15000 })
    for (const [page, who] of [[A, 'sender'], [B, 'colleague']]) {
      await page.waitForFunction((s) => document.querySelectorAll(s + ' img.shot').length === 2, both.replace(/:has\(.*/, ':last-child'), { timeout: 10000 })
      if ((await count(page, '.chat-main .bubble-row')) !== rows + 1) throw new Error(`the ${who} sees more than one message`)
      if ((await count(page, `${both} .att:has-text("Plan.pdf")`)) !== 1) throw new Error(`the ${who} does not see the PDF`)
    }
    if (await count(A, waiting) || (await A.inputValue(box))) throw new Error('the box was not emptied')
    await shot(B, 'received')
    ok(`two pictures, a PDF and a text are one message on both sides (shown ${sentIn.toFixed(0)} ms after Enter)`)
    if (pasted > 100 || sentIn > 100) throw new Error('over 100 ms')

    // Edited and deleted as one.
    await A.hover(both)
    await A.click(`${both} .ch-actions [aria-label="Edit message"]`)
    await A.fill('.ch-edit textarea', `All three ${tag}`)
    await A.keyboard.press('Enter')
    const edited = row(`All three ${tag}`)
    await B.waitForSelector(`${edited} .ch-edited`, { timeout: 10000 })
    if ((await count(B, `${edited} img.shot`)) !== 2) throw new Error('an edit lost the pictures')
    await A.hover(edited)
    await A.click(`${edited} .ch-actions [aria-label="Delete message"]`)
    await A.click('.modal button:text-is("Delete")')
    await B.waitForSelector(edited, { state: 'detached', timeout: 10000 })
    if ((await count(B, '.chat-main .bubble-row')) !== rows) throw new Error('something of the deleted message is left')
    ok('editing keeps the files; deleting removes the whole message')

    // A thread has a box of its own.
    await A.hover(row(`Start ${tag}`))
    await A.click(`${row(`Start ${tag}`)} .ch-actions [aria-label="Reply in thread"]`)
    await A.waitForSelector('.chat-thread .composer textarea')
    await give(A, 'paste', '.chat-thread .composer textarea', [{ name: 'Reply.png', color: '#283' }], '.chat-thread .ch-wait-item')
    if (await count(A, waiting)) throw new Error("a thread's picture showed in the conversation's box")
    await A.fill('.chat-thread .composer textarea', `In thread ${tag}`)
    await A.press('.chat-thread .composer textarea', 'Enter')
    await A.waitForSelector(`${row(`In thread ${tag}`, '.chat-thread')}:not(.pending) img.shot`, { timeout: 15000 })
    await B.waitForSelector(`${row(`Start ${tag}`)} .ch-thread-link:has-text("1 reply")`, { timeout: 10000 })
    await A.click('.chat-thread [aria-label="Close thread"]')
    ok('a picture and a text in a thread are one reply')

    // What is being written is kept.
    await give(A, 'paste', box, [{ name: 'Kept.png', color: '#727' }], waiting)
    await A.fill(box, `Kept ${tag}`)
    await A.click('.rail a[href="/"]')
    await A.waitForSelector(box, { state: 'detached' })
    await A.click('.rail a[href^="/chat"]')
    await A.waitForSelector(waiting, { timeout: 5000 })
    if ((await A.inputValue(box)) !== `Kept ${tag}`) throw new Error('the text was lost on the way')
    await A.waitForTimeout(600)
    await A.reload()
    await A.waitForSelector(waiting, { timeout: 10000 })
    if ((await A.inputValue(box)) !== `Kept ${tag}`) throw new Error('the text was lost in a reload')
    ok('text and picture are still there after leaving and after a reload')

    // An upload that fails sends nothing, and loses nothing.
    const quiet = problems.length
    await A.route('**/_matrix/media/v3/upload**', (r) => r.abort())
    await A.press(box, 'Enter')
    const kept = row(`Kept ${tag}`)
    await A.waitForSelector(`${kept}:has-text("Not sent")`, { timeout: 10000 })
    await A.waitForTimeout(500)
    await A.reload()
    await A.waitForSelector(`${kept}:has-text("Not sent") img.shot`, { timeout: 10000 })
    if (await count(B, kept)) throw new Error('the colleague saw half a message')
    await A.unroute('**/_matrix/media/v3/upload**')
    problems.length = quiet // the aborted upload is meant to be there
    await A.click(`${kept} button:text-is("Try again")`)
    await A.waitForSelector(`${kept}:not(.pending)`, { timeout: 15000 })
    await B.waitForSelector(`${kept} img.shot`, { timeout: 10000 })
    await A.reload()
    await A.waitForSelector(kept, { timeout: 10000 })
    await A.waitForTimeout(1000)
    if ((await count(A, kept)) !== 1 || (await count(B, kept)) !== 1) throw new Error('the message is there twice')
    ok('a failed upload sends nothing, survives a reload and goes once when tried again')

    // A phone with its keyboard up: the box and its files stay in view.
    await A.setViewportSize({ width: 390, height: 420 })
    await give(A, 'paste', box, ['#c60', '#06c', '#283', '#727', '#c06', '#088'].map((color, i) => ({ name: `${i + 1}.png`, color })), waiting)
    await A.fill(box, 'From the phone')
    await shot(A, 'phone')
    const fits = await A.evaluate(() => {
      const c = document.querySelector('.chat-main .composer').getBoundingClientRect()
      const send = document.querySelector('.chat-main .composer [aria-label="Send"]').getBoundingClientRect()
      return c.bottom <= innerHeight && c.right <= innerWidth && send.right <= innerWidth && document.querySelector('.chat-main .timeline').clientHeight > 80 && document.documentElement.scrollWidth <= innerWidth
    })
    if (!fits) throw new Error('the box does not fit a phone with its keyboard up')
    while (await count(A, waiting)) await A.click('.chat-main .ch-wait-x >> nth=0')
    await A.fill(box, '')
    ok('six pictures fit a phone with its keyboard up')

    if (problems.length) throw new Error('problems:\n' + problems.join('\n'))
    console.log('chat files: all checks passed')
  } finally {
    await b.close()
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
