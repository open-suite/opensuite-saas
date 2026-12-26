// The PDF viewer under fingers, with real touch input on a phone screen:
// a pinch zooms the document (never the whole app) and keeps what is under
// the fingers there; one finger then moves over the page in both directions;
// a finger left down after a pinch goes on moving it; pinching in returns to
// the fitted page; a double tap zooms in and out. Prints how long a frame of
// a pinch takes. Uploads one PDF to Files and removes it afterwards.
//
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-pdf-touch.cjs
//
// OS_E2E_SHOTS=<dir> saves screenshots.
const path = require('path')
const { connect, login, BASE } = require('./browser.cjs')

function samplePdf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  const kids = []
  for (let p = 1; p <= pages; p++) {
    let s = `BT /F1 20 Tf 50 790 Td (Page ${p}) Tj ET\n`
    for (let r = 0; r < 40; r++) s += `BT /F1 10 Tf 50 ${760 - r * 18} Td (Row ${r + 1}, left side) Tj 170 0 Td (middle of row ${r + 1}) Tj 210 0 Td (right side, row ${r + 1}) Tj ET\n`
    kids.push(`${objs.length + 1} 0 R`)
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${objs.length + 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`)
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}endstream`)
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`
  return `%PDF-1.4\n${objs.map((o, i) => `${i + 1} 0 obj\n${o}\nendobj\n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\n%%EOF\n`
}

;(async () => {
  const b = await connect()
  const ok = (msg) => console.log('  ok  ' + msg)
  const check = (cond, msg) => { if (!cond) throw new Error(msg) }
  let page, id
  try {
    page = await b.open({ width: 390, height: 844 })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
    id = await page.evaluate((body) => fetch('/api/files/upload?name=touch-check.pdf', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body }).then((r) => r.json()).then((f) => f.id), samplePdf(5))
    check(id, 'the upload was refused')

    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
    await page.goto(BASE + '/files/file/' + id)
    await page.waitForSelector('.pdf-pages[data-ready] canvas')
    await page.waitForTimeout(500)

    const shot = (name) => process.env.OS_E2E_SHOTS && page.screenshot({ path: path.join(process.env.OS_E2E_SHOTS, name + '.png') })
    const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], i) => ({ x, y, id: i })) })
    const settle = () => page.waitForTimeout(400)
    // Where the view is, and which spot of the document is at x, y.
    const look = (x = 200, y = 400) => page.evaluate(({ x, y }) => {
      const s = document.querySelector('.pdf-scroll')
      const at = (p) => p.getBoundingClientRect()
      const el = [...document.querySelectorAll('.pdf-page')].findLast((p) => at(p).top <= y)
      const r = at(el)
      return {
        zoom: parseInt(document.querySelector('.pdf-zoom').textContent), app: visualViewport.scale,
        left: s.scrollLeft, top: s.scrollTop, page: +el.dataset.n, u: (x - r.left) / r.width, v: (y - r.top) / r.height, w: r.width, h: r.height,
      }
    }, { x, y })
    const near = (a, b, px) => a.page === b.page && Math.abs(a.u - b.u) * b.w < px && Math.abs(a.v - b.v) * b.h < px
    // Two fingers either side of cx, cy, from one distance apart to another,
    // the pair moving by dx, dy on the way.
    const pinch = async (cx, cy, from, to, { dx = 0, dy = 0, lift = true } = {}) => {
      const pair = (d, x, y) => [[x - d / 2, y], [x + d / 2, y]]
      await touch('touchStart', [cx - from / 2, cy])
      await touch('touchStart', ...pair(from, cx, cy))
      for (let i = 1; i <= 12; i++) await touch('touchMove', ...pair(from + ((to - from) * i) / 12, cx + (dx * i) / 12, cy + (dy * i) / 12))
      if (lift) await touch('touchEnd')
    }

    const fit = await look()
    check(fit.left === 0 && fit.app === 1, 'the document does not open fitted')

    await pinch(200, 400, 80, 240, { lift: false })
    const during = await look()
    check(near(fit, during, 3), 'the page slides away from the fingers during a pinch')
    await touch('touchEnd')
    await settle()
    const zoomed = await look()
    check(zoomed.app === 1, `the pinch zoomed the whole app (${zoomed.app})`)
    check(Math.abs(zoomed.zoom / fit.zoom - 3) < 0.1, `pinching to three times went from ${fit.zoom}% to ${zoomed.zoom}%`)
    check(near(fit, zoomed, 3), 'the page jumped when the fingers lifted')
    const sharp = await page.evaluate((n) => { const c = document.querySelector(`.pdf-page[data-n="${n}"] canvas`); return c.width / c.getBoundingClientRect().width }, zoomed.page)
    check(sharp > 1.9, `the zoomed page is not drawn sharp (${sharp.toFixed(2)} pixels per point)`)
    const ink = await page.evaluate((n) => {
      const c = document.querySelector(`.pdf-page[data-n="${n}"] canvas`)
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      let dark = 0
      for (let i = 0; i < d.length; i += 4) if (d[i] < 100) dark++
      return dark
    }, zoomed.page)
    check(ink > 1000, 'the zoomed page is blank')
    await shot('pinched')
    ok(`a pinch zooms ${fit.zoom}% to ${zoomed.zoom}%, about the fingers, drawn sharp; the app stays as it was`)

    const drag = async (dx, dy) => {
      await touch('touchStart', [200, 400])
      for (let i = 1; i <= 10; i++) await touch('touchMove', [200 + (dx * i) / 10, 400 + (dy * i) / 10])
      await touch('touchEnd')
      await page.waitForTimeout(900)
    }
    await drag(-120, 0)
    const right = await look()
    check(right.left - zoomed.left > 80, `dragging left moved the view ${right.left - zoomed.left} px across`)
    await drag(0, -150)
    const down = await look()
    check(down.top - right.top > 100, `dragging up moved the view ${down.top - right.top} px down`)
    await drag(140, 0)
    check((await look()).left < down.left - 80, 'dragging right did not move the view back')
    await shot('panned')
    ok('one finger moves over the zoomed page, across and down')

    const before = await look()
    await pinch(200, 400, 150, 170, { lift: false })
    await touch('touchEnd', [115, 400])
    const one = await look()
    for (let i = 1; i <= 8; i++) await touch('touchMove', [115, 400 - i * 10])
    await touch('touchEnd')
    await settle()
    const after = await look()
    check(after.top - one.top > 50, `the finger left down moved the view ${after.top - one.top} px`)
    check(after.zoom > before.zoom, 'the small pinch did not zoom')
    ok('a finger left down after a pinch goes on moving the page')

    await pinch(200, 400, 300, 40)
    await settle()
    const back = await look()
    check(back.zoom === fit.zoom && back.left === 0 && back.app === 1, `pinching in ended at ${back.zoom}%`)
    ok('pinching in stops at the fitted page')

    const tap = async (x, y) => { await touch('touchStart', [x, y]); await touch('touchEnd') }
    const was = await look(120, 300)
    await tap(120, 300)
    await tap(120, 300)
    await settle()
    const tapped = await look(120, 300)
    check(tapped.zoom > fit.zoom * 2 && near(was, tapped, 3), `a double tap went to ${tapped.zoom}%, or not about the finger`)
    await tap(120, 300)
    await tap(120, 300)
    await settle()
    check((await look()).zoom === fit.zoom, 'a second double tap did not fit the page again')
    ok('a double tap zooms to the finger and back')

    // The time the app's own work takes for each movement of a pinch.
    const cost = await page.evaluate(async () => {
      const s = document.querySelector('.pdf-scroll')
      const send = (type, d) => {
        const touches = d ? [-1, 1].map((k, i) => new Touch({ identifier: i, target: s, clientX: 200 + (k * d) / 2, clientY: 400 })) : []
        s.dispatchEvent(new TouchEvent(type, { touches, changedTouches: touches, bubbles: true, cancelable: true }))
        s.scrollTop // forces layout
      }
      const took = []
      const timed = (type, d) => { const t = performance.now(); send(type, d); took.push(performance.now() - t) }
      send('touchstart', 80)
      for (let d = 82; d < 240; d += 2) timed('touchmove', d)
      const moves = Math.max(...took)
      const t = performance.now()
      send('touchend', 0)
      return { moves, end: performance.now() - t }
    })
    console.log(`info  a pinch movement takes at most ${cost.moves.toFixed(1)} ms, lifting the fingers ${cost.end.toFixed(1)} ms`)
    check(cost.moves < 16 && cost.end < 100, 'the pinch is too slow')
    if (errors.length) throw new Error('errors on the page: ' + errors.join('; '))
    console.log('all good')
  } catch (e) {
    console.error('FAILED: ' + e.message.split('\n').slice(0, 8).join('\n'))
    process.exitCode = 1
  } finally {
    if (id) await page.evaluate((id) => fetch('/api/files/' + id, { method: 'DELETE' }), id).catch(() => {})
    await b.close()
  }
})()
