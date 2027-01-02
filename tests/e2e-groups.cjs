// End-to-end check of groups (shared inboxes) against a live Open Suite. The
// administrator makes a group in Admin → Groups, with the colleague as a
// viewer and themself as a user. The colleague writes to the group from
// their own mailbox, then reads it there as a viewer, with no way to answer
// as the group. The administrator sees who read it and answers as the
// group; the answer reaches the colleague from the group's address. Mail
// only ever goes between the two accounts. Fails on any console error or
// failed request; the group is deleted at the end.
//
//   OS_BASE=https://office.example OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-groups.cjs
//
// The colleague is the one tests/e2e.cjs added (tests/.state.json), with the
// password in OS_E2E_COLLEAGUE_PASS.
const { connect, login, collect, BASE } = require('./browser.cjs')

const { state } = require('./browser.cjs').remember()
const ADMIN = { user: process.env.OS_E2E_USER, pass: process.env.OS_E2E_PASS }
const COLLEAGUE_PASS = process.env.OS_E2E_COLLEAGUE_PASS || 'compilers-are-great-07'
if (!ADMIN.user || !ADMIN.pass) throw new Error('set OS_E2E_USER and OS_E2E_PASS to an administrator account')
if (!state.colleague?.changed) throw new Error('run tests/e2e.cjs first: it adds the colleague this check works with')

