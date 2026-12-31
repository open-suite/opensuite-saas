import { defineConfig } from 'vite'
import preact from '@preact/preset-vite'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The person-segmentation runtime behind call backgrounds is served from our
// own origin, never a CDN. Its folder carries the runtime's version because
// /assets/ is cached for good.
const segVersion = JSON.parse(readFileSync(join(import.meta.dirname, 'node_modules/@mediapipe/tasks-vision/package.json'), 'utf8')).version
const SEG = `/assets/seg-${segVersion}`
// The data the PDF viewer's worker reads on demand: fonts that documents name
// without embedding, colour profiles and image decoders. Kept on the device
// so cached PDFs open offline, except the CJK character maps (1.6 MB, only
// for East Asian text without embedded fonts).
const pdfjsDir = join(import.meta.dirname, 'node_modules/pdfjs-dist')
const PDFJS = `/assets/pdfjs-${JSON.parse(readFileSync(join(pdfjsDir, 'package.json'), 'utf8')).version}`
const pdfjsData = {
  standard_fonts: () => true,
  iccs: () => true,
  cmaps: () => true,
  wasm: (name) => /^(openjpeg|jbig2|qcms_bg)\.wasm$/.test(name),
}
// Kept on the server until someone turns a background on: 40 MB that most
// visits never need. Everything else in /assets/ is stored on the device.
const onDemand = (f) => f.startsWith(SEG + '/') || f.startsWith('/assets/bg/') || f.startsWith(PDFJS + '/cmaps/')

// After the build: write the service worker with the exact list of files to
// keep offline, and a .gz beside every text asset so nginx never compresses
// on the request path.
function offlineShell() {
  return {
    name: 'opensuite-offline-shell',
    apply: 'build',
    closeBundle() {
      const dist = join(import.meta.dirname, 'dist')
      if (!existsSync(join(dist, 'index.html'))) return
      mkdirSync(join(dist, SEG), { recursive: true })
      const wasm = join(import.meta.dirname, 'node_modules/@mediapipe/tasks-vision/wasm')
      for (const name of readdirSync(wasm)) copyFileSync(join(wasm, name), join(dist, SEG, name))
      for (const name of readdirSync(join(dist, 'assets/seg'))) renameSync(join(dist, 'assets/seg', name), join(dist, SEG, name))
      for (const [sub, wanted] of Object.entries(pdfjsData)) {
        mkdirSync(join(dist, PDFJS, sub), { recursive: true })
        for (const name of readdirSync(join(pdfjsDir, sub))) if (wanted(name)) copyFileSync(join(pdfjsDir, sub, name), join(dist, PDFJS, sub, name))
      }
      const files = []
      const walk = (dir, rel) => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name)
          if (statSync(p).isDirectory()) walk(p, rel + name + '/')
          else files.push(rel + name)
        }
      }
      walk(dist, '/')
      const assets = files.filter((f) => f.startsWith('/assets/') && !f.endsWith('.gz') && !f.endsWith('.map'))
      const kept = assets.filter((f) => !onDemand(f))
      // The build's version: any change to a file, the page or the service
      // worker itself gives a new one, and so a new sw.js for the browser's
      // update check to find (lib/update.js). The page carries it too, so it
      // knows which build it runs.
      const index = readFileSync(join(dist, 'index.html'), 'utf8')
      const swSource = readFileSync(join(import.meta.dirname, 'src/sw.js'), 'utf8')
      const version = createHash('sha256').update(kept.join('|') + '|' + index + '|' + swSource).digest('hex').slice(0, 12)
      writeFileSync(join(dist, 'index.html'), index.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta name="os-version" content="${version}">`))
      // OS_UPDATE_REQUIRED=1 at build (deploy) time: open pages press for the
      // update and apply it by themselves once nobody is looking.
      const required = /^(1|true|yes)$/i.test(process.env.OS_UPDATE_REQUIRED || '')
      const sw = swSource
        .replace('__VERSION__', version)
        .replace('__REQUIRED__', String(required))
        .replace('"__ASSETS__"', JSON.stringify([...kept, '/icon.svg']))
      writeFileSync(join(dist, 'sw.js'), sw)
      for (const f of assets) {
        if (/\.(js|css|wasm|svg|tflite)$/.test(f)) writeFileSync(join(dist, f + '.gz'), gzipSync(readFileSync(join(dist, f)), { level: 9 }))
      }
    },
  }
}

export default defineConfig({
  plugins: [preact(), offlineShell()],
  define: { __SEG__: JSON.stringify(SEG), __PDFJS__: JSON.stringify(PDFJS) },
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1500,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8600', ws: true },
      '/_matrix': 'http://127.0.0.1:8008',
    },
  },
})
