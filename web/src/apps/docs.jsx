// What documents of every kind share: their icon, turning an uploaded file
// into one, and the dialog for sharing. The list they live in is the
// drive (apps/files.jsx).
import { useState } from 'preact/hooks'
import { FileText, Table2, Presentation, Lock, Building2, Globe, Copy, Users } from 'lucide-preact'
import { org, people, peopleById, groups, groupsById, toast } from '../lib/store.js'
import { navigate } from '../lib/router.js'
import { createDoc, docPath, shareDoc, convert } from '../lib/docs.js'
import { post } from '../lib/api.js'
import { viaFolders } from '../lib/files.js'
import { during } from '../lib/progress.js'
import { fold } from '../lib/search.js'
import { cx, pickFile, copyText } from '../lib/util.js'
import { Avatar, Button, Modal, Field } from '../ui.jsx'

// One icon per kind of document; a new editor adds its line here.
export const kindIcons = { doc: FileText, sheet: Table2, slides: Presentation }

export function KindIcon({ kind }) {
  const Icon = kindIcons[kind] || FileText
  return <span class={cx('kind-icon', 'kind-' + kind)}><Icon size={17} /></span>
}

// importFile asks for a Word, OpenDocument, Markdown, Excel, CSV or PowerPoint
// file and turns it into a new document, spreadsheet or presentation.
export async function importFile(folder = '') {
  const file = await pickFile('.docx,.odt,.md,.txt,.xlsx,.ods,.csv,.pptx')
  if (file) await importBlob(file, folder)
}

let imports = 0

// textToHtml makes plain text a document on this device: a blank line
// starts a paragraph, a single line break stays one.
export function textToHtml(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n/).filter((p) => p.trim()).map((p) => '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>').join('')
}

// importBlob does the same for a file already in hand. How far it is shows
// at the bottom of the window: the menu that started it has closed.
export const importBlob = (file, folder = '') =>
  during('import:' + ++imports, { doing: 'Importing', name: file.name, place: 'toast' }, async (on) => {
    openImport(await readImport(file, null, on), folder)
  })

// textHtml is a text document's conversion: plain text on this device,
// Word, OpenDocument and Markdown by the server.
export async function textHtml(file, onProgress) {
  const ext = file.name.split('.').pop().toLowerCase()
  return ext === 'txt' ? textToHtml(await file.text()) : (await convert(ext === 'markdown' ? 'md' : ext, 'html', file, onProgress)).text()
}

// readImport makes everything a new document needs from a file, without
// making the document: { kind, title, snapshot, keep(id), skipped } (skipped:
// what the file holds that has no place here, in words). The spreadsheet
// and presentation are read on this device; a text document is its
// conversion (textHtml, or html when that is done already) on a throwaway
// editor. Mail does this as soon as an attachment's card shows, so a click
// only opens the result.
export async function readImport(file, html = null, onProgress) {
  const ext = file.name.split('.').pop().toLowerCase()
  // "Staff-handbook.docx" is "Staff handbook"; a document's own first
  // heading wins over its file name.
  const title = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim()
  if (ext === 'pptx') {
    const { readDeck } = await import('./slides-core.js')
    const deck = await readDeck(file)
    return { kind: 'slides', title, snapshot: deck.snapshot, keep: deck.keep }
  }
  if (ext === 'xlsx' || ext === 'ods' || ext === 'csv') {
    // The spreadsheet engine reads these itself, on this device.
    const sheet = await import('./sheet.jsx')
    const { bytes, skipped, linked, send } = ext === 'csv'
      ? { bytes: await sheet.csvToSnapshot(await file.text(), title) }
      : ext === 'ods'
        ? { bytes: await sheet.odsToSnapshot(new Uint8Array(await file.arrayBuffer()), title) }
        : await sheet.xlsxToSnapshot(new Uint8Array(await file.arrayBuffer()), title)
    return { kind: 'sheet', title, skipped, links: linked ? { all: true } : null, snapshot: await toBase64(new Blob([bytes])), keep: (id) => { sheet.keepImported(id, bytes); send?.() } }
  }
  html ??= await textHtml(file, onProgress)
  const heading = new DOMParser().parseFromString(html, 'text/html').querySelector('h1')?.textContent.replace(/\s+/g, ' ').trim()
  const editor = await import('./editor.jsx')
  const state = editor.importState(html)
  return { kind: 'doc', title: heading || title, snapshot: await toBase64(new Blob([state])), keep: (id) => editor.keepImported(id, state) }
}

