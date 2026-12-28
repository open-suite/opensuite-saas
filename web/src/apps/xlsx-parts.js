// What the readers and writers of an Excel file's parts share: escaping,
// relationships between parts, content types, and finding elements. Used by
// sheet-xlsx.js, xlsx-charts.js and xlsx-notes.js.

export const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
export const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
export const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

export const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
export const unxml = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&')

// --- writing -----------------------------------------------------------------

export function insertBefore(text, re, add) {
  const at = text.search(re)
  return at < 0 ? text : text.slice(0, at) + add + text.slice(at)
}

export const rels = (list) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.join('')}</Relationships>`
export const relsPath = (path) => path.replace(/[^/]+$/, (f) => `_rels/${f}.rels`)

// addRel gives a part a relationship to another (target as the part names
// it), keeping those it has, and returns its id. type is the last word of
// the relationship's address ("drawing").
export async function addRel(zip, path, type, target) {
  const file = relsPath(path)
  const old = await zip.file(file)?.async('string')
  const ids = new Set([...(old || '').matchAll(/\bId="([^"]+)"/g)].map((x) => x[1]))
  let n = 1
  while (ids.has('rId' + n)) n++
  const rel = `<Relationship Id="rId${n}" Type="${NS_R}/${type}" Target="${target}"/>`
  zip.file(file, old ? old.replace('</Relationships>', rel + '</Relationships>') : rels([rel]))
  return 'rId' + n
}

// addTypes declares the content types of new parts, each once.
export async function addTypes(zip, types) {
  const text = await zip.file('[Content_Types].xml').async('string')
  const add = [...new Set(types)].filter((t) => !text.includes(t))
  if (add.length) zip.file('[Content_Types].xml', text.replace('</Types>', add.join('') + '</Types>'))
}

// --- reading -----------------------------------------------------------------
//
// Other programs write the same parts with other namespace prefixes (or
// none), so elements are matched by local name.

export const P = '(?:[A-Za-z_][\\w.-]*:)?'
export const attr = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag || '')?.[1] ?? null
export const relId = (tag) => /\s[\w.-]+:id="([^"]+)"/.exec(tag || '')?.[1] ?? null
// The first element of that name: [whole, inner] (inner '' when empty).
export function child(text, tag) {
  const x = new RegExp(`<(${P})${tag}(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</\\1${tag}>)`).exec(text || '')
  return x ? [x[0], x[2] || ''] : null
}
export const all = (text, tag) => [...(text || '').matchAll(new RegExp(`<(${P})${tag}(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</\\1${tag}>)`, 'g'))].map((x) => [x[0], x[2] || ''])
export const valOf = (text, tag) => attr(new RegExp(`<${P}${tag}(?=[\\s/>])[^>]*>`).exec(text || '')?.[0], 'val')

// Resolves a relationship target against the part that names it.
export function resolve(from, target) {
  if (target.startsWith('/')) return target.slice(1)
  const parts = from.split('/').slice(0, -1)
  for (const p of target.split('/')) {
    if (p === '..') parts.pop()
    else if (p !== '.') parts.push(p)
  }
  return parts.join('/')
}

// relTargets lists the parts a part refers to, all or of one type. Which part
// is what follows from the type; programs name the files as they like.
export async function relTargets(zip, path, type) {
  const text = await zip.file(relsPath(path))?.async('string')
  const out = new Map()
  for (const r of (text || '').matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(r[0], 'Id')
    const t = attr(r[0], 'Target')
    if (type && !attr(r[0], 'Type')?.endsWith('/' + type)) continue
    if (id && t && attr(r[0], 'TargetMode') !== 'External') out.set(id, resolve(path, unxml(t)))
  }
  return out
}
