// Shared browser plumbing for the end-to-end and performance checks.
//
// The checks attach to an already running Chrome over the DevTools protocol
// (OS_CDP, default http://127.0.0.1:9222) and work in background tabs with
// their own storage, so several test users can be signed in side by side and
// no window is ever brought to the front. Start one with:
//   chrome --remote-debugging-port=9222
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')

exports.BASE = (process.env.OS_BASE || 'https://office.demo.opensuite.online').replace(/\/$/, '')

// What the checks remember between runs (the colleague the first one adds),
// kept per deployment in tests/.state.json so a local run and a server run
// do not overwrite each other.
exports.remember = function remember() {
  const fs = require('fs')
  const file = require('path').join(__dirname, '.state.json')
  const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const state = (all[exports.BASE] ??= {})
  return { state, save: () => fs.writeFileSync(file, JSON.stringify(all, null, 1)) }
}

exports.connect = async function connect() {
  const browser = await chromium.connectOverCDP(process.env.OS_CDP || 'http://127.0.0.1:9222')
  const cdp = await browser.newBrowserCDPSession()
  const targets = []
  const contexts = []
  const pages = []

  // beside: a page whose storage (sign-in, device copies) the new tab
  // shares, as a window the app opens itself would; otherwise its own.
  // persistent: the browser's own profile, for what a throwaway one cannot
  // do (push messages); it keeps the sign-in after the run.
  async function open({ width = 1440, height = 900, beside, persistent } = {}) {
    let browserContextId
    if (persistent) {
      browserContextId = undefined
    } else if (beside) {
      const s = await beside.context().newCDPSession(beside)
      try {
        browserContextId = (await s.send('Target.getTargetInfo')).targetInfo.browserContextId
      } finally {
        await s.detach().catch(() => {})
      }
    } else {
      browserContextId = (await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId
      contexts.push(browserContextId)
    }
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId, background: true, focus: false })
    targets.push(targetId)
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      for (const ctx of browser.contexts()) {
        for (const page of ctx.pages()) {
          if (page.isClosed()) continue
          const session = await ctx.newCDPSession(page)
          try {
            const { targetInfo } = await session.send('Target.getTargetInfo')
            if (targetInfo.targetId === targetId) {
              await page.setViewportSize({ width, height })
              pages.push(page)
              return page
            }
          } finally {
            await session.detach().catch(() => {})
          }
        }
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('background tab did not attach')
  }

  async function close() {
    for (const targetId of targets) await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
    for (const browserContextId of contexts) await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {})
    await browser.close()
  }

  return { open, close, pages, cdp, browser }
}

exports.login = async function login(page, user, pass) {
  await page.goto(exports.BASE + '/')
  await page.waitForSelector('.auth-card, .rail')
  if (await page.$('.rail')) return
  await page.fill('input[autocomplete=username]', user)
  await page.fill('input[type=password]', pass)
  await page.click('button[type=submit]')
  await page.waitForSelector('.rail, input[autocomplete=new-password]')
}

// A synthetic camera and microphone, so calls can be tested end to end
// without ever opening a real device.
exports.fakeMedia = () => {
  navigator.mediaDevices.getUserMedia = async (c) => {
    const tracks = []
    if (c.video) {
      const cv = document.createElement('canvas')
      cv.width = 640
      cv.height = 360
      const g = cv.getContext('2d')
      let t = 0
      setInterval(() => {
        g.fillStyle = `hsl(${(t += 4) % 360} 70% 45%)`
        g.fillRect(0, 0, 640, 360)
      }, 100)
      tracks.push(...cv.captureStream(15).getVideoTracks())
    }
    if (c.audio) {
      const ac = new AudioContext()
      const osc = ac.createOscillator()
      const gain = ac.createGain()
      const dst = ac.createMediaStreamDestination()
      gain.gain.value = 0.02
      osc.connect(gain).connect(dst)
      osc.start()
      tracks.push(...dst.stream.getAudioTracks())
    }
    return new MediaStream(tracks)
  }
}

// subMenuShown waits for the menu bar's open submenu and checks a person can
// actually see it: its middle is the submenu itself and no drop-down had to
// scroll sideways to get there. Playwright's own hover and click scroll a
// clipped element into view, so a submenu cut off by its drop-down's overflow
// once passed every check while no one could open it.
exports.subMenuShown = async function subMenuShown(page) {
  const sub = page.locator('.menubar .mb-sub').last()
  await sub.waitFor()
  const seen = await sub.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20))
    const scrolled = [...document.querySelectorAll('.menubar .menu')].some((m) => m !== el && m.scrollLeft > 0)
    return r.width > 0 && r.right <= innerWidth && r.bottom <= innerHeight && el.contains(hit) && !scrolled
  })
  if (!seen) throw new Error('the submenu opened but is not visible')
}

// collect records everything that should never happen during a run.
exports.collect = function collect(page, name, problems) {
  page.on('console', (m) => m.type() === 'error' && problems.push(`${name} console: ${m.text()}`))
  page.on('pageerror', (e) => problems.push(`${name} error: ${e.message}`))
  page.on('response', (r) => r.status() >= 400 && problems.push(`${name} ${r.status()} ${r.url().slice(0, 140)}`))
}
