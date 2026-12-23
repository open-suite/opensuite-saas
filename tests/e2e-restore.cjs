// What a browser does after the server is restored from a backup (issue #51):
// a spreadsheet's copy on the device, made on the timeline that was lost,
// must be dropped and not resumed against the restored log.
//
// The check owns the server: it starts a development instance (built by
// dev/run.sh <name> <port>, and not running), and in a background tab
//
//   1. makes a spreadsheet and types three cells; a backup is taken;
//   2. types two more cells (the lost timeline), then, with the server
//      stopped, one that is never confirmed; the tab is closed, so all of it
//      is in the device copy;
//   3. the backup is restored over the instance's data and the server started
//      again; a second browser (no device copy) types three new cells, so the
//      restored log passes the sequence number the first device holds;
//   4. the first browser opens the spreadsheet again. It must show the three
//      cells from before the backup and the three new ones, and none of the
//      lost timeline's.
//
//   PLAYWRIGHT_CORE=.../playwright-core node tests/e2e-restore.cjs <name> <port>
//
// It leaves the instance on the restored data.
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const [NAME, PORT] = process.argv.slice(2)
if (!NAME || !PORT) throw new Error('usage: node tests/e2e-restore.cjs <name> <port>')
const BASE = (process.env.OS_BASE = `http://${NAME}.localhost:${PORT}`)
const { connect, login } = require('./browser.cjs')
const DEV = process.env.OS_DEV_DIR || path.join(os.homedir(), '.opensuite-dev')
const DATA = path.join(DEV, 'instances', NAME)
const BIN = path.join(DATA, 'opensuite')
const ROOT = path.join(__dirname, '..')
const ok = (msg) => console.log('  ok  ' + msg)
const stamp = Date.now().toString(36)
const PASSWORD = 'restore-check-' + stamp
const cell = (col, row) => ({ x: 46 + 90 * col - 45, y: 24 + 25 * row - 12 }) // centre of a default-size cell

let server = null
async function start() {
  server = spawn(BIN, [], {
    stdio: 'ignore',
    env: {
      PATH: process.env.PATH, HOME: os.homedir(),
      OS_DOMAIN: `${NAME}.localhost:${PORT}`, OS_LISTEN: `127.0.0.1:${PORT}`, OS_DATA: DATA, OS_WEB: path.join(ROOT, 'web', 'dist'),
      OS_MAIL_DOMAIN: `${NAME}.dev.test`, OS_ORG_DOMAIN_SUFFIX: `${NAME}.dev.test`, OS_MAIL_HOST: 'localhost', OS_SIGNUP: 'open',
      OS_SECRET: fs.readFileSync(path.join(DATA, 'secret'), 'utf8').trim(),
    },
  })
  for (let i = 0; ; i++) {
    if (await fetch(BASE + '/api/boot').then((r) => r.ok, () => false)) return
    assert(i < 100 && server.exitCode === null, 'the server did not start (is another one on this port?)')
    await new Promise((r) => setTimeout(r, 100))
  }
}

const stop = () => new Promise((done) => {
  server.once('exit', done)
  server.kill()
})

