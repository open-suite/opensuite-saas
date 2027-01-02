// Unit checks for waits (web/src/lib/progress.js): how far a download is with
// and without a known size, a connection cut or refused halfway, and what
// during() keeps after a failure. Needs no browser:
//
//   node --test tests/progress-unit.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

// What the module expects of a page.
const page = new EventTarget()
globalThis.window = globalThis
globalThis.document ??= new EventTarget()
globalThis.addEventListener = page.addEventListener.bind(page)
globalThis.removeEventListener = page.removeEventListener.bind(page)
console.warn = () => {} // during() logs what failed

const { fetchBlob, transfers, during, waits, forgetWait, progressOf, loadedOf, doingOf, underWay, spoken } = await import('../web/src/lib/progress.js')

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
// answer makes fetch give these chunks, one each time next() is called.
function answer(headers = {}, status = 200) {
  let ctl
  const body = new ReadableStream({ start: (c) => (ctl = c) })
  globalThis.fetch = async (url, { signal }) => {
    signal.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError')))
    return new Response(body, { status, headers })
  }
  return { send: (n) => ctl.enqueue(new Uint8Array(n)), end: () => ctl.close(), fail: () => ctl.error(new TypeError('network')) }
}

test('a download whose size is known says how far it is', async () => {
  const a = answer({ 'Content-Length': '4000', 'Content-Disposition': "attachment; filename*=UTF-8''a%20report.pdf", 'Content-Type': 'application/pdf' })
  const got = fetchBlob('/x', { key: 'one' })
  const wait = { doing: 'Opening', from: 'one' }
  assert.equal(progressOf(wait), null, 'under way at once, before the answer')
  assert.equal(doingOf(wait), 'Downloading')
  await tick(90)
  a.send(1000)
  await tick(5)
  assert.equal(progressOf(wait), 0.25)
  assert.equal(loadedOf(wait), '')
  a.send(3000)
  a.end()
  const { blob, name, type } = await got
  assert.deepEqual([blob.size, name, type], [4000, 'a report.pdf', 'application/pdf'])
  assert.equal(transfers.value.one, undefined)
  assert.equal(doingOf(wait), 'Opening', 'then the work itself')
})

test('one whose size is not known says how much has come', async () => {
  for (const headers of [{}, { 'Content-Length': '10', 'Content-Encoding': 'gzip' }]) {
    const a = answer(headers)
    const got = fetchBlob('/x', { key: 'two' })
    await tick(90)
    a.send(20480)
    await tick(5)
    assert.equal(progressOf({ from: 'two' }), null)
    assert.match(loadedOf({ from: 'two' }), /^20 KB$/i)
    a.end()
    assert.equal((await got).blob.size, 20480)
  }
})

test('cut halfway, offline or refused, it fails and leaves no progress behind', async () => {
  let a = answer({ 'Content-Length': '4000' })
  let got = fetchBlob('/x', { key: 'three' })
  await tick()
  a.send(1000)
  a.fail()
  await assert.rejects(got, (e) => e.status === 0 && e.message === 'The connection was lost.')
  a = answer({ 'Content-Length': '4000' })
  got = fetchBlob('/x', { key: 'three' })
  await tick()
  page.dispatchEvent(new Event('offline'))
  await assert.rejects(got, (e) => e.status === 0)
  a = answer({}, 404)
  await assert.rejects(fetchBlob('/x', { key: 'three' }), (e) => e.status === 404 && /no longer available/.test(e.message))
  assert.deepEqual(transfers.value, {})
})

test('during shows work from the first moment, keeps a failure, and runs again', async () => {
  let runs = 0
  const work = () => during('w', { doing: 'Exporting', name: 'plan.docx' }, async (on) => {
    runs++
    on(1, 4)
    await tick(5)
    if (runs === 1) throw new Error('No space left.')
  })
  const p = work()
  assert.equal(waits.value.w.doing, 'Exporting')
  assert.equal(work(), p, 'asked for twice, done once')
  assert.equal(await p, false)
  assert.equal(waits.value.w.failed, 'No space left.')
  assert.equal(spoken.value, 'plan.docx: No space left.')
  assert.equal(await waits.value.w.retry(), true)
  assert.equal(runs, 2)
  assert.equal(waits.value.w, undefined)
})

test('a failure can be put away, work under way can not', async () => {
  const p = during('x', { doing: 'Saving' }, () => tick(5).then(() => Promise.reject(new Error('no'))))
  forgetWait('x')
  assert.ok(waits.value.x)
  await p
  forgetWait('x')
  assert.equal(waits.value.x, undefined)
})

test('underWay shows a promise until it settles, and hands it back', async () => {
  const p = underWay(Promise.reject(new Error('no')), 'Sending')
  assert.equal(Object.values(waits.value)[0].doing, 'Sending')
  await assert.rejects(p)
  await tick()
  assert.deepEqual(waits.value, {})
})
