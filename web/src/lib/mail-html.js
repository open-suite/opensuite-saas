// A message's HTML, made safe to show and to quote. It was written by a
// stranger, so none of its markup is passed on. It is parsed into a document
// of its own, where nothing runs or loads, and what leaves here is a new tree
// built from that one:
//   - elements on a list, made here by name;
//   - attributes on a list, with values that were checked;
//   - text, as text.
// Comments, scripts, noscript, templates, frames, forms, svg and math have
// no way through, whatever a parser makes of them, and the parsed tree is
// never edited and written out again for another parser to read differently.
// tests/e2e-mail-html.cjs runs hostile messages through this file in a
// browser, under the app's own Content-Security-Policy.

const HTML = 'http://www.w3.org/1999/xhtml'
const set = (words) => new Set(words.split(' '))

// The elements of a message's text.
const TAGS = set('a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del details dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i ins kbd li main mark nav ol p pre q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead tr tt u ul var wbr')
// How it looks: kept for reading, in the message's own frame.
const LOOK_TAGS = set('img style')
// Anything else on neither list is passed over and what it holds is read on
// (a <span> of a kind we do not know still holds text). These are left out
// with everything inside: what they hold is not the message's text.
const LEFT_OUT = set('script style noscript template iframe frame frameset noframes noembed object embed applet form input button select option optgroup datalist textarea head title meta link base audio video canvas map area source track dialog')

// Attributes that only lay text out; none takes an address.
const ATTRS = set('align valign width height border cellpadding cellspacing bgcolor color face size colspan rowspan span nowrap start reversed type value dir lang title datetime open scope abbr')
// A quote sits in the app's own page, so it gets no style, class or id: they
// could dress it as part of the app, or name it to the page's scripts.
const LOOK_ATTRS = set('style class id alt hspace vspace')

// A link goes to the web, a mailbox or a telephone, and nowhere else: no
// scheme that runs, and no relative address, which would be one of this site.
function link(value) {
  const to = value.trim()
  return /^(?:https?:\/\/|mailto:|tel:)/i.test(to) ? to : ''
}

// A form answers for its fields by name and a document for its pictures and
// forms: <input name="attributes"> stands in for form.attributes, <img
// name="body"> for document.body. The parsed tree is therefore read through
// the DOM's own getters, which no markup can stand in for.
const reader = (proto, name) => {
  const { get } = Object.getOwnPropertyDescriptor(proto, name)
  return (node) => get.call(node)
}
let dom
const tools = () => (dom ??= {
  body: reader(Document.prototype, 'body'),
  kids: reader(Node.prototype, 'childNodes'),
  kind: reader(Node.prototype, 'nodeType'),
  text: reader(Node.prototype, 'textContent'),
  space: reader(Element.prototype, 'namespaceURI'),
  tag: reader(Element.prototype, 'localName'),
  attrs: reader(Element.prototype, 'attributes'),
  // The new tree is made in an empty document without a window: nothing in
  // it loads or runs until the nodes are put in a page.
  out: document.implementation.createHTMLDocument(''),
})

// cleanCss removes CSS constructs that can trigger network requests
// (url(), @import), run legacy script expressions, or redress the frame
// (position: fixed/sticky).
function cleanCss(css) {
  return css
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    .replace(/\burl\s*\([^)]*\)/gi, 'none')
    .replace(/\bexpression\s*\([^)]*\)/gi, 'none')
    .replace(/\bposition\s*:\s*(?:fixed|sticky)\b/gi, 'position:static')
}

