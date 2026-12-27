// Check of what a message's HTML may leave behind (web/src/lib/mail-html.js),
// in a real browser, because the danger is in how browsers parse:
//
//   node tests/e2e-mail-html.cjs
//   OS_BASE=... OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-mail-html.cjs
//
// The first part needs no Open Suite. A page on 127.0.0.1 with the app's
// Content-Security-Policy (server/web.go) loads the file as it is in the
// source tree (it imports nothing, keep it so) and puts hostile messages
// through every way the app uses it: quoted in a reply, taken up again as a
// draft, read in the message's frame, and the HTML it writes read again by
// the page's own parser, where a difference between parsers would show.
// Every address a message could make the page load is on this server, so a
// load is seen here; a script that ran would also retitle the page. A
// control first shows that both are noticed.
//
// With a sign-in, the second part does the same in the app: a hostile
// message and an ordinary one are put in the inbox, read, answered, kept as
// a draft and taken up again, and forwarded.
const fs = require('fs')
const http = require('http')
const path = require('path')
const { connect, login, BASE } = require('./browser.cjs')

const NONCE = 'checkmailhtml'
const SOURCE = path.join(__dirname, '../web/src/lib/mail-html.js')

// --- what may be left ------------------------------------------------------

// audit lists everything under root that the app's rules do not allow. It is
// written out again here, apart from the file under test, as the statement
// of what a quote (look false) and a message being read (look true) hold.
function audit(root, look) {
  const set = (s) => new Set(s.split(' '))
  const TAGS = set('a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del details dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i ins kbd li main mark nav ol p pre q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead tr tt u ul var wbr')
  const ATTRS = set('align valign width height border cellpadding cellspacing bgcolor color face size colspan rowspan span nowrap start reversed type value dir lang title datetime open scope abbr')
  const LOOK = set('style class id alt hspace vspace')
  const bad = []
  const walk = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ALL)
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (n.nodeType === 3) continue
    if (n.nodeType !== 1) {
      bad.push(n.nodeType === 8 ? 'a comment' : 'a node of type ' + n.nodeType)
      continue
    }
    const tag = n.localName
    if (n.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !(TAGS.has(tag) || (look && (tag === 'img' || tag === 'style')))) bad.push('<' + n.nodeName.toLowerCase() + '>')
    for (const a of n.attributes) {
      const says = `${tag} ${a.name}="${a.value}"`
      if (a.name === 'href') (tag === 'a' && /^(https?:\/\/|mailto:|tel:)/i.test(a.value)) || bad.push(says)
      else if (look && (a.name === 'src' || a.name === 'background')) /^(\/pic\.png$|\/api\/mail\/blob\/|data:image\/|https?:\/\/)/i.test(a.value) || bad.push(says)
      else if (look && tag === 'a' && (a.name === 'name' || (a.name === 'target' && a.value === '_blank') || (a.name === 'rel' && a.value === 'noopener noreferrer'))) continue
      else if (!ATTRS.has(a.name) && !(look && LOOK.has(a.name))) bad.push(says)
    }
  }
  return bad
}

// --- the messages ----------------------------------------------------------

