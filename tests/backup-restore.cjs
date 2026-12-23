// Rehearsal of backup and restore against a running development instance
// (dev/run.sh <name> <port>), without a browser:
//
//   1. signs up an organisation and makes a text document, a spreadsheet with
//      edits and a file;
//   2. runs "opensuite backup" on the instance's data while it is serving;
//   3. keeps editing the spreadsheet (the timeline a disk failure would lose);
//   4. runs "opensuite restore" into a fresh data directory and starts a
//      second server on it;
//   5. checks that sign-in, both documents and the file are back exactly as
//      they were at the backup, that what was made after it is not there, and
//      that a device copy from the lost timeline is sent the base again
//      instead of being resumed (the log epoch, server/epoch.go).
//
//   node tests/backup-restore.cjs <name> <port>
//
// OS_DEV_DIR chooses where the instance's data lives, as for dev/run.sh. The
// engine stores are not part of this check (a development machine has no
// services to stop); server/backup_test.go covers that path with stand-ins.
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const [NAME, PORT] = process.argv.slice(2)
if (!NAME || !PORT) throw new Error('usage: node tests/backup-restore.cjs <name> <port>')
const DEV = process.env.OS_DEV_DIR || path.join(os.homedir(), '.opensuite-dev')
const DATA = path.join(DEV, 'instances', NAME)
const BIN = path.join(DATA, 'opensuite')
const ROOT = path.join(__dirname, '..')
const ok = (msg) => console.log('  ok  ' + msg)
const stamp = Date.now().toString(36)
const PASSWORD = 'backup-check-' + stamp

const UPDATE = 1, SYNCED = 4, ACK = 5, BASE = 6, HELLO = 8

function readVarint(buf, pos) {
  let v = 0, mul = 1
  for (;;) {
    const b = buf[pos++]
    v += (b & 0x7f) * mul
    if (b < 0x80) return [v, pos]
    mul *= 0x80
  }
}

