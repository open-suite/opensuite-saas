// Mail drafts on a phone with a bad connection: slow, flaky, dropped, and the
// app closed before it comes back. Nothing typed is lost, no draft is doubled,
// nothing is sent twice, attachments survive, and losing the connection says
// so once. Every check runs even when one before it failed, so one run shows
// all that is wrong. Mail goes only to the signed-in person; everything it
// makes is removed again.
//
// The tabs have a phone's size and touch, but no on-screen keyboard. One check
// makes the tab as low as a keyboard leaves it; what Android does with a real
// one is checked by hand (AGENTS.md).
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-drafts-offline.cjs [words of a check's name]
//
// OS_E2E_PART=1/3 runs every third check, so three runs side by side do all.
const { connect, login, BASE } = require('./browser.cjs')

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const only = process.argv.slice(2).join(' ')
const [part, parts] = (process.env.OS_E2E_PART || '1/1').split('/').map(Number)

;(async () => {
  const b = await connect()
  const run = Date.now().toString(36) + part
  const failed = []
  let n = 0
  let first = null

  const phone = async (beside) => {
    // A busy computer can take longer to make a tab than b.open waits.
    const size = { width: 412, height: 915, beside }
    const page = await b.open(size).catch(() => b.open(size))
    page.setDefaultTimeout(12000)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await page.addInitScript(() => {
      // Every message shown, also one gone again before a check looks.
      window.said = []
      new MutationObserver((ms) => {
        for (const m of ms) for (const el of m.addedNodes) if (el.classList?.contains('toast')) window.said.push(el.textContent)
      }).observe(document, { childList: true, subtree: true })
    })
    return page
  }

  // The other device: signed in on its own, and how the server is asked.
  const other = await phone()
  await login(other, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
  const jmap = (calls) => other.evaluate((calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses.map((x) => x[1])), calls)
  const me = await other.evaluate(() => fetch('/api/boot').then((r) => r.json()).then((x) => x.mail.address))
  const [{ list: boxes }] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
  const box = (role) => boxes.find((m) => m.role === role).id
  // onServer: the messages of a folder with this subject, with text and files.
  const onServer = async (role, subject) => {
    const [, g] = await jmap([
      ['Email/query', { filter: { inMailbox: box(role) }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 60 }, 'q'],
      ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['id', 'threadId', 'subject', 'textBody', 'bodyValues', 'attachments'], fetchTextBodyValues: true }, 'g'],
    ])
    return g.list.filter((e) => e.subject === subject).map((e) => ({ id: e.id, threadId: e.threadId, text: Object.values(e.bodyValues).map((v) => v.value).join('\n'), files: (e.attachments || []).map((a) => a.name).sort() }))
  }
  // until waits for what ask resolves to, to be as test wants it, and then
  // makes sure it stays so (a second copy comes late).
  const until = async (what, ask, test, { ms = 15000, stays = 1500 } = {}) => {
    const end = Date.now() + ms
    let got
    for (;;) {
      got = await ask()
      if (test(got)) break
      if (Date.now() > end) throw new Error(`${what}: ${JSON.stringify(got)}`)
      await wait(300)
    }
    await wait(stays)
    got = await ask()
    if (!test(got)) throw new Error(`${what}, a moment later: ${JSON.stringify(got)}`)
    return got
  }
  const oneDraft = (subject, text, files = [], opts) => until(`Drafts on the server should have "${text}" once with [${files}]`, () => onServer('drafts', subject), (l) => l.length === 1 && l[0].text.includes(text) && l[0].files.join() === files.join(), opts)

  const open = async (beside) => {
    const page = await phone(beside)
    await page.goto(BASE + '/mail')
    await page.waitForSelector('.mail-narrow')
    return page
  }
  const write = async (page, subject, text) => {
    await page.click('.mail-narrow button:has-text("Compose")')
    await page.waitForSelector('.compose-body')
    await page.fill('#c-to', me)
    await page.fill('#c-subj', subject)
    await type(page, text)
  }
  const type = async (page, text) => {
    await page.click('.compose-body')
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.insertText(text)
  }
  const close = async (page) => {
    await page.click('.compose header [aria-label="Save and close"]')
    await page.waitForSelector('.compose', { state: 'detached' })
  }
  const toDrafts = async (page) => {
    await page.click('.mail-picker-btn')
    await page.click('.mail-sheet-folders .folder:has-text("Drafts")')
    await page.waitForSelector('.mail-sheet', { state: 'detached' })
  }
  const row = (subject) => `.mail-list .mrow:has-text("${subject}")`
  const reopen = async (page, subject, text) => {
    await page.click(row(subject))
    await page.waitForSelector('.compose-body', { timeout: 6000 }).catch(() => { throw new Error('the draft does not open') })
    const got = await page.innerText('.compose-body')
    if (!got.includes(text)) throw new Error(`the draft opens with "${got}" and not "${text}"`)
  }
  const said = (page) => page.evaluate(() => window.said)
  // A tab of the same sign-in still closing makes this fail; then again.
  const offline = async (page, off) => {
    for (let i = 0; ; i++) {
      try {
        return await page.context().setOffline(off)
      } catch (e) {
        if (i === 5) throw e
        await wait(300)
      }
    }
  }
  // onDevice: the device's copy of the mail has this message, text and all.
  const onDevice = (page, subject) => page.evaluate((subject) => new Promise((done) => {
    const open = indexedDB.open('opensuite', 1)
    open.onsuccess = () => {
      const get = open.result.transaction('kv').objectStore('kv').get('mail')
      get.onsuccess = () => {
        open.result.close()
        done(Object.values(get.result?.emails || {}).some((e) => e.subject === subject && e.bodyValues))
      }
    }
  }), subject)
  const FILES = [1, 2, 3, 4].map((i) => ({ name: `menu-${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`file ${i} `.repeat(200)) }))
  const names = FILES.map((f) => f.name)
  const attach = (page, files) => page.setInputFiles('.compose input[type=file]', files)
  // saves runs fn on each save of a draft the page asks for (1, 2, …).
  const saves = async (page, fn) => {
    let i = 0
    await page.route('**/api/mail/jmap*', async (route) => {
      const body = route.request().postData() || ''
      if (!body.includes('"Email/set"') || !body.includes('"create":{"d"')) return route.continue()
      await fn(route, ++i)
    })
  }

  const check = async (name, fn) => {
    if (only && !name.includes(only)) return
    if (n++ % parts !== part - 1) return
    const subject = `Draft ${run}-${n}`
    let page
    try {
      page = await open(first)
      await fn(page, subject)
      console.log('  ok  ' + name)
    } catch (e) {
      failed.push(name)
      console.log(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 6).join('\n      ')}`)
    } finally {
      if (page) {
        await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
        await offline(first, false).catch(() => {})
      }
      for (const p of b.pages) if (p !== first && p !== other && !p.isClosed()) await p.close().catch(() => {})
    }
  }

  try {
    first = await phone()
    await login(first, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    await first.goto(BASE + '/mail')
    await first.waitForSelector('.mail-narrow')
    await first.waitForTimeout(3000) // the app and the mail are on the device
    await first.goto(BASE + '/api/health')

    await check('written offline and closed, a draft is in Drafts and opens', async (page, s) => {
      await offline(page, true)
      await write(page, s, 'Typed with no connection.')
      await close(page)
      await toDrafts(page)
      await wait(1500)
      await reopen(page, s, 'Typed with no connection.')
      await type(page, ' And more.')
      await close(page)
      await offline(page, false)
      await oneDraft(s, 'Typed with no connection. And more.')
    })

    await check('written offline, it outlives the app being closed and is saved once back', async (page, s) => {
      await offline(page, true)
      await write(page, s, 'Kept on the phone.')
      await close(page)
      await wait(1000)
      await page.close()
      const again = await open(first)
      await offline(again, true)
      await toDrafts(again)
      await reopen(again, s, 'Kept on the phone.')
      await close(again)
      await offline(again, false)
      await oneDraft(s, 'Kept on the phone.')
    })

    await check('the app killed while typing offline keeps the text', async (page, s) => {
      await offline(page, true)
      await write(page, s, 'Killed in the middle')
      await wait(1000)
      await page.close()
      await offline(first, false)
      const again = await open(first)
      await toDrafts(again)
      await again.waitForSelector(row(s))
      await reopen(again, s, 'Killed in the middle')
      await close(again)
      await oneDraft(s, 'Killed in the middle')
    })

    await check('the app opened again while the old tab is still closing takes up its draft', async (page, s) => {
      await offline(page, true)
      await write(page, s, 'In the old tab')
      await wait(1000)
      const again = await open(first)
      await toDrafts(again)
      await wait(3000) // it has started, and the old tab still has the draft
      await page.close()
      await again.waitForSelector(row(s))
      await reopen(again, s, 'In the old tab')
      await offline(again, false)
      await close(again)
      await oneDraft(s, 'In the old tab')
    })

    await check('left open, a draft saves by itself when the connection is back', async (page, s) => {
      await offline(page, true)
      await write(page, s, 'Still open.')
      await wait(3500)
      await offline(page, false)
      await oneDraft(s, 'Still open.')
    })

    await check('reopened while its first save is on its way, it stays one draft', async (page, s) => {
      await saves(page, async (route, i) => {
        if (i === 1) await wait(6000)
        await route.continue()
      })
      await write(page, s, 'First words.')
      await close(page)
      await toDrafts(page)
      await reopen(page, s, 'First words.')
      await type(page, ' Second words.')
      await close(page)
      await oneDraft(s, 'First words. Second words.')
    })

    await check('reopened after its save failed, it has its text', async (page, s) => {
      await saves(page, (route, i) => (i === 1 ? route.abort('connectionreset') : route.continue()))
      await write(page, s, 'The save broke.')
      await close(page)
      await toDrafts(page)
      await wait(1500)
      await reopen(page, s, 'The save broke.')
      await type(page, ' Edited.')
      await close(page)
      await oneDraft(s, 'The save broke. Edited.')
    })

    await check('a save the server made but could not answer makes no second draft', async (page, s) => {
      await saves(page, async (route, i) => {
        if (i > 1) return route.continue()
        await route.fetch()
        await route.abort('connectionreset')
      })
      await write(page, s, 'Saved unheard.')
      await wait(3500)
      await type(page, ' Then more.')
      await close(page)
      await oneDraft(s, 'Saved unheard. Then more.')
    })

    await check('a draft from another device opens with the connection gone', async (page, s) => {
      await other.goto(BASE + '/mail')
      await write(other, s, 'From the laptop.')
      await close(other)
      await oneDraft(s, 'From the laptop.')
      await toDrafts(page)
      await page.waitForSelector(row(s))
      await until('the draft should come to the device by itself', () => onDevice(page, s), Boolean, { stays: 0 })
      await offline(page, true)
      await reopen(page, s, 'From the laptop.')
      await type(page, ' On the phone.')
      await close(page)
      await offline(page, false)
      await oneDraft(s, 'From the laptop. On the phone.')
    })

    await check('edited on another device meanwhile, the newer text is what opens', async (page, s) => {
      await write(page, s, 'Phone text.')
      await close(page)
      await oneDraft(s, 'Phone text.')
      await wait(1500)
      await page.goto(BASE + '/api/health') // the app is not running
      await other.goto(BASE + '/mail')
      await toDrafts(other)
      await reopen(other, s, 'Phone text.')
      await type(other, ' Laptop text.')
      await close(other)
      await oneDraft(s, 'Phone text. Laptop text.')
      // The phone shows its old copy until the lists are back.
      await page.route('**/api/mail/jmap*', async (route) => {
        if (route.request().postData()?.includes('"Email/query"')) await wait(5000)
        await route.continue().catch(() => {})
      })
      await page.goto(BASE + '/mail')
      await page.waitForSelector('.mail-narrow')
      await toDrafts(page)
      await page.click(row(s))
      await page.waitForSelector('.compose-body')
      await page.waitForFunction(() => document.querySelector('.compose-body')?.innerText.includes('Laptop text.'), null, { timeout: 8000, polling: 200 }).catch(() => { throw new Error('the old text stays on screen') })
      await type(page, ' Phone again.')
      await close(page)
      await oneDraft(s, 'Phone text. Laptop text. Phone again.')
    })

    await check('four attachments with no connection: said once, kept, sent up once back', async (page, s) => {
      await write(page, s, 'With four files.')
      await wait(500)
      await offline(page, true)
      await attach(page, FILES)
      await wait(2500)
      const told = (await said(page)).filter((t) => /offline/i.test(t))
      const chips = await page.$$eval('.compose .att', (l) => l.length)
      if (told.length > 1) throw new Error(`it says so ${told.length} times, and ${chips} attachments are left`)
      if (chips !== 4) throw new Error(`${chips} of 4 attachments are left`)
      await offline(page, false)
      await oneDraft(s, 'With four files.', names)
    })

    await check('the connection drops during four uploads: said once, and they go up by themselves', async (page, s) => {
      let broken = true
      await page.route('**/api/mail/upload*', async (route) => {
        await wait(800)
        await (broken ? route.abort('connectionreset') : route.continue())
      })
      await write(page, s, 'Cut off.')
      await attach(page, FILES)
      await wait(2500)
      const told = (await said(page)).filter((t) => /offline|connection/i.test(t))
      if (told.length > 1) throw new Error(`it says so ${told.length} times`)
      if (await page.$$eval('.compose .att', (l) => l.length) !== 4) throw new Error('attachments are gone')
      await page.waitForSelector('.compose .att button:has-text("Retry")')
      broken = false
      await oneDraft(s, 'Cut off.', names, { ms: 30000 }) // tried again every 15 s at the slowest
    })

    await check('attachments added offline outlive the app being closed', async (page, s) => {
      await offline(page, true)
      await write(page, s, 'Files and no line.')
      await attach(page, FILES.slice(0, 2))
      await wait(1000)
      await close(page)
      await wait(1000)
      await page.close()
      const again = await open(first)
      await offline(again, false)
      await oneDraft(s, 'Files and no line.', names.slice(0, 2))
    })

    await check('closed while an attachment is going up, and reopened: one draft, with it', async (page, s) => {
      await page.route('**/api/mail/upload*', async (route) => {
        await wait(5000)
        await route.continue()
      })
      await write(page, s, 'Slow file.')
      await attach(page, FILES.slice(0, 1))
      await close(page)
      await toDrafts(page)
      await wait(1500)
      await reopen(page, s, 'Slow file.')
      await type(page, ' Edited.')
      await wait(7000)
      await close(page)
      await oneDraft(s, 'Slow file. Edited.', names.slice(0, 1))
    })

    await check('with Cc, Bcc and four attachments, Send is in what a keyboard leaves of the screen', async (page, s) => {
      await write(page, s, 'Much above Send. '.repeat(40))
      await page.click('.compose .line > button')
      await attach(page, FILES.map((f, i) => ({ ...f, name: `supplier-invoice-december-${i}.txt` })))
      await page.waitForFunction(() => document.querySelectorAll('.compose .att').length === 4)
      // Upright, on its side with and without the keyboard, and a tablet.
      for (const [width, height] of [[412, 508], [412, 460], [412, 200], [856, 295], [856, 58], [1180, 420]]) {
        await page.setViewportSize({ width, height })
        for (const end of ['.compose header', '.compose .att:last-child']) {
          await page.evaluate((end) => document.querySelector(end).scrollIntoView(), end)
          await wait(200)
          const got = await page.evaluate(() => {
            const send = document.querySelector('.compose footer .btn-primary')
            const r = send.getBoundingClientRect()
            return { top: r.top, bottom: r.bottom, hit: send.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 3)) }
          })
          if (got.top < 0 || got.bottom > height || !got.hit) throw new Error(`Send is out of reach at ${width}x${height}: ${JSON.stringify(got)}`)
        }
      }
      await close(page)
    })

    const sentOnce = async (s, files = []) => {
      await until('it should have arrived once', () => onServer('inbox', s), (l) => l.length === 1 && l[0].files.join() === files.join(), { ms: 45000 })
      await until('Sent should have it once', () => onServer('sent', s), (l) => l.length === 1)
      await until('Drafts should be rid of it', () => onServer('drafts', s), (l) => !l.length)
    }
    const send = async (page) => {
      await page.click('.compose footer .btn-primary')
      await page.waitForSelector('.compose', { state: 'detached' })
    }

    await check('a send the server refuses is a draft again, whole, and can be sent', async (page, s) => {
      await write(page, s, 'Refused at first.')
      await attach(page, FILES.slice(0, 1))
      await oneDraft(s, 'Refused at first.', names.slice(0, 1))
      let no = true
      await page.route('**/api/mail/jmap*', (route) => {
        if (!no || !(route.request().postData() || '').includes('EmailSubmission/set')) return route.continue()
        no = false
        return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"Not this time."}' })
      })
      await page.click('.compose footer .btn-primary')
      await page.waitForFunction(() => window.said.some((t) => t.includes('Not this time.')))
      await page.waitForSelector('.compose-body')
      await oneDraft(s, 'Refused at first.', names.slice(0, 1))
      await page.click('.compose footer .btn-primary')
      await sentOnce(s, names.slice(0, 1))
    })

    await check('From changed with no connection and back: one draft, with the text', async (page, s) => {
      await write(page, s, 'Whose is it?')
      const other = await page.evaluate(() => [...(document.querySelector('#c-from')?.options || [])].map((o) => o.value))
      if (other.length < 2) return console.log('      (not checked: needs a group the person is in)')
      await oneDraft(s, 'Whose is it?')
      await offline(page, true)
      await page.selectOption('#c-from', other[1])
      await type(page, ' The group’s.')
      await wait(600)
      await offline(page, false)
      await until('the draft should leave the own mailbox', () => onServer('drafts', s), (l) => l.length === 0)
      await page.selectOption('#c-from', other[0])
      await oneDraft(s, 'The group’s.')
      await close(page)
      await oneDraft(s, 'The group’s.')
    })

    await check('sent offline and the app closed, it goes once, when back', async (page, s) => {
      await write(page, s, 'Goes later.')
      await attach(page, FILES.slice(0, 1))
      await oneDraft(s, 'Goes later.', names.slice(0, 1))
      await offline(page, true)
      await send(page)
      await wait(1000)
      await page.close()
      const again = await open(first)
      await offline(again, false)
      await sentOnce(s, names.slice(0, 1))
    })

    await check('a send the server made but could not answer goes once', async (page, s) => {
      let lost = 0
      await page.route('**/api/mail/jmap*', async (route) => {
        if (lost || !route.request().postData()?.includes('"EmailSubmission/set"')) return route.continue()
        lost++
        await route.fetch()
        await route.abort('connectionreset')
      })
      await write(page, s, 'Sent unheard.')
      await send(page)
      await sentOnce(s)
    })

    await check('sent while a save hangs and the app closed, it is not lost', async (page, s) => {
      await saves(page, () => {}) // the line is up, and nothing comes back
      await write(page, s, 'Stuck behind a save.')
      await wait(3000)
      await send(page)
      await wait(1000)
      await page.close()
      await open(first)
      await sentOnce(s)
    })

    await check('a draft discarded offline does not come back', async (page, s) => {
      await write(page, s, 'Throw away.')
      await oneDraft(s, 'Throw away.')
      await offline(page, true)
      await page.click('.compose footer [aria-label="Discard"]')
      await page.waitForSelector('.compose', { state: 'detached' })
      await wait(1000)
      await page.close()
      const again = await open(first)
      await offline(again, false)
      await until('the draft should be gone', () => onServer('drafts', s), (l) => !l.length)
    })
  } catch (e) {
    failed.push('setting up')
    console.log('FAIL  ' + e.message.split('\n')[0])
  } finally {
    await offline(other, false).catch(() => {})
    for (const role of ['drafts', 'inbox', 'sent']) {
      const [q] = await jmap([['Email/query', { filter: { inMailbox: box(role) }, limit: 200 }, 'q']]).catch(() => [{}])
      const [g] = q.ids?.length ? await jmap([['Email/get', { ids: q.ids, properties: ['subject'] }, 'g']]) : [{ list: [] }]
      const ids = g.list.filter((e) => e.subject?.startsWith(`Draft ${run}-`)).map((e) => e.id)
      if (ids.length) await jmap([['Email/set', { destroy: ids }, '0']]).catch(() => {})
    }
    await b.close()
    console.log(failed.length ? `FAILED: ${failed.length}` : 'all good')
    process.exitCode = failed.length ? 1 : 0
  }
})()
