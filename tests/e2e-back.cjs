// End-to-end check of Back and Escape (AGENTS.md, "Back and Escape"), on a
// phone (412 x 915, where Back is the browser's: page.goBack) and wide
// (1440 x 900, Back and Escape). Needs the demo seed (OS_DEMO): ada's mail
// with Word, Excel, PowerPoint, PDF and picture attachments, the "Loom
// launch / Press kit" folders, contacts and events.
//
//   OS_BASE=http://backnav.localhost:8822 OS_E2E_USER=ada@... OS_E2E_PASS=... node tests/e2e-back.cjs
//
// Every step asserts the screen after it: an attachment opened from a mail
// (Docs, Sheets, Slides, the viewer) comes back to the same mail at the same
// scroll position; overlays (viewer, compose, menus, dialogs, search, the
// event card, contact form) close before any page changes and leave no step
// behind (one Back after closing one by its own button goes to the page
// before); list -> detail steps pop one level; Back from an app's top goes
// to the previous app. Chat and calls need their engines and are not run on
// macOS. Changes nothing but a draft it discards.
const { connect, login, collect, BASE } = require('./browser.cjs')

const USER = process.env.OS_E2E_USER
const PASS = process.env.OS_E2E_PASS
if (!USER || !PASS) throw new Error('set OS_E2E_USER and OS_E2E_PASS')

const RC2 = 'Release candidate 2 is on staging'
const PRICING = 'Launch pricing'
const DECK = 'Webinar slides for the Guild'
const PROOF = 'Your flyer proof is ready'

let failed = 0
let passed = 0

;(async () => {
  const b = await connect()
  const problems = []
  try {
    const tabs = [['phone', await b.open({ width: 412, height: 915 })], ['wide', await b.open({ width: 1440, height: 900 })]]
    for (const [name, page] of tabs) {
      collect(page, name, problems)
      await login(page, USER, PASS)
      await run(page, name)
    }
    // Opening documents may log a 404 for a device copy; only errors count.
    const real = problems.filter((p) => !/ 404 /.test(p))
    if (real.length) {
      failed++
      console.log('FAIL errors in the page: ' + real.join('; '))
    }
  } catch (e) {
    failed++
    console.error('FAILED: ' + e.message.split('\n').slice(0, 6).join('\n'))
  } finally {
    await b.close()
    console.log(`${passed} passed, ${failed} failed`)
    process.exitCode = failed ? 1 : 0
  }
})()

