import './lib/px.js'
import { render } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { signal } from '@preact/signals'
import { Home as HomeIcon, Mail as MailIcon, MessageSquare, Video, FolderOpen, Settings, LogOut, User, CalendarDays, Users, Search as SearchIcon, LayoutGrid, Puzzle } from 'lucide-preact'
import './style.css'
import { boot, user, isAdmin, unread, confirmed, warmPhotos, clearErrors, customApps } from './lib/store.js'
import { path, parts, navigate } from './lib/router.js'
import { refreshBoot } from './lib/api.js'
import { startUpdates } from './lib/update.js'
import { signOut, sessionEnded } from './lib/session.js'
import { loadAdmin } from './lib/admin.js'
import { cx, idle } from './lib/util.js'
import { startChat } from './lib/matrix.js'
import { startMail } from './lib/mail.js'
import { startCalendar } from './lib/calendar.js'
import { startContacts } from './lib/contacts.js'
import { Reminders } from './apps/agenda.jsx'
import { Avatar, Failed, Loading, Logo, Menu, Toasts } from './ui.jsx'
import { Login, Signup, SetPassword } from './apps/auth.jsx'
import { Home } from './apps/home.jsx'
import { Drive, FilePicker, AttachmentPreview } from './apps/files.jsx'
import { warmPdf } from './lib/pdf.js'
import { PublicLink } from './apps/public.jsx'
import { startFiles, syncFiles } from './lib/files.js'
import { Mail, ComposeWindow, prewarm as prewarmMail } from './apps/mail.jsx'
import { Chat, lastChat } from './apps/chat.jsx'
import { MeetHome } from './apps/meet.jsx'
import { Account, Connect, loadConnect } from './apps/account.jsx'
import { inApp } from './lib/android.js'
import { Share } from './apps/share.jsx'
import { SearchPalette, SearchPage, SearchButton, openSearch } from './apps/search.jsx'
import { MoreSheet, moreOpen, openMore, closeMore } from './apps/more.jsx'
import { installedBySlug } from './custom-apps/registry.js'
import { navPins, resolveNavPins } from './lib/prefs.js'

// The three heavy engines load on their own and are fetched in the
// background right after start, so opening one never waits on a download.
const heavy = {
  editor: () => import('./apps/editor.jsx'),
  sheet: () => import('./apps/sheet.jsx'),
  slides: () => import('./apps/slides.jsx'),
  room: () => import('./apps/room.jsx'),
  calendar: () => import('./apps/calendar.jsx'),
  contacts: () => import('./apps/contacts.jsx'),
  // Only administrators open the console; its code is no part of the first
  // download, and only theirs fetches it ahead.
  admin: () => import('./apps/admin.jsx'),
}
const loaded = signal({})
const loading = new Set()
// load fetches a heavy chunk once. Opening one by its address asks for it
// before the idle-time load of all of them; without the guard both calls
// went through, and the chunk's prewarm ran twice at once, each fetching
// and building the same documents.
function load(name) {
  if (loading.has(name)) return
  loading.add(name)
  if (missing.peek()[name]) missing.value = { ...missing.peek(), [name]: false }
  heavy[name]().then((m) => {
    loaded.value = { ...loaded.value, [name]: m.default }
    // Editors read their most recent documents into memory while idle.
    idle(() => m.prewarm?.())
  }, () => {
    loading.delete(name) // asked for again on the next visit, or with Retry
    missing.value = { ...missing.peek(), [name]: true }
  })
}
const missing = signal({}) // name -> its code could not be fetched

const Fetching = ({ failed, onRetry }) => <div class="page">{failed ? <Failed why="This couldn't be loaded. Check your connection." onRetry={onRetry} /> : <Loading />}</div>

function Heavy({ name, ...props }) {
  const View = loaded.value[name]
  useEffect(() => load(name), [name])
  // The code arrives once, on the first visit to any of them.
  return View ? <View {...props} /> : <Fetching failed={missing.value[name]} onRetry={() => load(name)} />
}

const loadedCustom = signal({})
const loadingCustom = new Set()
function loadCustom(slug) {
  const def = installedBySlug[slug]
  if (!def || loadingCustom.has(slug)) return
  loadingCustom.add(slug)
  if (missing.peek()['app:' + slug]) missing.value = { ...missing.peek(), ['app:' + slug]: false }
  def.load().then((m) => {
    loadedCustom.value = { ...loadedCustom.value, [slug]: m.default }
    idle(() => m.prewarm?.())
  }, () => {
    loadingCustom.delete(slug)
    missing.value = { ...missing.peek(), ['app:' + slug]: true }
  })
}

