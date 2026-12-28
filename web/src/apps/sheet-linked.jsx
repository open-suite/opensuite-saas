// The dialog that lists the other spreadsheets this one reads (sheet-links.js):
// how each is, choosing which spreadsheet it stands for, and letting go of it.
import { useState } from 'preact/hooks'
import { ExternalLink } from 'lucide-preact'
import { Model } from '@ironcalc/wasm-xlsx'
import { Button, Modal } from '../ui.jsx'
import { navigate } from '../lib/router.js'
import { usedLinks, linkedSpreadsheets, linkProblems, connectLinks, breakLinks } from './sheet-links.js'

export function LinksDialog({ s, onClose }) {
  const [choosing, setChoosing] = useState(null) // the title being pointed at another spreadsheet
  const list = linkedSpreadsheets(usedLinks(s.model))
  const mine = (s.spreadsheets?.() || []).filter((d) => d.id !== s.id)
  const connect = (title, id) => {
    const doc = mine.find((d) => d.id === id)
    if (!doc) return
    setChoosing(null)
    s.act((m) => connectLinks(m, title, { doc: doc.id, title: doc.title }))
    // Choosing it is saying that all the formulas here read may be read.
    const used = s.reads()
    s.askFor(Object.fromEntries(s.links().filter((l) => l.doc === doc.id && used.has(l.key)).map((l) => [l.key, [...used.get(l.key).keys()]])))
  }
  const unlink = (title) => {
    const copy = Model.fromBytes(s.model.toBytes(), 'en')
    s.act((m) => breakLinks(m, title, copy))
    copy.free()
  }
  return (
    <Modal title="Linked spreadsheets" onClose={onClose} width={560} footer={<Button kind="primary" onClick={onClose}>Done</Button>}>
      <p class="muted sl-how">To read a cell of another spreadsheet, type its name in brackets and the sheet: <code>='[Rates]Jan'!C9</code>. It follows that spreadsheet, and everyone who can open this one sees the value.</p>
      {list.length > 0 && (
        <div class="card sl-list">
          {list.map((l) => (
            <div class="list-row" key={l.title}>
              <div class="grow sl-what">
                <div class="ellipsis">{l.title}</div>
                <div class="sub">{l.problem ? linkProblems[l.problem] : l.tabs.join(', ')}</div>
                {choosing === l.title && (
                  <select class="select" aria-label={`Spreadsheet to read as ${l.title}`} value="" onChange={(e) => connect(l.title, e.target.value)}>
                    <option value="" disabled>Choose a spreadsheet</option>
                    {mine.map((d) => <option key={d.id} value={d.id}>{d.title || 'Untitled'}</option>)}
                  </select>
                )}
              </div>
              {l.doc && l.problem !== 'gone' && <Button icon={ExternalLink} onClick={() => navigate('/s/' + l.doc)}>Open</Button>}
              {s.canEdit && <Button onClick={() => setChoosing(choosing === l.title ? null : l.title)}>{l.doc ? 'Change' : 'Connect'}</Button>}
              {s.canEdit && <Button onClick={() => unlink(l.title)}>Keep values only</Button>}
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}