// copy builds, under `to`, what the nodes inside `from` may leave behind.
// picture is set when the message is read rather than quoted: it answers
// the address a picture may load from ('' for none).
function copy(from, to, picture) {
  const d = dom
  for (const node of d.kids(from)) {
    const kind = d.kind(node)
    if (kind === 3) to.appendChild(d.out.createTextNode(d.text(node)))
    if (kind !== 1 || d.space(node) !== HTML) continue
    const tag = d.tag(node)
    if (!TAGS.has(tag) && !(picture && LOOK_TAGS.has(tag))) {
      if (!LEFT_OUT.has(tag)) copy(node, to, picture)
      continue
    }
    const el = d.out.createElement(tag)
    for (const a of d.attrs(node)) {
      if (ATTRS.has(a.name) || (picture && LOOK_ATTRS.has(a.name))) {
        el.setAttribute(a.name, a.name === 'style' ? cleanCss(a.value) : a.value)
      } else if (a.name === 'href' && tag === 'a') {
        const href = link(a.value)
        if (href) el.setAttribute('href', href)
      } else if (picture && ((a.name === 'src' && tag === 'img') || a.name === 'background')) {
        const src = picture(a.value.trim())
        if (src) el.setAttribute(a.name, src)
      } else if (picture && a.name === 'name' && tag === 'a') el.setAttribute('name', a.value)
    }
    if (picture && tag === 'a') {
      el.setAttribute('target', '_blank')
      el.setAttribute('rel', 'noopener noreferrer')
    }
    if (tag === 'style') {
      // A style sheet is text that ends at its own closing tag; one that
      // holds that tag would end early when written out as HTML.
      const css = d.text(node)
      if (/<\/style/i.test(css)) continue
      el.appendChild(d.out.createTextNode(cleanCss(css)))
    } else copy(node, el, picture)
    to.appendChild(el)
  }
}

function clean(html, picture) {
  const d = tools()
  const made = d.out.createDocumentFragment()
  const body = html && d.body(new DOMParser().parseFromString(html, 'text/html'))
  if (body) copy(body, made, picture)
  return made
}

// mailNodes is a message's text as nodes to put in a page of the app (a
// quote in a reply, a draft taken up again): text and its structure, no
// pictures and no styles.
export const mailNodes = (html) => clean(html)

// mailHtml is the same as HTML. With picture (see copy) it is the message as
// it is read: its styles and pictures too, for a frame of its own.
export function mailHtml(html, picture) {
  const box = tools().out.createElement('div')
  box.appendChild(clean(html, picture))
  return box.innerHTML
}

// --- reader view -------------------------------------------------------------

// readerHtml is a message as plain reading matter: its text, headings,
// lists, links, quotes and tables of figures, in the order they stand, and
// none of its colours, sizes, columns or empty space. It is made from the
// tree mailHtml would show, so nothing gets in that way that could not before.
const BLOCKS = set('address article aside center dd details div dl dt figcaption figure footer header main nav section summary caption col colgroup tbody td tfoot th thead tr')
const KEPT = set('a b blockquote br cite code del em h1 h2 h3 h4 h5 h6 hr i ins kbd li mark ol p pre q s samp strike strong sub sup u ul')
// A line shown in the message list and hidden in the message, and the like.
const hidden = (el) => /(?:^|[;\s])(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|(?:max-height|font-size|opacity)\s*:\s*0(?:px|em|pt|%)?\s*(?:!|;|$))/i.test(el.getAttribute('style') || '')
const boldStyle = (el) => /font-weight\s*:\s*(?:bold|[6-9]00)/i.test(el.getAttribute('style') || '')
const words = (el) => el.textContent.replace(/[\s\u00a0]+/g, ' ').trim()
const says = (el) => !!words(el) || !!el.querySelector('img,hr')

function make(tag, from) {
  const el = dom.out.createElement(tag)
  const dir = from?.getAttribute('dir')
  if (dir) el.setAttribute('dir', dir)
  return el
}

// tableOf answers a table of figures (an invoice's lines) as a table, and
// null for one that only places things on the page, as most mail uses them.
function tableOf(table) {
  if (table.querySelector('table')) return null
  const rows = [...table.rows].filter((r) => !hidden(r)).map((r) => [...r.cells]).filter((cells) => cells.some((c) => words(c)))
  const cells = rows.flat()
  const wide = rows.filter((r) => r.filter((c) => words(c)).length > 1).length
  if (wide < 2 || wide < rows.length * 0.6 || cells.some((c) => words(c).length > 160)) return null
  const out = make('table', table)
  for (const row of rows) {
    const tr = out.appendChild(make('tr'))
    for (const cell of row) {
      const td = tr.appendChild(make(cell.localName, cell))
      for (const a of ['colspan', 'rowspan']) if (cell.hasAttribute(a)) td.setAttribute(a, cell.getAttribute(a))
      plain(cell, td)
    }
  }
  // Wider than the screen, it scrolls by itself.
  const box = make('div')
  box.className = 'wide'
  box.appendChild(out)
  return box
}