function CustomAppView({ slug, sub }) {
  const allowed = customApps.value.some((a) => a.slug === slug)
  const def = installedBySlug[slug]
  const View = loadedCustom.value[slug]
  useEffect(() => { if (allowed && def) loadCustom(slug) }, [slug, allowed])
  if (!allowed || !def) return <Home />
  return View ? <View slug={slug} sub={sub} /> : <Fetching failed={missing.value['app:' + slug]} onRetry={() => loadCustom(slug)} />
}

const online = signal(navigator.onLine)
addEventListener('online', () => (online.value = true))
addEventListener('offline', () => (online.value = false))

// On a phone the rail is a bottom bar with the four pinned sections (user
// configurable under Your account -> Mobile navigation bar), and More
// (apps/more.jsx) for the rest.
function Rail({ section }) {
  const u = user.value
  const link = (to, key, Icon, label, count) => (
    <a key={key} href={to} class={cx('rail-link', section === key && 'on')} aria-current={section === key ? 'page' : undefined}>
      <Icon size={20} strokeWidth={1.9} />
      {label}
      {count > 0 && <span class="count">{count > 99 ? '99+' : count}</span>}
    </a>
  )
  const myApps = customApps.value
    .map((a) => installedBySlug[a.slug])
    .filter(Boolean)
  const allNav = [
    { key: 'home', to: '/', icon: HomeIcon, label: 'Home' },
    { key: 'mail', to: '/mail', icon: MailIcon, label: 'Mail', count: unread.value.mail },
    { key: 'calendar', to: '/calendar', icon: CalendarDays, label: 'Calendar' },
    { key: 'chat', to: section !== 'chat' && lastChat.value ? '/chat/' + encodeURIComponent(lastChat.value) : '/chat', icon: MessageSquare, label: 'Chat', count: unread.value.chat },
    { key: 'meet', to: '/meet', icon: Video, label: 'Meet' },
    { key: 'docs', to: '/files', icon: FolderOpen, label: 'Files' },
    { key: 'contacts', to: '/contacts', icon: Users, label: 'Contacts' },
    ...myApps.map((a) => ({ key: 'app:' + a.slug, to: '/app/' + a.slug, icon: a.icon || Puzzle, label: a.name })),
    isAdmin.value && { key: 'admin', to: '/admin', icon: Settings, label: 'Admin' },
  ].filter(Boolean)

  const { pinned, more } = resolveNavPins(navPins.value, allNav)
  const extra = [
    { key: 'search', icon: SearchIcon, label: 'Search', onSelect: openSearch },
    ...more,
  ]
  const pinnedHasAdmin = pinned.some((it) => it.key === 'admin')
  // The account page marks no section on the wide rail; on a phone it is in More.
  const here = parts.value[0] === 'account' ? 'account' : section
  const inMore = here === 'account' || extra.some((it) => it.key === section)
  return (
    <nav class="rail" aria-label="Open Suite">
      <a href="/" class="rail-logo" aria-label="Home"><Logo size={32} /></a>
      <span class="rail-extra"><SearchButton on={section === 'search'} /></span>
      {pinned.map((it) => link(it.to, it.key, it.icon, it.label, it.count))}
      <span class="rail-extra">
        {more.filter((it) => it.key !== 'admin').map((it) => link(it.to, it.key, it.icon, it.label, it.count))}
      </span>
      <button type="button" class={cx('rail-link rail-more', (moreOpen.value || inMore) && 'on')} aria-haspopup="dialog" aria-expanded={moreOpen.value} onClick={() => (moreOpen.value ? closeMore() : openMore())}>
        <LayoutGrid size={20} strokeWidth={1.9} />
        More
        {extra.some((it) => it.count > 0) && <span class="rail-dot" aria-label="New in More" />}
      </button>
      {moreOpen.value && <MoreSheet items={extra} section={here} me={u} onSignOut={signOut} />}
      <div class="rail-spacer" />
      <span class="rail-extra">
        {isAdmin.value && !pinnedHasAdmin && link('/admin', 'admin', Settings, 'Admin')}
        <Menu
          align="up"
          fixed
          trigger={<button class="rail-me" aria-label="Your account"><Avatar name={u.name} id={u.id} size={34} /></button>}
          items={[
            { heading: u.email },
            { label: 'Your account', icon: User, onSelect: () => navigate('/account') },
            { label: 'Contacts', icon: Users, onSelect: () => navigate('/contacts') },
            { divider: true },
            { label: 'Sign out', icon: LogOut, onSelect: signOut },
          ]}
        />
      </span>
    </nav>
  )
}