let cookie = ''
async function call(method, p, body) {
  const res = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE }, body: body && JSON.stringify(body) })
  for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith('os_s=')) cookie = c.split(';')[0]
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status}`)
  return res
}

// seqOf is the sequence number the server's log of a document has reached,
// and the epoch it is counted on.
async function seqOf(id) {
  const res = await call('GET', `/api/docs/${id}/state`)
  const buf = new Uint8Array(await res.arrayBuffer())
  const varint = (pos) => {
    let v = 0, mul = 1
    for (;;) {
      const b = buf[pos++]
      v += (b & 0x7f) * mul
      if (b < 0x80) return [v, pos]
      mul *= 0x80
    }
  }
  let seq = 0
  for (let pos = 0; pos < buf.length; ) {
    const [len, at] = varint(pos)
    seq = varint(at + 1)[0]
    pos = at + len
  }
  return { seq, epoch: Number(res.headers.get('X-Log-Epoch')) }
}

async function reach(id, seq) {
  for (let i = 0; i < 100; i++) {
    const now = await seqOf(id)
    if (now.seq >= seq) return now
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`the server never reached sequence ${seq}`)
}

async function type(page, col, values) {
  await page.click('.grid-scroll', { position: cell(col, 1) })
  for (const v of values) {
    await page.keyboard.type(v)
    await page.keyboard.press('Enter')
  }
}

async function shows(page, col, row, want) {
  await page.click('.grid-scroll', { position: cell(col, row) })
  await page.waitForFunction((v) => document.querySelector('.formula-bar input')?.value === v, want, { timeout: 8000 }).catch(async () => {
    throw new Error(`cell ${'ABCDE'[col - 1]}${row} shows ${JSON.stringify(await page.inputValue('.formula-bar input'))}, want ${JSON.stringify(want)}`)
  })
}

// deviceCopy reads what the app keeps of a spreadsheet on this device.
const deviceCopy = (page, id) => page.evaluate((id) => new Promise((resolve, reject) => {
  const open = indexedDB.open('opensuite', 1)
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const store = open.result.transaction('kv').objectStore('kv')
    const copy = store.get('sheet:' + id)
    const pending = store.get('sheet-pending:' + id)
    pending.onsuccess = () => resolve({ seq: copy.result?.seq, epoch: copy.result?.epoch, pending: pending.result?.length || 0 })
  }
}), id)

function command(args) {
  const settings = { OS_DATA: DATA, OS_BACKUP_DIR: path.join(DATA + '-sets'), OS_BACKUP_PARTS: '', OS_BACKUP_SERVICES: 'none', OS_BACKUP_SETTINGS: path.join(DATA + '-sets', 'none.env') }
  const run = spawnSync(BIN, args, { env: { PATH: process.env.PATH, HOME: os.homedir(), ...settings }, encoding: 'utf8' })
  assert.strictEqual(run.status, 0, `opensuite ${args.join(' ')} failed:\n${run.stderr}`)
}

;(async () => {
  assert(fs.existsSync(BIN), `no instance at ${DATA}: build it with dev/run.sh ${NAME} ${PORT}, then stop it`)
  const b = await connect()
  try {
    await start()
    await call('POST', '/api/signup', { org: 'Restore check ' + stamp, name: 'Rae Restore', username: 'rae', slug: 'rs' + stamp, password: PASSWORD })
    const me = (await (await call('GET', '/api/boot')).json()).user

    // --- 1. a spreadsheet, three cells, a backup
    const A = await b.open()
    await login(A, me.email, PASSWORD)
    await A.goto(BASE + '/files')
    await A.click('.page-head button:has-text("New")')
    await A.click('.menu >> text=New spreadsheet')
    await A.waitForSelector('.toolbar .select')
    const id = A.url().split('/').pop()
    await type(A, 1, ['kept1', 'kept2', 'kept3'])
    const atBackup = await reach(id, 3)
    command(['backup'])
    ok(`a spreadsheet with three cells (sequence ${atBackup.seq}) is in a backup`)

    // --- 2. the lost timeline, and an edit no server ever confirmed
    await type(A, 2, ['lost1', 'lost2'])
    const lost = await reach(id, atBackup.seq + 2)
    // The device writes its copy a moment after the last confirmed edit.
    for (let i = 0; (await deviceCopy(A, id)).seq !== lost.seq; i++) {
      assert(i < 100, 'the device never kept its copy: ' + JSON.stringify(await deviceCopy(A, id)))
      await A.waitForTimeout(200)
    }
    await stop()
    await type(A, 3, ['unsent'])
    await A.waitForTimeout(1500)
    await A.goto('about:blank')
    ok(`two more cells reached the server (sequence ${lost.seq}), one was typed with the server down, and the tab is closed`)

    // --- 3. restore, and a second device takes the log past that sequence
    command(['restore', '--from', 'latest', '--yes'])
    await start()
    const after = await seqOf(id)
    assert(after.seq === atBackup.seq && after.epoch !== atBackup.epoch, `after the restore: ${JSON.stringify(after)}, before: ${JSON.stringify(atBackup)}`)
    const B = await b.open()
    await login(B, me.email, PASSWORD)
    await B.goto(`${BASE}/s/${id}`)
    await B.waitForSelector('.toolbar .select')
    await shows(B, 1, 3, 'kept3')
    await shows(B, 2, 1, '')
    await type(B, 4, ['new1', 'new2', 'new3'])
    const now = await reach(id, lost.seq + 1)
    ok(`the server is restored (sequence ${after.seq}, a new epoch) and another device has taken it to sequence ${now.seq}`)

    // --- 4. the first device comes back with its copy from the lost timeline
    await A.goto(BASE + '/files')
    await A.waitForSelector('.rail')
    const held = await deviceCopy(A, id)
    assert(held.seq === lost.seq && held.epoch === atBackup.epoch && held.pending === 1, 'the device copy before reopening: ' + JSON.stringify(held))
    ok(`the first device holds sequence ${held.seq} of epoch ${held.epoch} and one unconfirmed edit`)
    await A.goto(`${BASE}/s/${id}`)
    await A.waitForSelector('.toolbar .select')
    await shows(A, 4, 3, 'new3')
    await shows(A, 4, 1, 'new1')
    await shows(A, 1, 1, 'kept1')
    await shows(A, 1, 3, 'kept3')
    await shows(A, 2, 1, '')
    await shows(A, 2, 2, '')
    await shows(A, 3, 1, '')
    ok('reopened, it shows the restored spreadsheet with the new cells and nothing of the lost timeline')
    let kept = await deviceCopy(A, id)
    for (let i = 0; kept.epoch !== after.epoch && i < 100; i++) {
      await A.waitForTimeout(200)
      kept = await deviceCopy(A, id)
    }
    assert(kept.seq === now.seq && kept.epoch === after.epoch && kept.pending === 0, 'the device copy afterwards: ' + JSON.stringify(kept))
    assert.strictEqual((await seqOf(id)).seq, now.seq, 'the lost timeline wrote to the restored log')
    ok(`its copy is now sequence ${kept.seq} of the new epoch, and it sent nothing from the lost timeline`)
    // The edit no server confirmed is not thrown away: the person's version
    // is saved as a spreadsheet of its own.
    let mine
    for (let i = 0; !mine && i < 50; i++) {
      mine = (await (await call('GET', '/api/docs')).json()).find((d) => d.title.endsWith('(my unsaved changes)'))
      if (!mine) await A.waitForTimeout(200)
    }
    assert(mine, 'the unconfirmed edit was not kept as a spreadsheet of its own')
    ok(`the unconfirmed edit is kept as "${mine.title}"`)
    console.log('restore in the browser: all checks passed')
  } finally {
    await b.close()
    if (server?.exitCode === null) await stop()
    // What the restore moved aside, and the sets: this check's own.
    for (const n of fs.readdirSync(path.dirname(DATA))) {
      if (n.startsWith(NAME + '.before-restore-') || n === NAME + '-sets') fs.rmSync(path.join(path.dirname(DATA), n), { recursive: true, force: true })
    }
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