// openImport opens what readImport made as a new document at once, the
// server learning of it behind (create is lib/docs createDoc or one with its
// shape). It returns createDoc's { doc, saved }. links is what to ask of the
// server for a spreadsheet that reads others (server/links.go).
export function openImport(made, folder = '', create = createDoc) {
  const out = create(made.kind, { title: made.title, folder, snapshot: made.snapshot })
  made.keep(out.doc.id)
  navigate(docPath(out.doc))
  if (made.skipped?.length) toast(`This file has parts that can't be shown here and were left out: ${made.skipped.slice(0, 6).join(', ')}${made.skipped.length > 6 ? ` and ${made.skipped.length - 6} more` : ''}.`)
  if (made.links) out.saved.then(() => post(`/api/docs/${out.doc.id}/links`, made.links)).then(({ links }) => sayLinks(links), () => {})
  return out
}

function sayLinks(links) {
  const names = (list) => [...new Set(list.map((l) => l.title))].map((t) => `“${t}”`).join(', ')
  const here = names(links.filter((l) => !l.problem))
  const not = names(links.filter((l) => l.problem))
  if (here || not) toast([here && `Linked to ${here}.`, not && `Not linked to ${not}: the last values are kept. Bring those files in too, or choose them under Data > Linked spreadsheets.`].filter(Boolean).join(' '))
}

// copyDoc opens a copy of a document, made from its state on this device
// and kept by its app's keep(id).
export function copyDoc(doc, state, keep, links = null) {
  const title = `Copy of ${doc.title || 'Untitled'}`.slice(0, 200)
  // Encoding a large one takes longer than opening it, so that comes after.
  const send = async (body) => post('/api/docs', { ...body, snapshot: await toBase64(new Blob([state])) })
  openImport({ kind: doc.kind, title, keep, links }, doc.role === 'owner' ? doc.folder : '', (kind, o) => createDoc(kind, { ...o, send }))
}

export function toBase64(file) {
  return new Promise((resolve) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result.split(',')[1])
    r.readAsDataURL(file)
  })
}

const roleNames = { owner: 'Owner', edit: 'Can edit', comment: 'Can comment', view: 'Can view' }
// A share names a person (user) or a group (group); key tells them apart.
const shareKey = (s) => (s.group ? 'g:' + s.group : 'u:' + s.user)

// who is the person or group a share names, in one shape for the list.
function who(s) {
  if (s.group) {
    const g = groupsById.value[s.group]
    return g && { key: shareKey(s), group: g.id, name: g.name, sub: `${g.email} · ${g.members.length} ${g.members.length === 1 ? 'member' : 'members'}` }
  }
  const p = peopleById.value[s.user]
  return p && { key: shareKey(s), user: p.id, name: p.name, sub: p.email }
}

function WhoIcon({ w, size = 28 }) {
  return w.group
    ? <span class="share-gicon" style={{ width: size + 'px', height: size + 'px' }}><Users size={Math.round(size * 0.55)} /></span>
    : <Avatar name={w.name} id={w.user} size={size} />
}

