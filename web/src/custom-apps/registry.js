// Auto-discovers installed custom apps from web/src/custom-apps/<slug>/manifest.js
// and private site-specific apps from web/src/custom-apps/local/<slug>/manifest.js
// (gitignored; populated manually or via OS_CUSTOM_APPS in deploy/deploy.sh).

const builtIn = import.meta.glob('./*/manifest.js', { eager: true })
const local = import.meta.glob('./local/*/manifest.js', { eager: true })

const bySlug = {}
for (const mod of [...Object.values(builtIn), ...Object.values(local)]) {
  const def = mod?.default
  if (def && def.slug && def.name && typeof def.load === 'function') {
    bySlug[def.slug] = def
  }
}

export const installedBySlug = bySlug
export const installedApps = Object.values(bySlug).sort((a, b) => a.name.localeCompare(b.name))