// site is one server and one signed-in session on it.
function site(base) {
  let cookie = ''
  const call = async (method, p, body, { raw, type } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': raw !== undefined ? type : 'application/json', Cookie: cookie, Origin: base },
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith('os_s=')) cookie = c.split(';')[0]
    const bytes = Buffer.from(await res.arrayBuffer())
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${bytes.toString().slice(0, 300)}`)
    return { bytes, headers: res.headers, json: () => JSON.parse(bytes.toString()) }
  }
  // sync opens a document's live connection and hands back its messages in
  // order: { epoch, frames: [[type, seq]...], send(bytes) -> acknowledged seq }.
  const sync = (id, query) => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + `/api/docs/${id}/sync?${query}`, { headers: { Cookie: cookie, Origin: base } })
    ws.binaryType = 'arraybuffer'
    const conn = { frames: [], epoch: 0, seq: 0, acks: [] }
    const timer = setTimeout(() => reject(new Error('sync: no answer from ' + base)), 10000)
    ws.onerror = (e) => reject(new Error('sync: ' + (e.message || 'connection failed')))
    ws.onmessage = (e) => {
      const m = new Uint8Array(e.data)
      const [n, p] = readVarint(m, 1)
      if (m[0] === HELLO) conn.epoch = readVarint(m, p + 3)[0]
      else conn.frames.push([m[0], n])
      if (m[0] === ACK) conn.acks.shift()?.(n)
      if (m[0] === SYNCED) {
        clearTimeout(timer)
        conn.seq = n
        resolve(conn)
      }
    }
    conn.send = (text) => new Promise((done) => {
      const body = Buffer.from(text)
      const frame = new Uint8Array(9 + body.length)
      frame[0] = UPDATE
      crypto.getRandomValues(frame.subarray(1, 9))
      frame.set(body, 9)
      conn.acks.push(done)
      ws.send(frame)
    })
    conn.close = () => ws.close()
  })
  return { call, sync }
}

function command(args, env) {
  const run = spawnSync(BIN, args, { env: { PATH: process.env.PATH, HOME: os.homedir(), ...env }, encoding: 'utf8' })
  return { code: run.status, out: (run.stdout || '') + (run.stderr || '') }
}

const freePort = () => new Promise((resolve) => {
  const srv = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = srv.address()
    srv.close(() => resolve(port))
  })
})

async function main() {
  assert(fs.existsSync(BIN), `no instance at ${DATA}: start it with dev/run.sh ${NAME} ${PORT}`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opensuite-backup-check-'))
  const settings = { OS_BACKUP_DIR: path.join(tmp, 'sets'), OS_BACKUP_PARTS: '', OS_BACKUP_SERVICES: 'none', OS_BACKUP_SETTINGS: path.join(tmp, 'none.env') }
  let restored = null
  try {
    // --- 1. content on the running instance
    const live = site(`http://${NAME}.localhost:${PORT}`)
    await live.call('POST', '/api/signup', { org: 'Backup check ' + stamp, name: 'Bea Backup', username: 'bea', slug: 'bk' + stamp, password: PASSWORD })
    const me = (await live.call('GET', '/api/boot')).json().user
    const words = Buffer.from('a first state of the text document ' + stamp)
    const doc = (await live.call('POST', '/api/docs', { kind: 'doc', title: 'Minutes ' + stamp, snapshot: words.toString('base64') })).json()
    const sheet = (await live.call('POST', '/api/docs', { kind: 'sheet', title: 'Budget ' + stamp })).json()
    let conn = await live.sync(sheet.id, 'epoch=')
    const epochBefore = conn.epoch
    for (const cell of ['A1=1', 'A2=2', 'A3=3']) await conn.send(cell)
    conn.close()
    const file = (await live.call('POST', '/api/files/upload?name=' + encodeURIComponent('report ' + stamp + '.txt'), undefined, { raw: 'kept by the backup ' + stamp, type: 'text/plain' })).json()
    const before = {
      doc: (await live.call('GET', `/api/docs/${doc.id}/state`)).bytes,
      sheet: (await live.call('GET', `/api/docs/${sheet.id}/state`)).bytes,
      file: (await live.call('GET', `/api/files/${file.id}/content`)).bytes,
    }
    assert(epochBefore > 0, 'the hello carries no epoch')
    ok(`signed up ${me.email}; a document, a spreadsheet at sequence 3 and a file are on the instance`)

    // --- 2. the backup, beside the running server
    const backup = command(['backup'], { ...settings, OS_DATA: DATA })
    assert.strictEqual(backup.code, 0, 'backup failed:\n' + backup.out)
    const sets = fs.readdirSync(settings.OS_BACKUP_DIR).filter((n) => /^\d{8}T\d{6}Z$/.test(n))
    assert.strictEqual(sets.length, 1, 'expected one set: ' + sets)
    const set = path.join(settings.OS_BACKUP_DIR, sets[0])
    const manifest = JSON.parse(fs.readFileSync(path.join(set, 'manifest.json'), 'utf8'))
    assert.deepStrictEqual(manifest.parts.map((p) => p.name), ['data'])
    assert(!fs.existsSync(path.join(set, 'data', 'opensuite.db-wal')), 'the live write-ahead log was copied')
    const status = JSON.parse(fs.readFileSync(path.join(DATA, 'backup.json'), 'utf8'))
    assert(status.ok && status.set === sets[0] && !status.away, 'status: ' + JSON.stringify(status))
    ok(`backup wrote set ${sets[0]} (${manifest.parts[0].files} files, ${manifest.parts[0].bytes} bytes) while the server was running`)

    // --- 3. the timeline that will be lost
    conn = await live.sync(sheet.id, `since=3&epoch=${epochBefore}`)
    assert.deepStrictEqual(conn.frames, [[SYNCED, 3]], 'a copy on the same timeline must be resumed, got ' + JSON.stringify(conn.frames))
    for (const cell of ['B1=lost', 'B2=lost']) await conn.send(cell)
    conn.close()
    const lost = (await live.call('POST', '/api/files/upload?name=after.txt', undefined, { raw: 'made after the backup', type: 'text/plain' })).json()
    ok('the instance went on: spreadsheet at sequence 5, one more file')

    // --- 4. restore into a fresh data directory, and a server on it
    const fresh = path.join(tmp, 'restored')
    const asked = command(['restore', '--from', set], { ...settings, OS_DATA: fresh })
    assert(asked.code === 2 && !fs.existsSync(fresh), 'restore without --yes must only describe: ' + asked.out)
    const restore = command(['restore', '--from', 'latest', '--yes'], { ...settings, OS_DATA: fresh })
    assert.strictEqual(restore.code, 0, 'restore failed:\n' + restore.out)
    ok('restore put the set into a fresh data directory')

    const port = await freePort()
    const base = `http://${NAME}.localhost:${port}`
    let log = ''
    restored = spawn(BIN, [], {
      env: {
        PATH: process.env.PATH, HOME: os.homedir(),
        OS_DOMAIN: `${NAME}.localhost:${port}`, OS_LISTEN: `127.0.0.1:${port}`, OS_DATA: fresh, OS_WEB: path.join(ROOT, 'web', 'dist'),
        OS_MAIL_DOMAIN: `${NAME}.dev.test`, OS_ORG_DOMAIN_SUFFIX: `${NAME}.dev.test`, OS_MAIL_HOST: 'localhost', OS_SIGNUP: 'open',
        // The development secret lives in the data directory, so it came back with it.
        OS_SECRET: fs.readFileSync(path.join(fresh, 'secret'), 'utf8').trim(),
      },
    })
    restored.stderr.on('data', (d) => (log += d))
    for (let i = 0; ; i++) {
      if (await fetch(base + '/api/boot').then((r) => r.ok, () => false)) break
      assert(i < 100 && restored.exitCode === null, 'the restored server did not start:\n' + log)
      await new Promise((r) => setTimeout(r, 100))
    }
    ok('a server started on the restored data')

    // --- 5. what came back
    const back = site(base)
    await back.call('POST', '/api/login', { email: me.email, password: PASSWORD })
    assert.strictEqual((await back.call('GET', '/api/boot')).json().user.id, me.id)
    ok('sign-in works with the same address and password')
    const docs = (await back.call('GET', '/api/docs')).json()
    assert.deepStrictEqual(docs.map((d) => d.title).sort(), ['Budget ' + stamp, 'Minutes ' + stamp])
    assert((await back.call('GET', `/api/docs/${doc.id}/state`)).bytes.equals(before.doc), 'the text document differs')
    const state = await back.call('GET', `/api/docs/${sheet.id}/state`)
    assert(state.bytes.equals(before.sheet), 'the spreadsheet is not as it was at the backup')
    ok('both documents are byte for byte what they were at the backup (the spreadsheet at sequence 3, without the two later edits)')
    assert((await back.call('GET', `/api/files/${file.id}/content`)).bytes.equals(before.file), 'the file differs')
    const files = (await back.call('GET', '/api/files')).json().nodes.map((n) => n.id)
    assert(files.includes(file.id) && !files.includes(lost.id), 'files after the restore: ' + files)
    ok('the file is back; the one made after the backup is not')

    conn = await back.sync(sheet.id, 'epoch=')
    const epochAfter = conn.epoch
    assert(epochAfter > 0 && epochAfter !== epochBefore, `the epoch did not change: ${epochBefore} -> ${epochAfter}`)
    assert.strictEqual(Number(state.headers.get('X-Log-Epoch')), epochAfter)
    // The restored log grows past where the lost one ended.
    for (const cell of ['C1=new', 'C2=new', 'C3=new']) await conn.send(cell)
    conn.close()
    conn = await back.sync(sheet.id, `since=5&epoch=${epochBefore}`)
    assert.deepStrictEqual(conn.frames.map((f) => f[0]), [BASE, UPDATE, UPDATE, UPDATE, UPDATE, UPDATE, UPDATE, SYNCED], 'a copy from the lost timeline was resumed: ' + JSON.stringify(conn.frames))
    conn.close()
    conn = await back.sync(sheet.id, `since=5&epoch=${epochAfter}`)
    assert.deepStrictEqual(conn.frames, [[UPDATE, 6], [SYNCED, 6]], 'a copy on the new timeline: ' + JSON.stringify(conn.frames))
    conn.close()
    ok(`the log epoch changed (${epochBefore} -> ${epochAfter}): a device copy at sequence 5 of the lost timeline gets the base and the whole log, a copy on the new timeline only what it lacks`)
    console.log('backup and restore: all checks passed')
  } finally {
    restored?.kill()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
