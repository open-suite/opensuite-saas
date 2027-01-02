// A tiny key-value store on IndexedDB for the device-side copies of mail,
// chat and spreadsheets.
let dbp

function open() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('opensuite', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('kv')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }
  return dbp
}

function run(mode, fn) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction('kv', mode)
        const req = fn(tx.objectStore('kv'))
        tx.oncomplete = () => resolve(req?.result)
        tx.onerror = () => reject(tx.error)
      }),
  )
}

export const kvGet = (key) => run('readonly', (s) => s.get(key)).catch(() => undefined)
export const kvSet = (key, value) => run('readwrite', (s) => s.put(value, key)).catch(() => {})
// kvKeys lists the keys that start with prefix.
export const kvKeys = (prefix) => run('readonly', (s) => s.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'))).catch(() => [])
export const kvDel = (key) => run('readwrite', (s) => s.delete(key)).catch(() => {})

// --- the drive's copy --------------------------------------------------------
//
// One record per folder, file and document, so a change writes what changed
// and not the whole drive. It is a database of its own: more stores in the
// one above would need a new version of it, which waits for every tab still
// open on the old one.
const driveStores = ['nodes', 'docs', 'meta']
let drivep

// driveTx runs fn in one transaction over the copy. fn may return a function;
// the promise resolves to its result once the transaction is through.
function driveTx(mode, fn) {
  drivep ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('opensuite-drive', 1)
    req.onupgradeneeded = () => driveStores.forEach((s) => req.result.createObjectStore(s))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return drivep.then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(driveStores, mode)
        const result = fn(tx)
        tx.oncomplete = () => resolve(result?.())
        tx.onerror = tx.onabort = () => reject(tx.error)
      }),
  )
}

// driveRead returns the copy: { meta, nodes, docs }.
export const driveRead = () =>
  driveTx('readonly', (tx) => {
    const [meta, nodes, docs] = [tx.objectStore('meta').get('state'), tx.objectStore('nodes').getAll(), tx.objectStore('docs').getAll()]
    return () => ({ meta: meta.result, nodes: nodes.result, docs: docs.result })
  })

// driveWrite stores what changed and the state it belongs to (the server's
// version among it) in one transaction: put is { nodes, docs } of items to
// write, del the same of ids to remove. A large change is written in parts,
// so the screen is not held up while it goes in.
export const driveWrite = ({ put, del, meta }) =>
  driveTx('readwrite', (tx) => {
    const ops = []
    for (const s of ['nodes', 'docs']) {
      const store = tx.objectStore(s)
      for (const item of put[s]) ops.push(() => store.put(item, item.id))
      for (const id of del[s]) ops.push(() => store.delete(id))
    }
    ops.push(() => tx.objectStore('meta').put(meta, 'state'))
    let at = 0
    const part = () => {
      let last
      for (const end = Math.min(at + 1000, ops.length); at < end; at++) last = ops[at]()
      if (at < ops.length) last.onsuccess = part
    }
    part()
  })

function deleteDb(name) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, 1000)
    try {
      const req = indexedDB.deleteDatabase(name)
      req.onsuccess = req.onerror = req.onblocked = () => { clearTimeout(t); resolve() }
    } catch { clearTimeout(t); resolve() }
  })
}

// wipeDevice removes every local copy when someone signs out.
export async function wipeDevice() {
  await Promise.allSettled([
    run('readwrite', (s) => s.clear()),
    driveTx('readwrite', (tx) => driveStores.forEach((s) => tx.objectStore(s).clear())),
    (async () => {
      const dbs = (await indexedDB.databases?.()) || []
      await Promise.allSettled(dbs.filter((d) => d.name?.startsWith('os-doc-')).map((d) => deleteDb(d.name)))
    })(),
    globalThis.caches?.delete('os-chat-media'), // chat pictures (lib/matrix.js)
    globalThis.caches?.delete('os-shared'), // shared from another app (lib/share.js)
  ])
  try {
    for (const k of Object.keys(localStorage)) if (/^os[:\-]/.test(k)) localStorage.removeItem(k)
  } catch {}
  try { sessionStorage.clear() } catch {}
}