// ShareDialog works for anything with an owner, a general access setting and
// a list of people and groups: a document (the default) or, given save, a
// file or folder. link adds "anyone with the link": { url, toggle(on) }.
// Everyone who can open it through the folders above is listed too, marked
// with the folder. Changes show at once and reach the server behind (save).
export function ShareDialog({ doc, onClose, save = (change) => shareDoc(doc, change), link, note }) {
  const mine = doc.role === 'owner'
  const roles = doc.kind === 'doc' ? ['edit', 'comment', 'view'] : ['edit', 'view']
  const [query, setQuery] = useState('')
  const [pick, setPick] = useState(0)
  const [role, setRole] = useState('edit')
  const shared = doc.shares || []
  const via = viaFolders(doc.folder ?? doc.parent ?? '', doc.owner)
  const setShares = (shares) => save({ shares })
  const owner = peopleById.value[doc.owner]
  const copy = async () => toast((await copyText(link.url)) ? 'Link copied' : "The link couldn't be copied.")
  // Who can still be added: active people and groups not listed already.
  const listed = new Set([`u:${doc.owner}`, ...shared.map(shareKey), ...via.map(shareKey)])
  const q = fold(query.trim())
  // Completion while there is text in the field. It does not follow focus,
  // so the dialog never changes size under a click elsewhere in it.
  const options = !mine || !q ? [] : [
    ...people.value.filter((p) => p.status === 'active').map((p) => who({ user: p.id })),
    ...groups.value.map((g) => who({ group: g.id })),
  ].filter((w) => w && !listed.has(w.key) && (fold(w.name).includes(q) || fold(w.sub).includes(q))).slice(0, 6)
  const add = (w) => {
    setShares([...shared, w.group ? { group: w.group, role } : { user: w.user, role }])
    setQuery('')
    setPick(0)
  }
  const keys = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setPick(Math.min(options.length - 1, pick + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setPick(Math.max(0, pick - 1)) }
    else if (e.key === 'Enter' && options[pick]) { e.preventDefault(); add(options[pick]) }
    else if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery('') }
  }
  return (
    <Modal title={mine ? `Share "${doc.title || 'Untitled'}"` : `Who has access to "${doc.title || 'Untitled'}"`} onClose={onClose} footer={<Button kind="primary" onClick={onClose}>Done</Button>}>
      <Field label="General access">
        <div class="row" style={{ flexWrap: 'wrap' }}>
          <button class={cx('btn', doc.access === 'private' && 'btn-primary')} disabled={!mine} onClick={() => save({ access: 'private' })}><Lock size={15} /> Only people added</button>
          <button class={cx('btn', doc.access === 'org' && 'btn-primary')} disabled={!mine} onClick={() => save({ access: 'org' })}><Building2 size={15} /> Everyone at {org.value.name}</button>
        </div>
      </Field>
      {note && <p class="muted" style={{ fontSize: 13 }}>{note}</p>}
      {mine && (
        <div class="share-add">
          <div class="row">
            <input class="input grow" value={query} placeholder="Add people or groups" aria-label="Add people or groups" autocomplete="off"
              role="combobox" aria-expanded={options.length > 0}
              onInput={(e) => { setQuery(e.target.value); setPick(0) }} onKeyDown={keys} />
            <select class="select" style={{ width: 130 }} value={role} aria-label="Role for who you add" onChange={(e) => setRole(e.target.value)}>
              {roles.map((r) => <option value={r} key={r}>{roleNames[r]}</option>)}
            </select>
          </div>
          {options.length > 0 && (
            <div class="card share-options" role="listbox">
              {options.map((w, i) => (
                <button type="button" key={w.key} role="option" aria-selected={i === pick} class={cx('list-row', i === pick && 'hot')}
                  onPointerDown={(e) => { e.preventDefault(); add(w) }} onPointerEnter={() => setPick(i)}>
                  <WhoIcon w={w} size={24} />
                  <span class="ellipsis">{w.name}</span>
                  <span class="muted ellipsis grow">{w.sub}</span>
                </button>
              ))}
            </div>
          )}
          {q && options.length === 0 && <p class="muted" style={{ fontSize: 13, margin: '6px 2px 0' }}>No one by that name, or they are on the list already.</p>}
        </div>
      )}
      <div class="field">
        <span class="field-label">People and groups</span>
        <div class="card share-list">
          {owner && (
            <div class="list-row">
              <Avatar name={owner.name} id={owner.id} size={28} />
              <span class="grow ellipsis">{owner.name}</span>
              <span class="muted">Owner</span>
            </div>
          )}
          {shared.map((s) => {
            const w = who(s)
            if (!w) return null
            const key = shareKey(s)
            return (
              <div class="list-row" key={key} data-share={key}>
                <WhoIcon w={w} />
                <span class="grow ellipsis">{w.name}{w.group && <span class="muted"> · group</span>}</span>
                <select class="select" style={{ width: 130 }} disabled={!mine} value={s.role} aria-label={`Role of ${w.name}`} onChange={(e) => {
                  if (e.target.value === 'remove') setShares(shared.filter((x) => shareKey(x) !== key))
                  else setShares(shared.map((x) => (shareKey(x) === key ? { ...x, role: e.target.value } : x)))
                }}>
                  {roles.map((r) => <option value={r} key={r}>{roleNames[r]}</option>)}
                  <option value="remove">Remove</option>
                </select>
              </div>
            )
          })}
          {via.map((s) => {
            const w = who(s)
            if (!w) return null
            return (
              <div class="list-row" key={'via:' + w.key} data-via={w.key}>
                <WhoIcon w={w} />
                <span class="grow ellipsis">{w.name}<span class="muted"> · via "{s.from}"</span></span>
                <span class="muted">{roleNames[s.role] || roleNames.edit}</span>
              </div>
            )
          })}
        </div>
      </div>
      {link && mine && (
        <Field label="Anyone with the link" hint={link.url ? 'Anyone who has this link can view and download, without an account.' : 'Off. Only the people above can open this.'}>
          <div class="row" style={{ flexWrap: 'wrap' }}>
            {link.url && <input class="input grow" readOnly value={link.url} onFocus={(e) => e.target.select()} aria-label="Public link" />}
            {link.url && <Button icon={Copy} onClick={copy}>Copy</Button>}
            <Button icon={link.url ? Lock : Globe} onClick={() => link.toggle(!link.url)}>{link.url ? 'Switch off' : 'Create a public link'}</Button>
          </div>
        </Field>
      )}
    </Modal>
  )
}
