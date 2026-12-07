// Draws the pictures and PDF that the demo story's mails carry
// (server/demo/flyer-proof.pdf, flyer-photo.jpg, rc2-tablet.png): the
// printer's proof of the launch flyer (three pages: the job ticket with its
// table, the front, and the back with a chart), a photo-like picture of the
// printed test copy, and a screenshot of the tablet view. Our own artwork,
// laid out in HTML and captured by the browser, so there is nothing to
// license. The Office files are written by demo-office.py. Run it again
// after changing one:
//
//   PLAYWRIGHT_CORE=... node web/scripts/demo-attachments.cjs
//
// Needs the same Chrome with remote debugging that the checks in tests/ use.
const fs = require('fs')
const path = require('path')
const { connect } = require('../../tests/browser.cjs')
const { font, ink, accent, soft, mark } = require('./demo-pictures.cjs')
const OUT = path.join(__dirname, '../../server/demo')
const muted = '#8a6453', line = '#f1cdbb'
const planner = 'data:image/png;base64,' + fs.readFileSync(path.join(OUT, 'loom-planner.png')).toString('base64')

// A stand-in for the flyer's QR code: finder squares and a fixed scatter of
// modules (the story's printer says it scans; this one is only artwork).
function qr(size) {
  const n = 25, c = size / n
  let seed = 11, cells = ''
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  const finder = (x, y) => `<rect x="${x * c}" y="${y * c}" width="${7 * c}" height="${7 * c}" fill="${ink}"/><rect x="${(x + 1) * c}" y="${(y + 1) * c}" width="${5 * c}" height="${5 * c}" fill="#fff"/><rect x="${(x + 2) * c}" y="${(y + 2) * c}" width="${3 * c}" height="${3 * c}" fill="${ink}"/>`
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const inFinder = (x < 8 && y < 8) || (x > n - 9 && y < 8) || (x < 8 && y > n - 9)
      if (!inFinder && rnd() < 0.48) cells += `<rect x="${x * c}" y="${y * c}" width="${c}" height="${c}" fill="${ink}"/>`
    }
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="#fff"/>${cells}${finder(0, 0)}${finder(n - 7, 0)}${finder(0, n - 7)}</svg>`
}

// The flyer's two sides, A5 (148 × 210 mm), drawn at 1 mm = `u` px.
function front(u) {
  return `<div style="width:${148 * u}px;height:${210 * u}px;box-sizing:border-box;padding:${12 * u}px;background:#fff8f4;font-family:${font};color:${ink};display:flex;flex-direction:column;gap:${6 * u}px;overflow:hidden">
    <div style="display:flex;align-items:center;gap:${4 * u}px">${mark(16 * u)}<div style="font-size:${11 * u}px;font-weight:800;letter-spacing:${-0.4 * u}px">Loom</div></div>
    <div style="font-size:${10.5 * u}px;font-weight:800;line-height:1.05;letter-spacing:${-0.3 * u}px">Know on Monday which jobs will be late on Friday.</div>
    <div style="font-size:${4.2 * u}px;line-height:1.45;color:${muted}">One live plan for every bench and every person in your workshop, on the office computer and the tablet on the floor.</div>
    <img src="${planner}" style="width:100%;border-radius:${2 * u}px;border:${0.4 * u}px solid ${line};box-shadow:0 ${1.5 * u}px ${5 * u}px rgba(43,20,8,0.15)">
    <div style="margin-top:auto;background:${accent};color:#fff;border-radius:${3 * u}px;padding:${5 * u}px ${6 * u}px">
      <div style="font-size:${3.6 * u}px;text-transform:uppercase;letter-spacing:${0.4 * u}px;opacity:0.85">Launch webinar</div>
      <div style="font-size:${6.2 * u}px;font-weight:700;margin-top:${1 * u}px">Thursday, 16:00 · with the Guild of Furniture Makers</div>
    </div>
  </div>`
}

function back(u) {
  // Hours a week spent replanning, per pilot workshop, before and after.
  const bars = [['Hale & Co', 11, 3], ['Shah & Daughters', 7, 2], ['Brightline Print', 9, 3], ['Lindqvist Signs', 6, 2], ['Penrose Kitchens', 8, 2.5]]
  const W = 120 * u, rowH = 9 * u, scale = (W - 34 * u) / 12
  const chart = `<svg width="${W}" height="${bars.length * rowH + 10 * u}" style="font-family:${font}">
    ${bars.map(([name, was, now], i) => `<g transform="translate(0 ${i * rowH})">
      <text x="0" y="${5 * u}" font-size="${3.3 * u}" fill="${ink}">${name.replace('&', '&amp;')}</text>
      <rect x="${34 * u}" y="${0.8 * u}" width="${was * scale}" height="${3.2 * u}" rx="${0.8 * u}" fill="#e8c4b4"/>
      <rect x="${34 * u}" y="${4.4 * u}" width="${now * scale}" height="${3.2 * u}" rx="${0.8 * u}" fill="${accent}"/>
      <text x="${34 * u + was * scale + 1.5 * u}" y="${3.6 * u}" font-size="${2.8 * u}" fill="${muted}">${was} h</text>
      <text x="${34 * u + now * scale + 1.5 * u}" y="${7.2 * u}" font-size="${2.8 * u}" fill="${ink}" font-weight="700">${now} h</text></g>`).join('')}
    <g transform="translate(${34 * u} ${bars.length * rowH + 4 * u})" font-size="${3 * u}">
      <rect width="${3 * u}" height="${3 * u}" fill="#e8c4b4"/><text x="${4.5 * u}" y="${2.6 * u}" fill="${muted}">Before Loom</text>
      <rect x="${30 * u}" width="${3 * u}" height="${3 * u}" fill="${accent}"/><text x="${34.5 * u}" y="${2.6 * u}" fill="${muted}">After 12 weeks</text></g>
  </svg>`
  const li = (t) => `<li style="margin-bottom:${1.6 * u}px">${t}</li>`
  return `<div style="width:${148 * u}px;height:${210 * u}px;box-sizing:border-box;padding:${12 * u}px;background:#fff;font-family:${font};color:${ink};display:flex;flex-direction:column;gap:${5 * u}px;overflow:hidden">
    <div style="font-size:${7.5 * u}px;font-weight:800;letter-spacing:${-0.2 * u}px">Hours a week spent replanning</div>
    <div style="font-size:${3.8 * u}px;color:${muted};margin-top:${-3 * u}px">Five of the fourteen pilot workshops, before Loom and after twelve weeks with it.</div>
    ${chart}
    <div style="display:flex;gap:${6 * u}px">
      <div style="flex:1"><div style="font-size:${4 * u}px;font-weight:700;color:${accent};text-transform:uppercase;letter-spacing:${0.3 * u}px;margin-bottom:${2 * u}px">In the pilot</div>
        <ul style="margin:0;padding-left:${4.5 * u}px;font-size:${3.8 * u}px;line-height:1.4">${li('14 workshops, 3 to 24 people')}${li('168 late jobs caught early')}${li('336 hours of replanning saved')}</ul></div>
      <div style="flex:1"><div style="font-size:${4 * u}px;font-weight:700;color:${accent};text-transform:uppercase;letter-spacing:${0.3 * u}px;margin-bottom:${2 * u}px">Try it</div>
        <ul style="margin:0;padding-left:${4.5 * u}px;font-size:${3.8 * u}px;line-height:1.4">${li('30 days free, no card')}${li('Import your orders in minutes')}${li('Hosted in Europe')}</ul></div>
    </div>
    <div style="margin-top:auto;display:flex;align-items:center;gap:${5 * u}px;border-top:${0.4 * u}px solid ${line};padding-top:${5 * u}px">
      ${qr(26 * u)}
      <div style="font-size:${3.8 * u}px;line-height:1.5"><b style="font-size:${5 * u}px">loom.example/webinar</b><br>Scan to save your seat for the launch webinar.<br><span style="color:${muted}">Analytical Engines · London</span></div>
    </div>
  </div>`
}

// The printer's proof: A4 pages, the job ticket first, then each side at full
// size inside crop marks.
function proof() {
  const u = 3.7795 // CSS px per mm
  const crop = (inner) => `<div style="position:relative;width:${148 * u}px;height:${210 * u}px;margin:${30 * u}px auto 0;box-shadow:0 0 0 ${0.3 * u}px #ccc">${inner}
    ${[[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => `<div style="position:absolute;${x ? 'right' : 'left'}:${-10 * u}px;${y ? 'bottom' : 'top'}:0;width:${7 * u}px;border-top:0.5px solid #000"></div><div style="position:absolute;${y ? 'bottom' : 'top'}:${-10 * u}px;${x ? 'right' : 'left'}:0;height:${7 * u}px;border-left:0.5px solid #000"></div>`).join('')}</div>`
  const slug = (side, n) => `<div style="font-family:${font};font-size:9px;color:#555;display:flex;justify-content:space-between;padding:${8 * u}px ${15 * u}px 0"><span>Brightline Print · Job BP-26-4471 · Proof 2</span><span>${side} · page ${n} of 3</span></div>`
  const td = 'padding:7px 10px;border-bottom:1px solid #e5e5e5'
  const rows = [['Item', 'Detail', 'Price'], ['Flyers, A5', '2,000 copies, printed both sides, full colour', '£418.00'], ['Paper', '350gsm silk, uncoated edges', 'included'],
    ['Finish', 'Matt laminate, front only', '£64.00'], ['Proofing', 'Two digital proofs, one hard copy', 'free'], ['Delivery', 'To Analytical Engines, London, next Wednesday', '£28.00']]
  const ticket = `<div style="padding:${18 * u}px ${18 * u}px;font-family:${font};color:#222">
    <div style="display:flex;justify-content:space-between;align-items:flex-start">
      <div><div style="font-size:26px;font-weight:800;letter-spacing:-0.5px">Brightline Print</div><div style="color:#666;font-size:12px;margin-top:3px">14 Marshall Street, London W1F 7BL · +44 20 7946 0321</div></div>
      <div style="border:2px solid #c2410c;color:#c2410c;font-weight:800;font-size:18px;padding:6px 14px;border-radius:6px;transform:rotate(-4deg)">PROOF 2</div>
    </div>
    <h1 style="font-size:20px;margin:34px 0 6px">Print proof for approval</h1>
    <div style="font-size:13px;color:#444;line-height:1.55">Customer: <b>Ada Lovelace, Analytical Engines</b><br>Job: <b>Loom launch flyer</b> · Job number BP-26-4471<br>Prepared by Hannah Brooks, account manager</div>
    <table style="width:100%;border-collapse:collapse;margin-top:26px;font-size:13px">
      ${rows.map((r, i) => `<tr style="${i === 0 ? 'background:#f3f3f3;font-weight:700' : ''}">${r.map((c, j) => `<td style="${td};${j === 2 ? 'text-align:right;white-space:nowrap' : ''}">${c}</td>`).join('')}</tr>`).join('')}
      <tr><td style="${td}" colspan="2">Subtotal</td><td style="${td};text-align:right">£510.00</td></tr>
      <tr><td style="${td}" colspan="2">VAT at 20%</td><td style="${td};text-align:right">£102.00</td></tr>
      <tr style="font-weight:800;font-size:15px"><td style="padding:9px 10px" colspan="2">Total</td><td style="padding:9px 10px;text-align:right">£612.00</td></tr>
    </table>
    <h2 style="font-size:15px;margin:30px 0 8px">Checked by us</h2>
    <ul style="font-size:13px;line-height:1.7;margin:0;padding-left:20px;color:#333">
      <li>3 mm bleed on all edges; text at least 5 mm inside the trim</li><li>Images at 300 dpi or more at printed size</li>
      <li>Colours converted to CMYK (FOGRA39); the orange may print slightly deeper than on screen</li><li>QR code tested at printed size with three phones</li></ul>
    <h2 style="font-size:15px;margin:30px 0 8px">Please check</h2>
    <div style="font-size:13px;line-height:1.6;color:#333">Spelling, dates and times, the web address, and that nothing important sits near the trim. We print exactly what is on pages 2 and 3.</div>
    <div style="margin-top:34px;border:1.5px dashed #999;border-radius:8px;padding:16px 18px;font-size:13px;line-height:1.9">
      <b>Approval.</b> Reply "approved" to the proof email by Friday 12:00 to print on Monday.<br>Approved by: ____________________________ &nbsp; Date: ______________</div>
  </div>`
  // A static font: Chrome writes the variable system font as a Type 3 font
  // per weight and size, which made the file five times the size.
  return `<html><head><style>@page { size: A4; margin: 0 } body { margin: 0 } * { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif !important } .page { width: 210mm; height: 297mm; overflow: hidden; break-after: page; background: #fff }</style></head><body>
    <div class="page">${ticket}</div>
    <div class="page">${slug('Front', 2)}${crop(front(u))}</div>
    <div class="page">${slug('Back', 3)}${crop(back(u))}</div>
  </body></html>`
}

// The printed test copy on the workshop bench in daylight: wood grain,
// the flyer turned a little with a soft shadow, light from a window at the
// top left, and grain all over, so it reads (and compresses) like a photo.
function photo() {
  const W = 1600, H = 1200, u = 4.6
  return `<div id="shot" style="position:relative;width:${W}px;height:${H}px;overflow:hidden;background:#8a5a33">
    <canvas id="wood" width="${W}" height="${H}" style="position:absolute;inset:0"></canvas>
    <div style="position:absolute;left:${W / 2 - 74 * u}px;top:${H / 2 - 105 * u}px;transform:perspective(2400px) rotateX(14deg) rotateZ(-7deg);box-shadow:12px 26px 40px rgba(25,12,4,0.55),2px 4px 6px rgba(25,12,4,0.35)">${front(u)}</div>
    <div style="position:absolute;left:1180px;top:820px;width:300px;height:44px;border-radius:22px;background:linear-gradient(#2d2d2d,#111);transform:rotate(28deg);box-shadow:8px 16px 22px rgba(0,0,0,0.45)"></div>
    <div style="position:absolute;inset:0;background:radial-gradient(ellipse at 18% 10%,rgba(255,244,220,0.42),rgba(255,244,220,0) 55%),radial-gradient(ellipse at 50% 50%,rgba(0,0,0,0) 55%,rgba(20,8,0,0.5) 100%)"></div>
    <canvas id="grain" width="${W}" height="${H}" style="position:absolute;inset:0;opacity:0.12;mix-blend-mode:overlay"></canvas>
  </div>`
}

// Runs in the page after photo() is in it: paints the wood and the grain.
function paintPhoto() {
  let seed = 5
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  const wood = document.getElementById('wood')
  const g = wood.getContext('2d')
  const W = wood.width, H = wood.height
  const planks = 5
  for (let p = 0; p < planks; p++) {
    const y0 = (p * H) / planks, h = H / planks
    const base = [[150, 98, 58], [138, 88, 50], [160, 106, 64], [143, 93, 55], [154, 101, 60]][p]
    g.fillStyle = `rgb(${base})`
    g.fillRect(0, y0, W, h)
    for (let i = 0; i < 90; i++) {
      const y = y0 + rnd() * h, dark = rnd() < 0.6
      g.strokeStyle = dark ? `rgba(70,38,16,${0.08 + rnd() * 0.18})` : `rgba(210,160,110,${0.05 + rnd() * 0.12})`
      g.lineWidth = 0.6 + rnd() * 2.4
      g.beginPath()
      const amp = 2 + rnd() * 7, freq = 0.002 + rnd() * 0.006, ph = rnd() * 6
      for (let x = 0; x <= W; x += 16) g.lineTo(x, y + Math.sin(x * freq + ph) * amp)
      g.stroke()
    }
    g.fillStyle = 'rgba(40,20,6,0.55)'
    g.fillRect(0, y0, W, 3)
  }
  const grain = document.getElementById('grain').getContext('2d')
  const img = grain.createImageData(W, H)
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 128 + (rnd() - 0.5) * 180
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v
    img.data[i + 3] = 255
  }
  grain.putImageData(img, 0, 0)
}

// The tablet view of rc2 (1366 × 1024): one bench's week with big touch
// targets and a job opened in the side panel.
function tablet() {
  const jobs = [['Mon', 'Wing chair', 'Shah', '#c2410c', 'Done'], ['Mon', 'Footstools ×4', 'Okonjo', '#1269e8', 'Done'], ['Tue', 'Sofa, 3 seat', 'Marlowe', '#dc2626', '1 day late'],
    ['Wed', 'Banquette', 'Café Rosa', '#0891b2', 'Moved to Thu'], ['Thu', 'Headboard', 'Doyle', '#7c3aed', 'Moved to Fri'], ['Fri', 'Ottoman', 'Patel', '#a16207', 'At risk']]
  return `<div id="shot" style="width:1366px;height:1024px;background:#fff;font-family:${font};color:${ink};display:flex;flex-direction:column">
    <div style="height:28px;display:flex;align-items:center;justify-content:space-between;padding:0 22px;font-size:14px;font-weight:600"><span>09:41</span><span>Wed 3 Dec</span><span>84%</span></div>
    <div style="height:78px;display:flex;align-items:center;gap:16px;padding:0 28px;border-bottom:1px solid ${line}">${mark(42)}<b style="font-size:24px">Upholstery 2</b>
      <span style="color:${muted};font-size:18px">Shah &amp; Daughters</span><span style="flex:1"></span>
      <span style="background:${soft};padding:12px 22px;border-radius:999px;font-size:18px">This week</span><span style="background:${accent};color:#fff;padding:13px 24px;border-radius:12px;font-weight:600;font-size:18px">+ Job</span></div>
    <div style="display:flex;flex:1;min-height:0">
      <div style="flex:1;padding:22px 28px;display:flex;flex-direction:column;gap:14px">
        ${jobs.map(([day, name, who, color, state], i) => `<div style="display:flex;align-items:center;gap:18px;padding:0 22px;height:104px;border-radius:16px;border:2px solid ${i === 2 ? '#dc2626' : color};background:${i === 2 ? '#fde2e1' : color + '14'}">
          <div style="width:58px;font-size:18px;color:${muted};font-weight:600">${day}</div>
          <div style="flex:1"><div style="font-size:24px;font-weight:700">${name}</div><div style="font-size:17px;color:${muted};margin-top:4px">${who}</div></div>
          <div style="font-size:17px;font-weight:600;padding:10px 16px;border-radius:999px;background:#fff;color:${i === 2 ? '#991b1b' : i > 2 ? '#9a3412' : '#0e8a5f'}">${state}</div></div>`).join('')}
      </div>
      <div style="width:430px;border-left:1px solid ${line};padding:28px;display:flex;flex-direction:column;gap:18px;background:#fffaf7">
        <div style="font-size:15px;color:#991b1b;font-weight:700;text-transform:uppercase;letter-spacing:1px">Running late</div>
        <div style="font-size:30px;font-weight:800">Sofa, 3 seat</div>
        <div style="font-size:18px;line-height:1.6;color:${muted}">Hotel Marlowe · Velvet, teal<br>Promised Friday 5 Dec</div>
        <div style="border-radius:14px;background:#fde2e1;color:#991b1b;padding:18px;font-size:18px;line-height:1.5"><b>One day late.</b> Banquette, Headboard and Ottoman move with it. Ottoman now misses its date.</div>
        <div style="margin-top:auto;display:flex;flex-direction:column;gap:12px">
          <div style="background:${accent};color:#fff;text-align:center;padding:20px;border-radius:14px;font-size:20px;font-weight:700">Tell Hotel Marlowe</div>
          <div style="border:2px solid ${line};text-align:center;padding:18px;border-radius:14px;font-size:20px;font-weight:600">Move to another bench</div>
        </div>
      </div>
    </div>
  </div>`
}

// Chrome stamps the time of printing in the PDF; a fixed one keeps runs
// byte-identical (the same length, so the cross-reference table holds).
const fixedDates = (pdf) => Buffer.from(pdf.toString('latin1').replace(/\(D:\d{14}/g, '(D:20261120090000'), 'latin1')

async function main() {
  const b = await connect()
  try {
    const page = await b.open({ width: 1700, height: 1300 })
    await page.setContent(`<body style="margin:0">${tablet()}</body>`)
    fs.writeFileSync(path.join(OUT, 'rc2-tablet.png'), await page.locator('#shot').screenshot({ type: 'png' }))
    console.log('rc2-tablet.png')

    await page.setContent(`<body style="margin:0">${photo()}</body>`)
    await page.evaluate(paintPhoto)
    await page.waitForFunction(() => [...document.images].every((i) => i.complete))
    fs.writeFileSync(path.join(OUT, 'flyer-photo.jpg'), await page.locator('#shot').screenshot({ type: 'jpeg', quality: 72 }))
    console.log('flyer-photo.jpg')

    await page.setContent(proof())
    await page.waitForFunction(() => [...document.images].every((i) => i.complete))
    // The screenshot goes in as a JPEG: as a PNG it alone would double the file.
    await page.evaluate(() => Promise.all([...document.images].map((i) => {
      const c = document.createElement('canvas')
      c.width = i.naturalWidth
      c.height = i.naturalHeight
      c.getContext('2d').drawImage(i, 0, 0)
      i.src = c.toDataURL('image/jpeg', 0.82)
      return i.decode()
    })))
    const cdp = await page.context().newCDPSession(page)
    const { data } = await cdp.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true })
    fs.writeFileSync(path.join(OUT, 'flyer-proof.pdf'), fixedDates(Buffer.from(data, 'base64')))
    console.log('flyer-proof.pdf')
  } finally {
    await b.close()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