function App() {
  const p = parts.value
  const b = boot.value
  const u = user.value

  // The server ended this session (the sign-in screen is showing): stop the
  // live connections and clear the device.
  const was = useRef(u?.id)
  useEffect(() => {
    if (was.current && !u) sessionEnded()
    was.current = u?.id
  }, [u?.id])

  useEffect(() => {
    if (!u) return
    startChat()
    startMail().then(() => idle(prewarmMail))
    startFiles()
    startCalendar()
    startContacts()
    idle(() => {
      Object.keys(heavy).forEach((name) => (name !== 'admin' || isAdmin.value) && load(name))
      customApps.value.forEach((a) => loadCustom(a.slug))
      loadConnect()
      warmPdf()
      if (isAdmin.value) {
        loadAdmin()
        loadConnect().then((m) => m?.loadImports())
      }
    })
  }, [u?.id, b?.chat?.ready, b?.mail?.ready])
  useEffect(() => { if (u) idle(warmPhotos) }, [u?.id, b?.people])

  // A meeting link works for anyone, signed in or not.
  if (p[0] === 'meet' && p[1]) {
    if (!u && !confirmed.value) return <div class="page" />
    return <><Heavy name="room" code={p[1]} /><Toasts /></>
  }

  // So does a public link to a file or folder.
  if (p[0] === 'f' && p[1]) return <><PublicLink token={p[1]} at={p[2]} /><Toasts /></>

  if (!u) {
    // Nothing known yet about this visitor: wait for the server rather than
    // flash a sign-in form at someone who is signed in. A device that
    // signed out remembers that, and shows the form at once.
    if (!confirmed.value && !b) return <div class="page" />
    return <>{p[0] === 'signup' ? <Signup /> : <Login />}<Toasts /></>
  }
  if (u.mustChange) return <><SetPassword /><Toasts /></>

  // Another app asking to use this account. Sign-in (above) keeps the path
  // and its query string, so this screen follows it.
  if (p[0] === 'oauth' && p[1] === 'authorize') return <><Connect view="Consent" fallback={<div class="auth" />} /><Toasts /></>

  // A message popped out of Mail into a window of its own. Its "Attach from
  // Files" needs the picker, which the shell otherwise brings.
  if (p[0] === 'mail' && p[1] === 'compose') return <><ComposeWindow /><FilePicker /><Toasts /></>

  const section = p[0] === 'app' && p[1] ? 'app:' + p[1] : ({ d: 'docs', s: 'docs', p: 'docs', files: 'docs', account: '' }[p[0]] ?? (p[0] || 'home'))
  let view
  switch (p[0]) {
    case undefined: view = <Home />; break
    case 'mail': view = <Mail />; break
    case 'calendar': view = <Heavy name="calendar" />; break
    case 'contacts': view = <Heavy name="contacts" />; break
    case 'chat': view = <Chat />; break
    case 'meet': view = <MeetHome />; break
    case 'files': case 'docs': view = <Drive />; break
    case 'd': view = <Heavy name="editor" id={p[1]} key={p[1]} />; break
    case 's': view = <Heavy name="sheet" id={p[1]} key={p[1]} />; break
    case 'p': view = <Heavy name="slides" id={p[1]} key={p[1]} />; break
    case 'app': view = <CustomAppView slug={p[1]} sub={p.slice(2)} />; break
    case 'admin': view = isAdmin.value ? <Heavy name="admin" /> : <Home />; break
    case 'account': view = <Account />; break
    case 'search': view = <SearchPage />; break
    case 'share': view = <Share />; break
    default: view = <Home />
  }
  return (
    <div class="shell">
      <Rail section={section} />
      <main class="main">
        {!online.value && <div class="offline-bar">You're offline. Open Suite keeps working and will sync when you're back.</div>}
        {view}
        <Reminders />
      </main>
      <FilePicker />
      <AttachmentPreview />
      <SearchPalette />
      <Toasts />
    </div>
  )
}

render(<App />, document.getElementById('app'))
// An error message belongs to the view it was raised in.
path.subscribe(clearErrors)
// Time from navigation start to a usable screen, for the performance checks.
requestAnimationFrame(() => performance.mark('os:painted'))

// Reconcile whatever the device remembered with the server.
if (!window.__BOOT__) refreshBoot()
addEventListener('focus', () => user.value && document.visibilityState === 'visible' && refreshBootSoon())
let lastRefresh = Date.now()
function refreshBootSoon() {
  if (Date.now() - lastRefresh < 60000) return
  lastRefresh = Date.now()
  refreshBoot()
  syncFiles() // documents and files changed elsewhere meanwhile
}

// The service worker, and offering a newer build when one is deployed.
startUpdates()
// A notification clicked while the app is open: the service worker brings
// this window forward and says where to go.
navigator.serviceWorker?.addEventListener('message', (e) => e.data?.type === 'os-open' && navigate(e.data.url))
// In the Android app, the app itself does, for notifications, links and shares.
if (inApp) window.osOpen = (url) => {
  if (url === '/share') dispatchEvent(new Event('os-shared'))
  navigate(url)
  return true
}