async function run(page, size) {
  const phone = size === 'phone'
  // screen: what is on it, read in one go.
  const screen = () => page.evaluate(() => ({
    path: location.pathname,
    reading: document.querySelector('.mail.reading .read-scroll h1, .mail .read-scroll h1')?.textContent || null,
    readScroll: document.querySelector('.read-scroll')?.scrollTop ?? null,
    collapsed: [...document.querySelectorAll('.read-scroll .msg')].filter((m) => !m.querySelector('.msg-body')).length,
    viewer: !!document.querySelector('.pdf-overlay'),
    preview: !!document.querySelector('.preview:not(.pdf-overlay)'),
    compose: !!document.querySelector('.compose'),
    menu: !!document.querySelector('.menu'),
    more: !!document.querySelector('.more-sheet'),
    modal: !!document.querySelector('.modal'),
    search: !!document.querySelector('.search-panel'),
    card: !!document.querySelector('.ev-card'),
    contact: !!document.querySelector('.ct.reading'),
    paper: !!document.querySelector('.paper'),
    sheet: !!document.querySelector('.formula-bar'),
    slides: !!document.querySelector('.sl-strip'),
    depth: history.state?.d,
  }))
  // until waits for the screen to match, and says what it was if it never does.
  const until = async (what, want) => {
    const deadline = Date.now() + 8000
    let s
    while (Date.now() < deadline) {
      s = await screen()
      if (want(s)) {
        passed++
        console.log(`  ok  ${size}: ${what}`)
        return s
      }
      await page.waitForTimeout(50)
    }
    failed++
    console.log(`FAIL ${size}: ${what}\n       screen: ${JSON.stringify(s)}`)
    return s
  }
  const back = () => page.goBack({ waitUntil: 'commit', timeout: 3000 }).catch(() => {})
  const esc = async () => {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(30)
  }
  // Either way of going back, as the step says: phone Back, or Escape wide.
  const leave = (how) => (how === 'esc' ? esc() : back())
  const hows = phone ? ['back'] : ['back', 'esc']

  const home = async () => {
    await page.goto(BASE + '/')
    await page.waitForSelector('.rail')
  }
  const toMail = async () => {
    await page.click('.rail a[href="/mail"]')
    await until('Mail opens from the rail', (s) => s.path === '/mail' && !s.reading)
    await page.waitForSelector('.mrow')
  }
  const openMail = async (subject) => {
    await page.click(`.mrow:has-text("${subject}")`)
    return until(`"${subject}" opens`, (s) => s.reading === subject)
  }
  const attachment = (text) => page.click(`.attc:has-text("${text}") .attc-main`)
  // openMailFile opens a conversation from Home and the file in it.
  const openMailFile = async (subject, card) => {
    await home()
    await toMail()
    await openMail(subject)
    await page.evaluate(() => document.querySelectorAll('.read-scroll .msg').forEach((m) => !m.querySelector('.msg-body') && m.querySelector('.msg-head').click()))
    await attachment(card)
  }

  // --- Mail: list -> conversation -> back to the list -> back to Home.
  await home()
  await toMail()
  await openMail(RC2)
  await back()
  await until('Back closes the conversation, the list shows', (s) => s.path === '/mail' && !s.reading)
  await back()
  await until('Back again goes Home', (s) => s.path === '/')
  if (!phone) {
    await page.goForward({ waitUntil: 'commit' }).catch(() => {})
    await until('Forward returns to Mail', (s) => s.path === '/mail')
    await page.waitForSelector('.mrow')
    await openMail(RC2)
    await esc()
    await until('Escape closes the conversation', (s) => s.path === '/mail' && !s.reading)
    await back()
    await until('and Back then goes Home, nothing left behind', (s) => s.path === '/')
  }

  // --- Attachments opened in the apps return to the same mail, same scroll.
  // focus: what is clicked in the opened file before Escape, as a person
  // working in it would have (the text of a document, a cell of a sheet).
  const roundTrip = async (subject, card, opened, label, focus) => {
    for (const how of hows) {
      await home()
      await toMail()
      await openMail(subject)
      // Expand every message (the file may be in an earlier one): how the
      // conversation was shown must come back too.
      await page.evaluate(() => document.querySelectorAll('.read-scroll .msg').forEach((m) => !m.querySelector('.msg-body') && m.querySelector('.msg-head').click()))
      await page.waitForSelector(`.attc:has-text("${card}")`)
      // Scroll the conversation so the cards are near the top, as a reader would.
      const y = await page.evaluate(() => {
        const el = document.querySelector('.read-scroll')
        el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, document.querySelector('.attc').offsetTop - 40)
        return el.scrollTop
      })
      await page.waitForTimeout(100)
      await attachment(card)
      await until(`${label} opens from the mail`, opened)
      await page.waitForTimeout(300)
      if (how === 'esc' && focus) await page.click(focus, { position: { x: 60, y: 60 } })
      await leave(how)
      const s = await until(`${how === 'esc' ? 'Escape' : 'Back'} from ${label} returns to "${subject}", every message still expanded`, (s) => s.path === '/mail' && s.reading === subject && !s.viewer && s.collapsed === 0)
      if (Math.abs((s.readScroll || 0) - y) > 4) {
        failed++
        console.log(`FAIL ${size}: the conversation is at ${s.readScroll}, it was at ${y}`)
      } else {
        passed++
        console.log(`  ok  ${size}: at the same scroll position (${y})`)
      }
      await leave(how)
      await until('then to the list', (s) => s.path === '/mail' && !s.reading)
      await back()
      await until('then Home', (s) => s.path === '/')
    }
  }
  await roundTrip(RC2, 'release notes', (s) => s.paper && s.path.startsWith('/d/'), 'a Word file (Docs)', '.paper')
  await roundTrip(PRICING, 'Pilot usage', (s) => s.sheet && s.path.startsWith('/s/'), 'an Excel file (Sheets)', '.grid-wrap')
  await roundTrip(DECK, 'webinar', (s) => s.slides && s.path.startsWith('/p/'), 'a PowerPoint file (Slides)')
  await roundTrip(RC2, 'tablet view', (s) => s.viewer, 'a picture (viewer)')
  await roundTrip(PROOF, 'proof 2', (s) => s.viewer, 'a PDF (viewer)')

  // --- Escape steps out of what is going on in a file before it leaves it.
  if (!phone) {
    await home()
    await toMail()
    await openMail(DECK)
    await attachment('webinar')
    await until('the deck opens', (s) => s.slides)
    await page.click('.sl-canvas .sl-box')
    await page.waitForFunction(() => window.__deck?.sel.size > 0)
    await esc()
    await until('Escape first clears the selected box, the deck stays', (s) => s.slides)
    if (await page.evaluate(() => window.__deck.sel.size) !== 0) {
      failed++
      console.log(`FAIL ${size}: the box is still selected`)
    }
    await esc()
    await until('the next Escape returns to the mail', (s) => s.path === '/mail' && s.reading === DECK)
    await openMailFile(PRICING, 'Pilot usage')
    await until('the workbook opens', (s) => s.sheet)
    await page.click('.grid-wrap', { position: { x: 160, y: 80 } })
    await page.keyboard.type('12')
    await esc()
    await until('Escape first drops the cell being typed, the sheet stays', (s) => s.sheet)
    await esc()
    await until('the next Escape returns to the mail', (s) => s.path === '/mail' && s.reading === PRICING)
  }

  // --- The viewer's own Close button leaves no step: one Back is the list.
  await home()
  await toMail()
  await openMail(PROOF)
  await attachment('Test copy')
  await until('the photo opens in the viewer', (s) => s.viewer)
  await page.click('.pdf-overlay [aria-label="Close (Esc)"]')
  await until('Close shuts the viewer', (s) => !s.viewer && s.reading === PROOF)
  await back()
  await until('one Back then closes the conversation (no step left by the viewer)', (s) => !s.reading && s.path === '/mail')

  // --- Compose is an overlay.
  for (const how of hows) {
    await home()
    await toMail()
    await page.click(phone ? '.mail-narrow button:has-text("Compose")' : '.mail-side button:has-text("Compose")')
    await until('Compose opens', (s) => s.compose)
    await page.fill('#c-subj', 'Back check draft')
    await leave(how)
    await until(`${how === 'esc' ? 'Escape' : 'Back'} closes Compose and stays in Mail`, (s) => !s.compose && s.path === '/mail')
    await back()
    await until('then Back goes Home', (s) => s.path === '/')
  }
  // The draft it kept, gone again.
  await page.evaluate(async () => {
    const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
    const [[, q]] = await jmap([['Email/query', { filter: { subject: 'Back check draft' } }, '0']])
    if (q.ids.length) await jmap([['Email/set', { destroy: q.ids }, '0']])
  })

  // --- A menu over a conversation closes before the conversation does.
  await home()
  await toMail()
  await openMail(RC2)
  await page.click('.read-bar button:has-text("Move")')
  await until('the Move menu opens', (s) => s.menu)
  await back()
  await until('Back closes the menu, the conversation stays', (s) => !s.menu && s.reading === RC2)
  await back()
  await until('Back closes the conversation', (s) => !s.reading && s.path === '/mail')

  // --- Search: the palette is an overlay; a result opened from it returns
  // to the page it was opened over.
  await home()
  await toMail()
  await page.keyboard.press('/')
  await until('"/" opens search', (s) => s.search)
  await back()
  await until('Back closes search, Mail stays', (s) => !s.search && s.path === '/mail')
  await page.keyboard.press('/')
  await until('search opens again', (s) => s.search)
  await page.keyboard.type('launch brief')
  await page.waitForSelector('.sr-row a[href^="/d/"]')
  await page.keyboard.press('Enter')
  await until('Enter opens the document', (s) => s.paper && s.path.startsWith('/d/'))
  await back()
  await until('Back returns to Mail, search closed', (s) => s.path === '/mail' && !s.search)
  await back()
  await until('and Home after that', (s) => s.path === '/')

  // --- Files: folder -> folder -> preview, one level at a time.
  await home()
  if (phone) {
    // On a phone Files is in More.
    await page.click('.rail-more')
    await until('More opens', (s) => s.more)
    await page.click('.more-sheet .more-item[href="/files"]')
  } else await page.click('.rail a[href="/files"]')
  await until('Files opens', (s) => s.path === '/files' && !s.more)
  await page.click('a:has-text("Loom launch")')
  await until('a folder opens', (s) => s.path.startsWith('/files/folder/'))
  const launch = (await screen()).path
  await page.click('a:has-text("Press kit")')
  await until('a folder inside it opens', (s) => s.path.startsWith('/files/folder/') && s.path !== launch)
  const press = (await screen()).path
  await page.click('a:has-text("Loom fact sheet")')
  await until('a PDF opens in the preview', (s) => s.preview && s.path.startsWith('/files/file/'))
  await back()
  await until('Back closes the preview', (s) => !s.preview && s.path === press)
  await back()
  await until('Back goes up to the outer folder', (s) => s.path === launch)
  await back()
  await until('Back goes to My files', (s) => s.path === '/files')
  await page.goForward({ waitUntil: 'commit' }).catch(() => {})
  await page.goForward({ waitUntil: 'commit' }).catch(() => {})
  await until('Forward twice: the inner folder', (s) => s.path === press)
  await page.click('a:has-text("Loom fact sheet")')
  await until('the preview again', (s) => s.preview)
  await page.click('.preview-bar [aria-label="Close (Esc)"]')
  await until('its Close button returns to the folder', (s) => !s.preview && s.path === press)
  await back()
  await until('and Back is the outer folder (no step left by the preview)', (s) => s.path === launch)
  if (!phone) {
    await page.goForward({ waitUntil: 'commit' }).catch(() => {})
    await until('Forward: the inner folder', (s) => s.path === press)
    await page.click('a:has-text("Loom fact sheet")')
    await until('the preview again', (s) => s.preview)
    await esc()
    await until('Escape closes the preview', (s) => !s.preview && s.path === press)
  }
  // A document opened from Files returns to Files.
  await page.goto(BASE + '/files/recent')
  await page.waitForSelector('a.list-row[href^="/d/"]')
  await page.click('a.list-row[href^="/d/"]')
  await until('a document opens from Recent', (s) => s.paper)
  for (const how of hows.slice(-1)) {
    await leave(how)
    await until(`${how === 'esc' ? 'Escape' : 'Back'} returns to Recent`, (s) => s.path === '/files/recent')
  }
  // Its own Back arrow goes where it came from too.
  await page.click('a.list-row[href^="/d/"]')
  await until('the document again', (s) => s.paper)
  const arrow = await page.getAttribute('.doc-bar [aria-label^="Back"]', 'aria-label')
  await page.click('.doc-bar [aria-label^="Back"]')
  await until(`the arrow ("${arrow}") returns to Recent`, (s) => s.path === '/files/recent' && arrow === 'Back to Files')

  // --- Dialogs: the Share dialog of a document.
  await page.click('a.list-row[href^="/d/"]')
  await until('the document again', (s) => s.paper)
  await page.click('button:has-text("Share")')
  await until('Share opens', (s) => s.modal)
  await back()
  await until('Back closes Share, the document stays', (s) => !s.modal && s.paper)
  if (!phone) {
    await page.click('button:has-text("Share")')
    await until('Share opens again', (s) => s.modal)
    await esc()
    await until('Escape closes it, the document stays', (s) => !s.modal && s.paper)
  }
  await back()
  await until('then Back leaves the document', (s) => s.path === '/files/recent')

  // --- Calendar: the event card is an overlay.
  await home()
  await page.click('.rail a[href="/calendar"]')
  await until('Calendar opens', (s) => s.path === '/calendar')
  await page.click('.seg:has-text("Agenda")')
  const ev = await page.waitForSelector('.cal-main [data-key]', { timeout: 8000 }).catch(() => null)
  if (ev) {
    await ev.click()
    await until('an event card opens', (s) => s.card)
    await back()
    await until('Back closes the card, Calendar stays', (s) => !s.card && s.path === '/calendar')
    await back()
    await until('Back goes Home', (s) => s.path === '/')
  } else {
    failed++
    console.log(`FAIL ${size}: no event in the agenda`)
  }

  // --- Contacts: list -> contact (a layer) -> back to the list.
  await home()
  await page.goto(BASE + '/contacts')
  await page.waitForSelector('.ct-row')
  await page.evaluate(() => history.state) // the page's own entry
  await page.click('.ct-row')
  await until('a contact opens', (s) => s.contact)
  await back()
  await until('Back returns to the contact list', (s) => !s.contact && s.path === '/contacts')
  await back()
  await until('and Back again to Home', (s) => s.path === '/')

  // --- Nothing open but an overlay on the first page: Back closes it and
  // stays in the app.
  await page.goto(BASE + '/mail')
  await page.waitForSelector('.mrow')
  if (!phone) {
    await page.click('.rail-me')
    await until('the account menu opens on the first page', (s) => s.menu)
    await back()
    await until('Back closes it without leaving the app', (s) => !s.menu && s.path === '/mail')
    return
  }

  // --- The phone's More sheet (the bottom bar's fifth button).
  await page.click('.rail-more')
  await until('More opens on the first page', (s) => s.more)
  await back()
  await until('Back closes More without leaving the app', (s) => !s.more && s.path === '/mail')
  await home()
  await toMail()
  await page.click('.rail-more')
  await until('More opens over Mail', (s) => s.more)
  await back()
  await until('Back closes More, Mail stays', (s) => !s.more && s.path === '/mail')
  await back()
  await until('then Back goes Home (no step left by More)', (s) => s.path === '/')
  await toMail()
  await page.click('.rail-more')
  await until('More opens again', (s) => s.more)
  await page.click('.more-sheet .more-item[href="/files"]')
  await until('choosing Files goes there, More shut', (s) => s.path === '/files' && !s.more)
  await back()
  await until('Back returns to Mail, where More was opened', (s) => s.path === '/mail' && !s.more)
  await back()
  await until('and Home after that', (s) => s.path === '/')
  await toMail()
  await page.click('.rail-more')
  await until('More opens once more', (s) => s.more)
  await page.click('.more-back', { position: { x: 20, y: 20 } })
  await until('a tap outside closes it', (s) => !s.more && s.path === '/mail')
  await back()
  await until('and Back then goes Home (no step left by More)', (s) => s.path === '/')
}