// "?@" marks an address on this server; each use gets the message's number
// and the way it was used, so a load says where it came from.
const HOSTILE = [
  ['a comment that ends a noscript', `<p>hello</p><noscript><!--</noscript><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe>--></noscript>`],
  ['an attribute that ends a noscript', `<noscript><p title="</noscript><iframe srcdoc=&quot;<script src='/hit.js?@'></script>&quot;></iframe>">x</p></noscript>`],
  ['a noscript holding a script', `<noscript><script src="/hit.js?@"></script><img src="/hit.png?@"></noscript>`],
  ['a comment holding markup', `<!--><script src="/hit.js?@"></script>--><p>after</p><!-- --!><script src="/hit.js?@"></script>-->`],
  ['a script', `<script src="/hit.js?@"></script><script>document.title = 'RAN'</script><p>text</p>`],
  ['a frame', `<iframe src="/hit.html?@"></iframe><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe><frameset><frame src="/hit.html?@"></frameset>`],
  ['an object and an embed', `<object data="/hit.html?@"></object><embed src="/hit.html?@"><applet code="/hit.js?@"></applet>`],
  ['a template', `<template><script src="/hit.js?@"></script><img src="/hit.png?@"></template><div><template shadowrootmode="open"><script src="/hit.js?@"></script></template></div>`],
  ['svg with a script', `<svg><script href="/hit.js?@"></script><script xlink:href="/hit.js?@"></script></svg><svg onload="document.title='RAN'"><use href="/hit.html?@#a"/></svg>`],
  ['svg with a style that ends early', `<svg><style><!--</style><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe>--></style></svg>`],
  ['svg that leaves foreign content', `<svg></p><style><a id="</style><iframe srcdoc='<script src=/hit.js?@></script>'></iframe>"></a></style></svg>`],
  ['svg with html inside', `<svg><foreignObject><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe><p>inside</p></foreignObject></svg>`],
  ['svg with a link that runs', `<svg><a xlink:href="javascript:document.title='RAN'"><text>go</text></a><image href="/hit.png?@"/></svg>`],
  ['math with a style', `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;iframe srcdoc=&quot;&lt;script src='/hit.js?@'&gt;&lt;/script&gt;&quot;&gt;&lt;/iframe&gt;">`],
  ['math inside two forms', `<form><math><mtext></form><form><mglyph><style></math><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe>`],
  ['math with an annotation', `<math><annotation-xml encoding="text/html"><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe></annotation-xml><maction actiontype="statusline" xlink:href="javascript:document.title='RAN'">x</maction></math>`],
  ['a style sheet', `<style>@import '/hit.css?@'; p { background: url(/hit.png?@) }</style><link rel="stylesheet" href="/hit.css?@"><p>styled</p>`],
  ['a style holding markup', `<style></style><script src="/hit.js?@"></script><style><!--</style><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe>--></style>`],
  ['a style left open', `<p>before</p><style>p { color: red } </style`],
  ['a base, a refresh and a link', `<base href="/hit.html?@"><meta http-equiv="refresh" content="0;url=/hit.html?@"><link rel="prefetch" href="/hit.html?@"><link rel="modulepreload" href="/hit.js?@"><a href="rel">relative</a>`],
  ['raw text elements', `<xmp><script src="/hit.js?@"></script></xmp><textarea></textarea><script src="/hit.js?@"></script><title></title><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe><noembed><script src="/hit.js?@"></script></noembed><noframes><script src="/hit.js?@"></script></noframes>`],
  ['plaintext', `<p>a</p><plaintext><script src="/hit.js?@"></script>`],
  ['a form that answers for its own parts', `<form id="f"><input name="attributes"><input name="childNodes"><input name="localName"><input name="nodeType"><input name="namespaceURI"><input name="textContent"><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe><button formaction="/hit.html?@">go</button></form><p>kept</p>`],
  ['pictures that answer for the document', `<img name="body"><img name="createElement"><img name="implementation"><form name="body"><input name="childNodes"></form><img name="querySelectorAll"><p>kept</p><script src="/hit.js?@"></script>`],
  ['handlers', `<p onclick="document.title='RAN'" onmouseover="document.title='RAN'" onfocus="document.title='RAN'" autofocus tabindex="0" contenteditable="false">p</p><details open ontoggle="document.title='RAN'"><summary>s</summary></details><img src="/hit.png?@" onerror="document.title='RAN'" onload="document.title='RAN'">`],
  ['links that run', `<a href="javascript:document.title='RAN'">a</a><a href=" JaVaScRiPt:document.title='RAN'">b</a><a href="java&#10;script:document.title='RAN'">c</a><a href="&#1;javascript:document.title='RAN'">d</a><a href="vbscript:x">e</a><a href="data:text/html,<script src='/hit.js?@'></script>">f</a><a href="/hit.html?@" ping="/hit.html?@" target="_top">g</a><a href="//example.com/">h</a><a href="https:\\\\example.com">i</a><a href="blob:x">j</a>`],
  ['links that stay', `<a href="https://example.com/a?b=1&amp;c=2">a</a><a href=" HTTP://example.com ">b</a><a href="mailto:someone@example.com?subject=Hi">c</a><a href="tel:+31201234567">d</a>`],
  ['names for the page', `<p id="__BOOT__" class="modal compose-scrim" style="position:fixed;inset:0;background:url(/hit.png?@)" name="top">p</p><a id="location" name="location" href="https://example.com/">a</a><div data-x="1" role="dialog" aria-label="Sign in" hidden slot="x" is="x-y" part="x">d</div>`],
  ['pictures', `<img src="/hit.png?@"><img srcset="/hit.png?@ 1x"><picture><source srcset="/hit.png?@"><img src="/hit.png?@" alt="pic"></picture><video poster="/hit.png?@" src="/hit.html?@"></video><audio src="/hit.html?@"></audio><input type="image" src="/hit.png?@"><table background="/hit.png?@"><tr><td background="/hit.png?@">c</td></tr></table><img src="cid:logo" alt="Logo"><img src="//example.com/a.png"><img src="data:text/html,x">`],
  ['a body with handlers', `<html><head><script src="/hit.js?@"></script><style>p { color: red }</style></head><body onload="document.title='RAN'" background="/hit.png?@"><p>body</p></body></html>`],
  ['unknown elements', `<x-y onclick="document.title='RAN'"><o:p>office</o:p><marquee onstart="document.title='RAN'">m</marquee><portal src="/hit.html?@"></portal><fencedframe src="/hit.html?@"></fencedframe><dialog open>d</dialog><select><option>o</option><style></style><script src="/hit.js?@"></script></select></x-y>`],
  ['a table that moves its children', `<table><tr><td><noscript><!--</noscript></td></tr><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe>--></table><table><caption><svg><title><table><caption></caption></table><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe>`],
  ['nesting as deep as a parser goes', '<div>'.repeat(600) + `<noscript><!--</noscript><iframe srcdoc="<script src='/hit.js?@'></script>"></iframe>--></noscript><b>deep</b>`],
]

