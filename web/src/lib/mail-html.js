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
      if (ATTRS.has(a.name) || (picture && LOOK_ATTRS.has(a.name))) el.setAttribute(a.name, a.value)
      else if (a.name === 'href' && tag === 'a') {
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
      el.appendChild(d.out.createTextNode(css))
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
