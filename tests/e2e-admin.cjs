// End-to-end check of the admin console against a live Open Suite: it paints
// from the device, group and people changes show before the server answers,
// what the device can check is told at once, Enter submits the dialogs, and
// domains are refused or asked about clearly. Fails on any console error or
// failed request other than the refusals it asks for. Everything it makes
// (a person, a group, a domain) is removed at the end.
//
//   OS_BASE=https://office.example OS_E2E_USER=ada OS_E2E_PASS=... node tests/e2e-admin.cjs
const { connect, login, collect, BASE } = require('./browser.cjs')

const ADMIN = { user: process.env.OS_E2E_USER, pass: process.env.OS_E2E_PASS }
if (!ADMIN.user || !ADMIN.pass) throw new Error('set OS_E2E_USER and OS_E2E_PASS to an administrator account')

// slow holds the server's answers to matching requests for two seconds, so a
// check can tell a change shown at once from one shown after the answer.
async function slow(page, pattern, fn) {
  await page.route(pattern, async (r) => {
    await new Promise((res) => setTimeout(res, 2000))
    await r.continue().catch(() => {})
  })
  try {
    return await fn()
  } finally {
    await page.unroute(pattern)
  }
}

;(async () => {
  const b = await connect()
  const problems = []
  const ok = (msg) => console.log('  ok  ' + msg)
  const stamp = Date.now().toString(36)
  const made = { person: '', group: '', domain: '' }
  let page
  try {
    page = await b.open()
    collect(page, 'admin', problems)
    await login(page, ADMIN.user, ADMIN.pass)
    const me = await page.evaluate(() => fetch('/api/boot').then((r) => r.json()))
    const mate = me.people.find((p) => p.id !== me.user.id && p.status === 'active' && !p.agent)
    if (!mate) throw new Error('the organisation needs a second active person')

    // Admin paints from the device: the plan line is whole from the first frame.
    await page.goto(BASE + '/admin/people')
    await page.waitForSelector('.tabs')
    const line = await page.textContent('.page-inner .row .grow')
    if (line.includes('…') || !line.includes(me.org.limits.label)) throw new Error('the plan line is not whole at once: ' + line)
    ok('Admin paints the plan line at once: ' + line)

    // Add person: a taken address is told at once; Enter submits.
    await page.click('button:has-text("Add person")')
    await page.fill('.modal input.input >> nth=0', 'E2E ' + stamp)
    const dom = me.org.mailDomains?.[0] || me.mailDomain
    const taken = me.people.find((p) => p.email.endsWith('@' + dom))
    if (!taken) throw new Error('nobody has an address on ' + dom)
    await page.fill('.modal input.input >> nth=1', taken.email.split('@')[0])
    const asked = []
    const count = (r) => r.url().endsWith('/api/admin/users') && asked.push(r.url())
    page.on('request', count)
    await page.focus('.modal input.input >> nth=1')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.modal .field-error:has-text("taken")', { timeout: 1000 })
    if (asked.length) throw new Error('a taken address went to the server')
    ok('a taken address is refused on the device, from Enter')
    await page.fill('.modal input.input >> nth=1', 'e2e-' + stamp)
    await page.keyboard.press('Enter')
    await page.waitForSelector('.modal h2:text-is("Person added")')
    page.off('request', count)
    made.person = (await page.evaluate((e) => fetch('/api/boot').then((r) => r.json()).then((b) => b.people.find((p) => p.email.startsWith(e + '@'))?.id), 'e2e-' + stamp))
    await page.click('.modal button:has-text("Done")')
    ok('Enter adds a person')

    // A role change shows before the server answers.
    await slow(page, '**/api/admin/users/*', async () => {
      await page.click(`button[aria-label="Manage E2E ${stamp}"]`)
      await page.click('text=Make administrator')
      await page.waitForSelector(`tr:has-text("E2E ${stamp}") .badge:text-is("Administrator")`, { timeout: 1000 })
      await page.click(`button[aria-label="Manage E2E ${stamp}"]`)
      await page.click('text=Make member')
      await page.waitForSelector(`tr:has-text("E2E ${stamp}") .badge:text-is("Member")`, { timeout: 1000 })
    })
    await page.waitForTimeout(2500)
    const role = await page.evaluate((id) => fetch('/api/boot').then((r) => r.json()).then((b) => b.people.find((p) => p.id === id)?.role), made.person)
    if (role !== 'member') throw new Error('two quick role changes reached the server out of order: ' + role)
    ok('role changes show at once and reach the server in order')

    // Removal asks first, the row leaves before the server answers, and the
    // server ends with the person gone and nothing left completing.
    await slow(page, '**/api/admin/users/*', async () => {
      await page.click(`button[aria-label="Manage E2E ${stamp}"]`)
      await page.click('text="Remove"')
      await page.waitForSelector(`.modal h2:text-is("Remove E2E ${stamp}?")`, { timeout: 1000 })
      const says = await page.textContent('.modal p')
      if (!says.includes(`"E2E ${stamp}'s files"`)) throw new Error('the dialog does not say where their files go: ' + says)
      await page.click('.modal button:text-is("Remove")')
      await page.waitForSelector(`tr:has-text("E2E ${stamp}")`, { state: 'detached', timeout: 1000 })
    })
    await page.waitForTimeout(2500)
    const after = await page.evaluate(() => fetch('/api/admin/overview').then((r) => r.json()))
    const pending = after.removing.find((x) => x.id === made.person)
    if (pending) throw new Error('the removal is still completing: ' + pending.error)
    if (after.people.some((p) => p.id === made.person)) throw new Error('the removed person is still listed')
    if (await page.$('h2:text-is("Still being removed")')) throw new Error('a finished removal is shown as still completing')
    made.person = ''
    ok('removal asks first, shows at once and completes')

    // Groups: Enter creates; members change at once, with nothing disabled.
    await page.click('a.tab[href="/admin/groups"]')
    await page.click('button:has-text("New group")')
    await page.fill('.modal input.input >> nth=0', 'E2E group ' + stamp)
    await page.focus('.modal input.input >> nth=0')
    await page.keyboard.press('Enter')
    await page.waitForSelector(`.modal h2:text-is("E2E group ${stamp}")`, { timeout: 15000 })
    made.group = await page.evaluate((n) => fetch('/api/v1/groups').then((r) => r.json()).then((x) => x.items.find((g) => g.name === n)?.id), 'E2E group ' + stamp)
    ok('Enter creates a group')
    await slow(page, '**/api/v1/groups/*/members/*', async () => {
      await page.selectOption('.modal select[aria-label="Person to add"]', mate.id)
      await page.click('.modal .gr-add button:has-text("Add")')
      await page.waitForSelector(`.modal .gr-member:has-text("${mate.email}")`, { timeout: 1000 })
      if (await page.$('.modal .gr-member select[disabled]')) throw new Error('role selects are disabled while a change is on its way')
      await page.selectOption(`.modal select[aria-label="Role of ${mate.name}"]`, 'viewer')
      await page.click(`.modal button[aria-label="Remove ${mate.name}"]`)
      await page.waitForSelector(`.modal .gr-members:not(:has-text("${mate.email}"))`, { timeout: 1000 })
    })
    await page.waitForTimeout(2500)
    const g = await page.evaluate((id) => fetch('/api/v1/groups/' + id).then((r) => r.json()), made.group)
    if (g.members.length !== 0) throw new Error('the server kept a member: ' + JSON.stringify(g.members))
    ok('add, role change and removal of a member show at once and reach the server')
    await page.click('.modal button:has-text("Done")')

    // Organisation: the plan rows.
    await page.click('a.tab[href="/admin/organisation"]')
    const groupsRow = await page.textContent('.card .row:has-text("Groups") b')
    if (!/^\d+ \/ \d+$/.test(groupsRow)) throw new Error('groups row reads ' + groupsRow)
    ok('Organisation reads ' + groupsRow)

    // Domains: refusals say why; a pasted address is cut to its host; the
    // records are never a CNAME; removal asks first.
    await page.click('a.tab[href="/admin/domains"]')
    const tryAdd = async (v) => {
      await page.fill('input[placeholder="example.com"]', v)
      const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith('/api/admin/domains')), page.click('button:has-text("Add domain")')])
      return res.ok() ? '' : (await res.json()).error
    }
    const gmail = await tryAdd('gmail.com')
    if (!gmail.includes('public mail service')) throw new Error('gmail.com: ' + gmail)
    if (me.org.mailDomains?.[0] && me.org.mailDomains[0] !== me.mailDomain) {
      const own = await tryAdd(me.org.mailDomains[0])
      if (!own.includes('already your organisation')) throw new Error('own domain: ' + own)
    }
    made.domain = `e2e-${stamp}.example`
    const pasted = await tryAdd(`https://${made.domain.toUpperCase()}/contact`)
    if (pasted) throw new Error('a pasted address was refused: ' + pasted)
    await page.waitForSelector(`.card h2:text-is("${made.domain}")`)
    if (await page.$$eval('.toast-error', (t) => t.length)) throw new Error('an error message outlived the add that worked')
    const types = await page.$$eval(`.card:has(h2:text-is("${made.domain}")) tbody .badge`, (b) => b.map((x) => x.textContent))
    if (types.includes('CNAME')) throw new Error('the records include a CNAME: ' + types)
    const again = await tryAdd(made.domain)
    if (again !== `You've already added ${made.domain}.`) throw new Error('adding it again: ' + again)
    ok('domain refusals are clear; a pasted address works; records: ' + types.join(' '))
    await page.click(`.card:has(h2:text-is("${made.domain}")) button[aria-label="Remove domain"]`)
    await page.waitForSelector(`.modal h2:text-is("Remove ${made.domain}?")`, { timeout: 1000 })
    await page.click('.modal button:has-text("Remove domain")')
    await page.waitForSelector(`.card h2:text-is("${made.domain}")`, { state: 'detached', timeout: 1000 })
    made.domain = ''
    ok('removing a domain asks first')

    const expected = /\/api\/admin\/domains|Failed to load resource: the server responded with a status of (400|409)/
    const left = problems.filter((p) => !expected.test(p))
    if (left.length) throw new Error('problems during the run:\n' + left.join('\n'))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 12).join('\n'))
    process.exitCode = 1
  } finally {
    if (page) {
      await page.evaluate(async (m) => {
        if (m.group) await fetch('/api/v1/groups/' + m.group, { method: 'DELETE' })
        if (m.person) await fetch('/api/admin/users/' + m.person, { method: 'DELETE' })
        if (m.domain) await fetch('/api/admin/domains/' + m.domain, { method: 'DELETE' })
      }, made).catch(() => {})
    }
    await b.close()
  }
})()