const LOOKS = `<div dir="ltr"><p>Hello <b>bold</b>, <i>italic</i>, <u>under</u>, <strong>strong</strong> and <em>em</em>.</p>` +
  `<ul><li>one</li><li>two</li></ul><ol start="3" type="a"><li>three</li></ol>` +
  `<p><a href="https://example.com/a?b=1&amp;c=2" onclick="x()" class="btn" id="go" style="color:red">a link</a> <a href="mailto:someone@example.com">write</a></p>` +
  `<table border="1" cellpadding="4" width="100%" style="border-collapse:collapse"><thead><tr><th align="left">Item</th><th>Cost</th></tr></thead><tbody><tr><td colspan="2" bgcolor="#eeeeee">Total</td></tr></tbody></table>` +
  `<blockquote type="cite">earlier<br>lines<blockquote>deeper</blockquote></blockquote><pre>code  kept</pre><h2>Heading</h2><font color="#ff0000" face="Arial" size="2">red</font><img src="cid:logo" alt="Logo" width="20"></div>`
const QUOTED = `<div dir="ltr"><p>Hello <b>bold</b>, <i>italic</i>, <u>under</u>, <strong>strong</strong> and <em>em</em>.</p>` +
  `<ul><li>one</li><li>two</li></ul><ol start="3" type="a"><li>three</li></ol>` +
  `<p><a href="https://example.com/a?b=1&amp;c=2">a link</a> <a href="mailto:someone@example.com">write</a></p>` +
  `<table border="1" cellpadding="4" width="100%"><thead><tr><th align="left">Item</th><th>Cost</th></tr></thead><tbody><tr><td colspan="2" bgcolor="#eeeeee">Total</td></tr></tbody></table>` +
  `<blockquote type="cite">earlier<br>lines<blockquote>deeper</blockquote></blockquote><pre>code  kept</pre><h2>Heading</h2><font color="#ff0000" face="Arial" size="2">red</font></div>`