;(async () => {
  const b = await connect()
  const problems = []
  const ok = (msg) => console.log('  ok  ' + msg)
  const stamp = Date.now().toString(36)
  const name = 'E2E ' + stamp
  let groupId = ''
  let A
  try {
    A = await b.open()
    const B = await b.open()
    collect(A, 'admin', problems)
    collect(B, 'colleague', problems)
    await login(A, ADMIN.user, ADMIN.pass)
    await login(B, state.colleague.user, COLLEAGUE_PASS)
    ok('both signed in')
    const me = await A.evaluate(() => fetch('/api/boot').then((r) => r.json()))
    const grace = me.people.find((p) => p.email === state.colleague.user)

    // The administrator makes the group and its members in Admin.
    await A.goto(BASE + '/admin/groups')
    await A.click('text=New group')
    await A.fill('.modal input.input', name)
    await A.click('.modal >> text=Create group')
    await A.waitForSelector(`.modal h2:text-is("${name}")`)
    const find = async () => (await A.evaluate(() => fetch('/api/v1/groups').then((r) => r.json()))).items.find((g) => g.name === name)
    groupId = (await find()).id
    const add = async (person, role) => {
      await A.selectOption('.modal select[aria-label="Person to add"]', person.id)
      await A.selectOption('.modal select[aria-label="Their role"]', role)
      await A.click('.modal .gr-add button:has-text("Add")')
      await A.waitForSelector(`.modal .gr-member:has-text("${person.email}")`)
    }
    await add(grace, 'viewer')
    await add(me.user, 'user')
    // Members show at once and reach the server behind.
    const as = (g) => g.members.find((m) => m.id === grace.id)?.role === 'viewer' && g.members.find((m) => m.id === me.user.id)?.role === 'user'
    let group = await find()
    for (let i = 0; i < 40 && !as(group); i++) {
      await A.waitForTimeout(250)
      group = await find()
    }
    if (!as(group)) throw new Error('members are not as set: ' + JSON.stringify(group.members))
    await A.click('.modal >> text=Done')
    ok(`group ${group.email} made, with a viewer and a user`)

    // The colleague writes to it from their own mailbox.
    const subject = 'Question ' + stamp
    await B.goto(BASE + '/mail')
    await B.click('text=Compose')
    await B.fill('#c-to', group.email)
    await B.fill('#c-subj', subject)
    await B.click('.compose-body')
    await B.keyboard.type('Can the group see this?')
    await B.click('.compose >> text=Send')
    await B.waitForSelector('.compose', { state: 'detached', timeout: 10000 })
    ok('colleague wrote to the group')

    // As a viewer, they read it in the group's mailbox and cannot answer as it.
    await B.click(`.mail-side button[title^="${name} "]`)
    await B.waitForSelector(`.mrow >> text=${subject}`, { timeout: 20000 })
    await B.click(`.mrow >> text=${subject}`)
    const body = await B.frameLocator('.msg iframe').locator('body').innerText()
    if (!body.includes('Can the group see this?')) throw new Error('group mail body missing: ' + body)
    if (await B.$('[aria-label="Reply (r)"]') || await B.$('text=Reply all as')) throw new Error('a viewer is offered a reply as the group')
    if (!(await B.$('.read-bar [aria-label^="Forward"]'))) throw new Error('a viewer has no forward')
    ok('viewer reads the group mail, with no reply as the group')
    // The group's read state is shared: a viewer cannot make its mail unread
    // (the server refuses it too: groups_test.go).
    if (await B.$('.read-bar [aria-label="Mark unread"]')) throw new Error('a viewer is offered Mark unread')
    ok('viewer is not offered Mark unread')

    // The user sees who read it and answers as the group.
    await A.goto(BASE + '/mail')
    await A.click(`.mail-side button[title^="${name} "]`)
    await A.waitForSelector(`.mrow >> text=${subject}`, { timeout: 20000 })
    await A.click(`.mrow >> text=${subject}`)
    await A.waitForSelector(`.gr-activity >> text=Read by`, { timeout: 10000 })
    const activity = await A.textContent('.gr-activity')
    if (!activity.includes(grace.name)) throw new Error('activity does not name the viewer: ' + activity)
    ok('user sees that the viewer read it')
    await A.click(`text=Reply all as ${name}`)
    await A.waitForSelector('.compose-body')
    if ((await A.inputValue('#c-from')) !== group.id) throw new Error('the reply is not from the group')
    await A.click('.compose-body')
    await A.keyboard.type('Yes, the group sees it.')
    const shown = await A.locator('.msg').count()
    await A.click('.compose >> text=Send')
    // Sending is optimistic: the window closes and the answer is in the
    // conversation at once, before the server has answered.
    await A.waitForSelector('.compose', { state: 'detached', timeout: 1000 })
    await A.waitForFunction((n) => document.querySelectorAll('.msg').length > n, shown, { timeout: 1000 })
    await A.waitForSelector(`.gr-activity >> text=Answered by you`, { timeout: 10000 })
    ok('user answered as the group at once, and the group sees who did')

    // The viewer, still in the conversation, sees the answer by push: the
    // engine tells only members, the server tells viewers (server/mail.go).
    await B.waitForSelector(`.gr-activity >> text=Answered by`, { timeout: 8000 })
    ok('the viewer saw the answer live')

    // The group answered last: answering again goes to the colleague, not to the group.
    await A.waitForFunction(() => document.querySelectorAll('.read-scroll .msg').length >= 2, null, { timeout: 15000 })
    await A.click(`text=Reply all as ${name}`)
    await A.waitForSelector('.compose #c-to')
    const again = await A.inputValue('#c-to')
    if (!again.includes(state.colleague.user) || again.includes(group.email)) throw new Error("a reply after the group's own answer is addressed to: " + again)
    await A.click('.compose [aria-label="Discard"]')
    if ((await A.textContent('.read-scroll h1')) !== subject) throw new Error('the heading is not the conversation subject: ' + (await A.textContent('.read-scroll h1')))
    ok("a reply after the group's own answer goes to the colleague; the heading keeps the subject")

    // The answer reaches the colleague from the group's address.
    await B.click('.mail-side button.folder[title="Inbox"]')
    await B.waitForSelector(`.mrow:has-text("${subject}")`, { timeout: 20000 })
    await B.click(`.mrow:has-text("${subject}")`)
    const from = await B.locator('.msg .from').last().textContent() // the thread also holds the question, from her Sent
    if (!from.includes(group.email) || !from.includes(name)) throw new Error('the answer is not from the group: ' + from)
    ok('the colleague got the answer from ' + group.email)

    // Sharing with the group (#16): the administrator shares a document with
    // it by name in the Share dialog, choosing the role first; the row shows
    // at once. The colleague, a member, finds it in Shared with me; once
    // out of the group, she no longer does.
    const row = (title) => `.drive-row:has(.name:text-is("${title}"))`
    const json = (method, path, body) => A.evaluate(([method, path, body]) => fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.json()), [method, path, body])
    const rota = await json('POST', '/api/docs', { kind: 'doc', title: 'Rota ' + stamp })
    await A.goto(BASE + '/d/' + rota.id)
    await A.waitForSelector('.paper')
    await A.click('.btn:text-is("Share")')
    await A.selectOption('.modal select[aria-label="Role for who you add"]', 'view')
    await A.fill('.modal input[aria-label="Add people or groups"]', name.slice(0, 6))
    await A.waitForSelector(`.share-options [role=option]:has-text("${group.email}")`)
    // Timed inside the page, from the pick to the row being there.
    const shownIn = await A.evaluate(([sel, email]) => new Promise((resolve) => {
      const t = performance.now()
      const obs = new MutationObserver(() => document.querySelector(sel) && (obs.disconnect(), resolve(performance.now() - t)))
      obs.observe(document.body, { childList: true, subtree: true })
      const opt = [...document.querySelectorAll('.share-options [role=option]')].find((o) => o.textContent.includes(email))
      opt.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    }), [`.modal [data-share="g:${groupId}"]`, group.email])
    if (shownIn > 100) throw new Error(`the group's row took ${Math.round(shownIn)} ms to show`)
    if ((await A.inputValue(`.modal [data-share="g:${groupId}"] select`)) !== 'view') throw new Error('the group was not added with the role chosen first')
    await A.click('.modal >> text=Done')
    let shared = []
    for (let i = 0; i < 40 && !shared.length; i++) {
      shared = (await json('GET', '/api/v1/documents/' + rota.id)).shares || []
      if (!shared.length) await A.waitForTimeout(100)
    }
    if (shared.length !== 1 || shared[0].group !== groupId || shared[0].role !== 'view') throw new Error('the server holds ' + JSON.stringify(shared))
    ok(`shared with the group by name, its row in ${Math.round(shownIn)} ms`)
    await B.goto(BASE + '/files/shared')
    await B.fill('.drive-filter input', rota.title) // a long list draws only the rows in view
    await B.waitForSelector(`a.list-row[href="/d/${rota.id}"]`, { timeout: 8000 })
    const graceRole = await B.evaluate((id) => fetch('/api/docs').then((r) => r.json()).then((l) => l.find((d) => d.id === id)?.role), rota.id)
    if (graceRole !== 'view') throw new Error('a member of the group has role ' + graceRole)
    ok('a member finds it in Shared with me, to view')
    await json('DELETE', `/api/v1/groups/${groupId}/members/${grace.id}`)
    await B.reload()
    await B.waitForSelector('.page-head')
    await B.fill('.drive-filter input', rota.title)
    await B.waitForTimeout(1000)
    if (await B.$(`a.list-row[href="/d/${rota.id}"]`)) throw new Error('someone who left the group still has the document')
    if (await B.evaluate((id) => fetch(`/api/docs/${id}/state`).then((r) => r.status), rota.id) !== 403) throw new Error('someone who left the group can still read it')
    // The 403s are the point (the colleague's device may also have asked for it ahead).
    problems.splice(0, problems.length, ...problems.filter((p) => !p.includes(rota.id) && !/^colleague console: Failed to load resource: .* 403/.test(p)))
    ok('out of the group, out of the document')
    await json('PUT', `/api/v1/groups/${groupId}/members/${grace.id}`, { role: 'viewer' })
    await json('DELETE', '/api/docs/' + rota.id)

    // Files and folders get the role choice too (t06.10), and a file's
    // dialog lists who has it through its folder.
    const folder = await json('POST', '/api/files/folders', { name: 'Shared ' + stamp })
    const file = await A.evaluate((parent) => fetch(`/api/files/upload?name=list.txt&parent=${parent}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'names' }).then((r) => r.json()), folder.id)
    await A.goto(BASE + '/files/folder/' + folder.id)
    await A.click('[aria-label="Share this folder"]')
    if ((await A.$$eval('.modal select[aria-label="Role for who you add"] option', (o) => o.map((x) => x.value).join())) !== 'edit,view') throw new Error('a folder does not offer edit and view')
    await A.selectOption('.modal select[aria-label="Role for who you add"]', 'view')
    await A.fill('.modal input[aria-label="Add people or groups"]', grace.name)
    await A.keyboard.press('Enter')
    await A.waitForSelector(`.modal [data-share="u:${grace.id}"]`)
    await A.click('.modal >> text=Done')
    await A.click(`${row('list.txt')} [aria-label="More"]`)
    await A.click(`${row('list.txt')} .menu >> text=Share`)
    await A.waitForSelector(`.modal [data-via="u:${grace.id}"]:has-text("via")`)
    await A.fill('.modal input[aria-label="Add people or groups"]', grace.name)
    await A.waitForSelector('.modal >> text=No one by that name, or they are on the list already.')
    await A.click('.modal >> text=Done')
    const graceFile = await B.evaluate((id) => fetch('/api/files').then((r) => r.json()).then((l) => l.nodes.find((n) => n.id === id)?.role), file.id)
    if (graceFile !== 'view') throw new Error('the file in the folder shared to view has role ' + graceFile)
    ok('a folder is shared to view, and its file lists her as having it through the folder')
    await json('DELETE', '/api/files/' + folder.id)

    // The group is deleted while the colleague's device still lists it, and
    // Mail is opened again from the bare shell (as the service worker serves
    // it on https): the group's mailbox is never asked for (a 404 before).
    await B.waitForTimeout(1500) // the device copy is written
    await A.evaluate((id) => fetch('/api/v1/groups/' + id, { method: 'DELETE' }), groupId)
    groupId = ''
    const shell = await (await B.request.get(BASE + '/?shell')).text()
    await B.route(BASE + '/mail', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: shell }))
    const asked = []
    B.on('request', (r) => r.url().includes('group=' + group.id) && asked.push(r.url()))
    await B.goto(BASE + '/mail')
    await B.waitForSelector('.mail-side .folder')
    await B.waitForFunction((n) => !document.querySelector(`.mail-side button[title^="${n} "]`), name, { timeout: 10000 })
    await B.waitForTimeout(2000)
    await B.unroute(BASE + '/mail')
    if (asked.length) throw new Error('the deleted group was asked for: ' + asked.join(', '))
    ok('a deleted group drops out on reload without being asked for')

    if (problems.length) throw new Error('problems during the run:\n' + problems.join('\n'))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 12).join('\n'))
    process.exitCode = 1
  } finally {
    if (groupId) await A.evaluate((id) => fetch('/api/v1/groups/' + id, { method: 'DELETE' }), groupId).catch(() => {})
    await b.close()
  }
})()