// addBreak keeps a line break, but not one that opens a block nor a third
// in a row: those were there for the space.
function addBreak(to) {
  let run = 0
  for (let n = to.lastChild; n; n = n.previousSibling) {
    if (n.nodeType === 3 && !n.data.trim()) continue
    if (n.localName !== 'br') break
    run++
  }
  if (run < 2 && says(to)) to.appendChild(make('br'))
}

function plain(from, to) {
  for (const n of from.childNodes) {
    if (n.nodeType === 3) {
      // Runs of blanks, and of the invisible characters that pad a preview.
      const text = from.localName === 'pre' ? n.data : n.data.replace(/(?:[\u00ad\u034f\u2007\u200b-\u200d\ufeff][\s\u00a0]*){4,}/g, ' ').replace(/[\s\u00a0]{2,}/g, ' ')
      if (text) to.appendChild(dom.out.createTextNode(text))
      continue
    }
    const tag = n.localName
    if (tag === 'style' || hidden(n)) continue
    if (tag === 'br') {
      addBreak(to)
      continue
    }
    if (tag === 'img') {
      const alt = (n.getAttribute('alt') || '').trim()
      if (/^[0-3](?:px)?$/.test(n.getAttribute('width') || '') || /^[0-3](?:px)?$/.test(n.getAttribute('height') || '')) continue // a spacer, or one that counts readers
      if (n.getAttribute('src')) {
        const img = to.appendChild(make('img'))
        img.setAttribute('src', n.getAttribute('src'))
        img.setAttribute('alt', alt)
        if (/^\d+$/.test(n.getAttribute('width') || '')) img.setAttribute('width', n.getAttribute('width'))
      } else if (alt) to.appendChild(dom.out.createTextNode(' ' + alt + ' '))
      continue
    }
    if (tag === 'table') {
      const table = tableOf(n)
      if (table) {
        to.appendChild(table)
        continue
      }
      for (const row of n.rows) {
        if (hidden(row)) continue
        const made = [...row.cells].filter((c) => !hidden(c)).map((c) => {
          const div = make('div', c)
          div.className = 'part'
          plain(c, div)
          return div
        }).filter(says)
        // A label and its value side by side stay on one line.
        if (made.length > 1 && made.every((c) => !c.querySelector('div,p,ul,ol,table,h1,h2,h3,h4,h5,h6,br,img')) && made.reduce((sum, c) => sum + words(c).length, 0) <= 80) {
          for (const c of made.slice(1)) made[0].append(' ', ...c.childNodes)
          made.length = 1
        }
        to.append(...made)
      }
      continue
    }
    if (tag === 'hr') {
      to.appendChild(make('hr'))
      continue
    }
    const block = BLOCKS.has(tag)
    if (!block && !KEPT.has(tag)) {
      if (!boldStyle(n)) {
        plain(n, to) // a span or a font: what it holds
        continue
      }
    }
    const el = make(block ? 'div' : KEPT.has(tag) ? tag : 'b', n)
    if (tag === 'a') for (const a of ['href', 'target', 'rel']) if (n.hasAttribute(a)) el.setAttribute(a, n.getAttribute(a))
    if (tag === 'ol') for (const a of ['start', 'type']) if (n.hasAttribute(a)) el.setAttribute(a, n.getAttribute(a))
    plain(n, el)
    if (says(el)) to.appendChild(el)
    else if (el.textContent) to.appendChild(dom.out.createTextNode(' '))
  }
}

export function readerHtml(html, picture) {
  const from = clean(html, picture)
  const box = dom.out.createElement('div')
  plain(from, box)
  // Bold for a whole paragraph, or most of the message, is a look and not a
  // stress on anything.
  const bold = [...box.querySelectorAll('b,strong')]
  const most = bold.filter((el) => !el.parentElement.closest('b,strong')).reduce((sum, el) => sum + words(el).length, 0) > words(box).length / 2
  for (const el of bold) if (most || words(el).length > 80) el.replaceWith(...el.childNodes)
  return box.innerHTML
}