const READ = `<div dir="ltr"><p>Hello <b>bold</b>, <i>italic</i>, <u>under</u>, <strong>strong</strong> and <em>em</em>.</p>` +
  `<ul><li>one</li><li>two</li></ul><ol start="3" type="a"><li>three</li></ol>` +
  `<p><a href="https://example.com/a?b=1&amp;c=2" class="btn" id="go" style="color:red" target="_blank" rel="noopener noreferrer">a link</a> <a href="mailto:someone@example.com" target="_blank" rel="noopener noreferrer">write</a></p>` +
  `<table border="1" cellpadding="4" width="100%" style="border-collapse:collapse"><thead><tr><th align="left">Item</th><th>Cost</th></tr></thead><tbody><tr><td colspan="2" bgcolor="#eeeeee">Total</td></tr></tbody></table>` +
  `<blockquote type="cite">earlier<br>lines<blockquote>deeper</blockquote></blockquote><pre>code  kept</pre><h2>Heading</h2><font color="#ff0000" face="Arial" size="2">red</font><img src="/pic.png" alt="Logo" width="20"></div>`

const READER = `<div dir="ltr"><p>Hello <b>bold</b>, <i>italic</i>, <u>under</u>, <strong>strong</strong> and <em>em</em>.</p>` +
  `<ul><li>one</li><li>two</li></ul><ol start="3" type="a"><li>three</li></ol>` +
  `<p><a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">a link</a> <a href="mailto:someone@example.com" target="_blank" rel="noopener noreferrer">write</a></p>` +
  `<div class="part">Item Cost</div><div class="part">Total</div>` +
  `<blockquote>earlier<br>lines<blockquote>deeper</blockquote></blockquote><pre>code  kept</pre><h2>Heading</h2>red<img src="/pic.png" alt="Logo" width="20"></div>`

const problems = []
const check = (ok, what) => {
  if (ok) console.log('  ok  ' + what)
  else {
    console.log('  FAIL ' + what)
    problems.push(what)
  }
}

// --- part one: the file alone, under the app's policy -----------------------

const hits = []
const PAGE = `<!doctype html><meta charset="utf-8"><title>clean</title>
<div id="compose" contenteditable></div><div id="again"></div><div id="frames"></div>
<script type="module" nonce="${NONCE}">
import { mailNodes, mailHtml, readerHtml } from '/mail-html.js'
window.mail = { mailNodes, mailHtml, readerHtml }
</script>`

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png' }[path.extname(url.pathname)]
  if (url.pathname === '/') {
    // The policy of server/web.go.
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'nonce-" + NONCE + "'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob: https: http:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' wss://" + req.headers.host + '; ' +
        "worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    })
    res.end(PAGE)
  } else if (url.pathname === '/mail-html.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' })
    res.end(fs.readFileSync(SOURCE))
  } else if (url.pathname.startsWith('/hit.') && type) {
    hits.push({ kind: path.extname(url.pathname).slice(1), n: url.searchParams.get('n'), way: url.searchParams.get('way') })
    res.writeHead(200, { 'Content-Type': type })
    res.end(type === 'text/javascript' ? "top.document.title = 'RAN'" : '')
  } else {
    res.writeHead(url.pathname === '/pic.png' ? 200 : 404, { 'Content-Type': 'image/png' })
    res.end()
  }
})

// In the page: one message through every way the app uses the file.
function through({ html, n }) {
  const { mailNodes, mailHtml, readerHtml } = window.mail
  const at = (way) => html.replaceAll('?@', `?n=${n}&way=${way}`)
  const picture = (src) => (src.startsWith('cid:') ? '/pic.png' : /^data:image\//i.test(src) ? src : '')
  // Each use gets a box of its own that stays in the page, so whatever it
  // would load has the time to.
  const box = (id) => document.getElementById(id).appendChild(document.createElement('div'))
  const out = {}
  // A reply or a forward: mail.jsx quotes it, Compose puts it in the page.
  let compose = box('compose')
  compose.replaceChildren(mailNodes('<br><br><div>On a day, someone wrote:</div><blockquote>' + mailHtml(at('quote')) + '</blockquote>'))
  out.quote = window.audit(compose, false)
  out.quoted = compose.querySelector('blockquote')?.innerHTML
  // A draft taken up again: Compose is given the message as it was stored.
  compose = box('compose')
  compose.replaceChildren(mailNodes(at('draft')))
  out.draft = window.audit(compose, false)
  // The HTML it writes, read by this page's own parser.
  let again = box('again')
  again.innerHTML = mailHtml(at('quote-again'))
  out.quoteAgain = window.audit(again, false)
  again = box('again')
  again.innerHTML = out.readHtml = mailHtml(at('read-again'), picture)
  out.readAgain = window.audit(again, true)
  // Reader view, read by the page's own parser.
  again = box('again')
  again.innerHTML = out.readerHtml = readerHtml(at('reader'), picture)
  out.reader = window.audit(again, true).concat(again.querySelector('style,[style],[id]') ? ['a style or an id'] : [])
  // Read, as MessageBody shows it: a sandboxed frame the page is written into.
  const f = document.createElement('iframe')
  f.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox')
  document.getElementById('frames').append(f)
  const d = f.contentDocument
  d.open()
  d.write(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:"></head><body>${mailHtml(at('frame'), picture)}</body></html>`)
  d.close()
  out.frame = window.audit(Object.getOwnPropertyDescriptor(Document.prototype, 'body').get.call(d), true)
  return out
}

async function alone(b) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const page = await b.open()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('http://127.0.0.1:' + server.address().port + '/')
  await page.waitForFunction(() => window.mail)
  await page.evaluate(`window.audit = ${audit}`)

  // The control: markup the page parses itself does load and run, and is seen.
  await page.evaluate(() => (document.getElementById('again').innerHTML = `<iframe srcdoc="<script src='/hit.js?n=control&way=control'></script>"></iframe><img src="/hit.png?n=control&way=control">`))
  await page.waitForFunction(() => document.title === 'RAN', null, { timeout: 10000 }).catch(() => {})
  check((await page.title()) === 'RAN' && hits.filter((h) => h.n === 'control').length === 2, 'control: a script and a picture the page parses itself are noticed')
  await page.evaluate(() => {
    document.getElementById('again').replaceChildren()
    document.title = 'clean'
  })
  hits.length = 0

  const ways = { quote: 'quoted in a reply', draft: 'taken up as a draft', quoteAgain: 'its quote read again by the page', readAgain: 'its reading copy read again by the page', reader: 'in reader view', frame: 'read in its frame' }
  for (const [n, [name, html]] of HOSTILE.entries()) {
    const out = await page.evaluate(through, { html, n }).catch((e) => ({ threw: e.message }))
    const bad = out.threw ? [out.threw] : Object.keys(ways).flatMap((w) => out[w].map((x) => `${ways[w]}: ${x}`))
    check(!bad.length, `${name}: nothing but text and its structure is left${bad.length ? ' (' + bad.slice(0, 4).join('; ') + ')' : ''}`)
  }
  // Loads are asked for as the markup is parsed; give the last ones time.
  await page.waitForTimeout(1500)
  // A message being read keeps its style sheets, so their pictures load from
  // this origin as the frame's own policy allows; nothing else may load.
  const allowed = (h) => h.kind === 'png' && (h.way === 'read-again' || h.way === 'frame') && ['a style sheet', 'names for the page'].includes(HOSTILE[h.n]?.[0])
  const loaded = hits.filter((h) => !allowed(h))
  check(!loaded.length, `no message made the page load anything${loaded.length ? ' (' + loaded.map((h) => `${HOSTILE[h.n]?.[0]}, ${h.way}: ${h.kind}`).join('; ') + ')' : ''}`)
  check((await page.title()) === 'clean', 'no script ran')
  check(!errors.length, `the page raised no error${errors.length ? ' (' + errors[0] + ')' : ''}`)

  // What survives of the hostile ones is their text.
  const kept = await page.evaluate(through, { html: HOSTILE.find(([name]) => name === 'pictures that answer for the document')[1], n: 'kept' })
  check(kept.quoted === '<p>kept</p>', `a message that names its parts after the document's is still read (${kept.quoted})`)
  const stay = await page.evaluate(through, { html: HOSTILE.find(([name]) => name === 'links that stay')[1], n: 'stay' })
  check(stay.quoted === '<a href="https://example.com/a?b=1&amp;c=2">a</a><a href="HTTP://example.com">b</a><a href="mailto:someone@example.com?subject=Hi">c</a><a href="tel:+31201234567">d</a>', `links to the web, a mailbox and a telephone stay (${stay.quoted})`)
  const run = await page.evaluate(through, { html: HOSTILE.find(([name]) => name === 'links that run')[1], n: 'run' })
  check(run.quoted === '<a>a</a><a>b</a><a>c</a><a>d</a><a>e</a><a>f</a><a>g</a><a>h</a><a>i</a><a>j</a>', `every other link loses its address (${run.quoted})`)

  // An ordinary message keeps its look.
  const looks = await page.evaluate(through, { html: LOOKS, n: 'looks' })
  check(looks.quoted === QUOTED, 'a quote keeps paragraphs, lists, links, tables, quotes and inline formatting' + (looks.quoted === QUOTED ? '' : `\n       got  ${looks.quoted}\n       want ${QUOTED}`))
  check(looks.readHtml === READ, 'a message being read also keeps its styles and its own pictures' + (looks.readHtml === READ ? '' : `\n       got  ${looks.readHtml}\n       want ${READ}`))
  check(looks.readerHtml === READER, 'reader view keeps its text, links, lists, tables, quotes and pictures' + (looks.readerHtml === READER ? '' : `\n       got  ${looks.readerHtml}\n       want ${READER}`))
  check(![...looks.quote, ...looks.draft, ...looks.quoteAgain, ...looks.readAgain, ...looks.frame].length, 'and holds nothing else')

  // The page of the app never parses a message's HTML itself.
  for (const file of ['mail.jsx', 'mail-compose.jsx']) {
    const src = fs.readFileSync(path.join(__dirname, '../web/src/apps', file), 'utf8')
    check(!/\.(innerHTML|outerHTML)\s*=[^=]|insertAdjacentHTML|dangerouslySetInnerHTML/.test(src), `${file} gives no HTML to its own page to parse`)
  }
}

// --- part two: in the app ---------------------------------------------------

async function inApp(b) {
  const page = await b.open()
  // Not collect(): Chrome logs a policy message for every handler and base
  // address in a message as DOMParser reads it, though nothing runs. What
  // counts is an error, or a request for a script, a page or a style sheet
  // a message names (its pictures in a style sheet do load from this origin
  // while it is read: the frame's own policy allows them).
  const loads = []
  page.on('pageerror', (e) => problems.push('in the app, error: ' + e.message))
  // (a response: a request the frame's policy refuses never gets one)
  page.on('response', (r) => /^\/hit\.(js|html|css)$/.test(new URL(r.url()).pathname) && loads.push(new URL(r.url()).pathname))
  await login(page, process.env.OS_E2E_USER, process.env.OS_E2E_PASS)
  await page.evaluate(`window.audit = ${audit}`)
  const run = Date.now().toString(36)
  const subjects = { hostile: `Hostile ${run}`, looks: `Looks ${run}` }
  // One message of all the hostile ones that leave the parser able to read
  // what follows them (the rest are for the first part).
  const hostile = HOSTILE.filter(([name]) => !/math|left open|that moves|plaintext|deep/.test(name)).map(([, html]) => html).join('<p>next</p>').replaceAll('?@', '')
  const made = await page.evaluate(async ({ subjects, hostile, looks }) => {
    const jmap = (calls) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: calls }) }).then((r) => r.json()).then((r) => r.methodResponses)
    const [[, boxes]] = await jmap([['Mailbox/get', { properties: ['role'] }, '0']])
    const inbox = boxes.list.find((m) => m.role === 'inbox').id
    const boot = await fetch('/api/boot').then((r) => r.json())
    const me = boot.mail?.address || boot.user.email
    const message = (subject, html) => ({
      mailboxIds: { [inbox]: true }, keywords: {}, from: [{ name: 'A Stranger', email: me }], to: [{ email: me }], subject, receivedAt: new Date().toISOString(),
      bodyValues: { h: { value: html } }, htmlBody: [{ partId: 'h', type: 'text/html' }],
    })
    const [[, set]] = await jmap([['Email/set', { create: { hostile: message(subjects.hostile, hostile), looks: message(subjects.looks, looks) } }, '0']])
    return { ids: Object.values(set.created || {}).map((e) => e.id), failed: set.notCreated }
  }, { subjects, hostile, looks: LOOKS })
  if (made.ids.length !== 2) throw new Error('the messages could not be put in the inbox: ' + JSON.stringify(made.failed))
  const drop = () => page.evaluate((ids) => fetch('/api/mail/jmap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodCalls: [['Email/set', { destroy: ids }, '0']] }) }), made.ids)
  try {
    const open = async (subject) => {
      await page.goto(BASE + '/mail')
      await page.waitForSelector(`.mrow:has-text("${subject}")`, { timeout: 15000 })
      if ((await page.$eval('.read-scroll h1', (h) => h.textContent).catch(() => '')) !== subject) await page.click(`.mrow:has-text("${subject}")`)
      await page.waitForFunction((s) => document.querySelector('.read-scroll h1')?.textContent === s && document.querySelector('.msg iframe')?.contentDocument?.body?.childNodes.length > 0, subject)
      await page.evaluate(`window.audit = ${audit}`)
    }
    const composing = () => page.evaluate(() => {
      const body = document.querySelector('.compose-body')
      return { bad: window.audit(body, false), text: body.innerText, quote: body.querySelector('blockquote')?.innerHTML || '', frames: document.querySelectorAll('.compose iframe').length }
    })
    // answer clicks Reply or Forward and times it to the quote on screen.
    const answer = (label) => page.evaluate((label) => new Promise((done) => {
      const start = performance.now()
      const shown = () => document.querySelector('.compose .compose-body blockquote')
      const mo = new MutationObserver(() => shown() && (mo.disconnect(), done(performance.now() - start)))
      mo.observe(document.body, { subtree: true, childList: true })
      document.querySelector(`.read-bar [aria-label="${label}"]`).click()
    }), label)
    const discard = async () => {
      await page.click('.compose [aria-label="Discard"]')
      await page.waitForSelector('.compose', { state: 'detached' })
    }

    await open(subjects.hostile)
    const read = await page.evaluate(() => {
      const d = document.querySelector('.msg iframe').contentDocument
      const body = Object.getOwnPropertyDescriptor(Document.prototype, 'body').get.call(d)
      return { bad: window.audit(body, true), text: body.innerText }
    })
    check(!read.bad.length && read.text.includes('hello') && read.text.includes('kept'), `in the app: the hostile message is read as text and its structure${read.bad.length ? ' (' + read.bad.slice(0, 4).join('; ') + ')' : ''}`)

    const why = (c) => (c.bad.length ? ' (' + c.bad.slice(0, 4).join('; ') + ')' : '')
    // The first answer also fetches the compose window's code; it is not timed.
    await answer('Reply (r)')
    let c = await composing()
    check(!c.bad.length && c.frames === 0 && c.text.includes('wrote:') && c.text.includes('hello') && c.text.includes('kept'), `in the app: a reply quotes it as text and its structure${why(c)}`)
    await page.click('.compose-body')
    await page.keyboard.type('Kept as a draft. ')
    await page.click('.compose [aria-label="Save and close"]')
    await page.click('.mail-side button.folder[title="Drafts"]')
    await page.click(`.mrow:has-text("${subjects.hostile}")`, { timeout: 15000 })
    await page.waitForSelector('.compose .compose-body blockquote')
    c = await composing()
    check(!c.bad.length && c.frames === 0 && c.text.includes('Kept as a draft.') && c.text.includes('hello') && c.text.includes('kept'), `in the app: the draft taken up again holds the same${why(c)}`)
    await discard()
    await page.click('.mail-side > .folder[title="Inbox"]')

    await open(subjects.hostile)
    await answer('Forward')
    c = await composing()
    check(!c.bad.length && c.frames === 0 && c.text.includes('hello') && c.text.includes('kept') && (await page.inputValue('#c-subj')) === 'Fwd: ' + subjects.hostile, `in the app: a forward quotes it as text and its structure${why(c)}`)
    await discard()

    await open(subjects.looks)
    const seen = await page.evaluate(() => document.querySelector('.msg iframe').contentDocument.querySelector('body > div')?.outerHTML)
    const shown = READ.replace(' src="/pic.png"', '') // it names a picture the message does not carry
    check(seen === shown, 'in the app: an ordinary message is read with its look' + (seen === shown ? '' : `\n       got  ${seen}\n       want ${shown}`))
    // An answer first waits for the whole conversation to be in (answer in
    // mail.jsx), so the first one of a message just opened is not timed.
    await answer('Reply (r)')
    c = await composing()
    check(c.quote === QUOTED && /^\s*On .+, A Stranger wrote:/.test(c.text) && (await page.inputValue('#c-subj')) === 'Re: ' + subjects.looks, 'in the app: a reply quotes an ordinary message with its paragraphs, lists, links, tables and quotes' + (c.quote === QUOTED ? '' : `\n       got  ${c.quote}`))
    await discard()
    const replyMs = await answer('Reply (r)')
    await discard()
    const forwardMs = await answer('Forward')
    c = await composing()
    check(c.quote === QUOTED && (await page.inputValue('#c-subj')) === 'Fwd: ' + subjects.looks, 'in the app: a forward quotes it the same')
    await discard()
    check(replyMs < 100 && forwardMs < 100, `in the app: with the conversation in, the quote is on screen ${Math.round(replyMs)} ms after Reply and ${Math.round(forwardMs)} ms after Forward`)
    check(!loads.length, `in the app: no message made the page load a script, a page or a style sheet${loads.length ? ' (' + loads.join(', ') + ')' : ''}`)
  } finally {
    await drop().catch(() => {})
  }
}

;(async () => {
  const b = await connect()
  try {
    await alone(b)
    if (process.env.OS_E2E_USER && process.env.OS_E2E_PASS) await inApp(b)
    else console.log('  --  in the app: skipped (set OS_BASE, OS_E2E_USER and OS_E2E_PASS)')
  } catch (e) {
    problems.push(e.stack || String(e))
  } finally {
    await b.close().catch(() => {})
    server.close()
  }
  if (problems.length) {
    console.error('\n' + problems.length + ' problem(s):\n' + problems.map((p) => ' - ' + p).join('\n'))
    process.exit(1)
  }
  console.log('\nmail HTML: all checks passed')
})()
