# Building Custom Apps for Open Suite

Custom apps let any organisation (or AI agent) add internal tools — dashboards, rosters, stock trackers, project boards, approval workflows — directly inside Open Suite with:

- **One sign-in & org isolation** — no second login, no iframe, no extra origin.
- **Per-org enablement & per-user/group/tab permissions** — managed under **Admin → Apps** and enforced on both server and client.
- **100 ms interaction speed** — synchronous local hydration, optimistic writes, `?since=` delta sync, lazy chunks prewarmed at idle.
- **Native Open Suite UI** — shared design tokens, dark mode, components, and Back/Escape navigation.

See [`web/src/custom-apps/boards/`](web/src/custom-apps/boards/) for a complete working example (Kanban board with `Board`, `Backlog`, and `Archive` tabs).

---

## 1. Where custom apps live

There are two drop-in locations, both auto-discovered by [`web/src/custom-apps/registry.js`](web/src/custom-apps/registry.js):

1. **Shared / upstream apps:** `web/src/custom-apps/<slug>/` (tracked in git, e.g. `boards`).
2. **Private site-specific apps:** `web/src/custom-apps/local/<slug>/` (`.gitignore`d so private company apps never leak into upstream `open-suite/opensuite-saas`).

When deploying a site with private apps kept in a separate repo/folder, pass `OS_CUSTOM_APPS`:

```bash
OS_CUSTOM_APPS=/path/to/my-company-apps \
  bash deploy/deploy.sh <ssh-host> <domain> <acme-email>
```

`deploy/deploy.sh` stages `$OS_CUSTOM_APPS/*` into `web/src/custom-apps/local/` before running `npm run build`.

Pass it on every deploy of that site. The server refuses a build that lacks a custom app, or custom server code, that the running release has; to remove one on purpose, name it in `OS_REMOVE_APPS`. A deploy first moves anything already in `web/src/custom-apps/local/` to `build/`.

---

## 2. Minimal app structure

Create a folder `<slug>/` (lowercase letters, digits, hyphens; 1–32 chars) with two files:

### `manifest.js` (loaded eagerly — keep tiny!)

```js
import { ClipboardList } from 'lucide-preact'

export default {
  slug: 'ops',
  name: 'Operations',
  description: 'Daily checklists, rosters and stock counts.',
  icon: ClipboardList,
  tabs: [
    { id: 'roster', label: 'Roster' },
    { id: 'stock', label: 'Stock' },
    { id: 'sales', label: 'Sales' },
  ],
  load: () => import('./index.jsx'),
}
```

### `index.jsx` (lazy-loaded chunk, prewarmed at idle only for users with access)

```jsx
import { useEffect } from 'preact/hooks'
import { createAppStore, useAppAccess, AppShell } from '../../lib/custom-app.jsx'
import { Button } from '../../ui.jsx'
import manifest from './manifest.js'

const store = createAppStore(manifest.slug)

// Called automatically at idle() after sign-in for users with access.
export function prewarm() {
  store.sync()
}

export default function OpsApp({ slug, sub }) {
  const access = useAppAccess(slug)
  const visible = manifest.tabs.filter((t) => access.canTab(t.id))
  const requested = sub?.[0] || visible[0]?.id || ''
  const activeTab = access.canTab(requested) ? requested : (visible[0]?.id || '')

  useEffect(() => { store.sync() }, [])

  const items = store.records.value.filter((r) => r.tab === activeTab)

  return (
    <AppShell slug={slug} title={manifest.name} tabs={manifest.tabs} activeTab={activeTab}>
      {/* Paint immediately from store.records.value — never show a loading spinner */}
    </AppShell>
  )
}
```

---

## 3. Keeping the 100 ms rule (mandatory checklist)

Every custom app **must** uphold Open Suite's 100 ms interaction budget (`AGENTS.md`):

1. **Zero spinners on open:** Use `createAppStore(slug)` (from `web/src/lib/custom-app.jsx`). It hydrates synchronously from `localStorage` (`os:app:<slug>`, automatically cleared on sign-out) and reconciles via `GET /api/apps/<slug>/records?since=<seq>` in the background.
2. **Export `prewarm()`:** Call `store.sync()` in `prewarm()`. The shell invokes it during `idle()` right after sign-in, only for users who have access to your app.
3. **Optimistic writes:** Use `store.create()`, `store.update()`, and `store.remove()`. They mint IDs client-side, update Preact signals synchronously (0 ms paint), and reconcile or roll back in the background.
4. **Keep `manifest.js` tiny:** Never import app views, heavy libraries, or CSS in `manifest.js` — everything goes inside `load: () => import('./index.jsx')`.
5. **Back and Escape:** Use `<Modal>`, `<Menu>`, and `<Popover>` from `web/src/ui.jsx` (they register with `useBack` automatically). For custom overlays/drawers, call `useBack(open, onClose)` from `web/src/lib/router.js`. Never add a `window` Escape listener.
6. **Keep records small:** Each JSON record is capped at 256 KB. Store files/images via `/api/blobs` and reference their URLs in records.

---

## 4. UI design principles & component reuse

Never invent a separate visual style or hardcode colours. Reuse Open Suite's tokens and kit:

- **CSS tokens** (`web/src/style.css`, automatic light & dark mode):
  - Surfaces: `--bg`, `--canvas`, `--sunken`
  - Borders: `--line`, `--line-strong`
  - Text: `--ink`, `--ink-2`, `--muted`, `--faint`
  - Accents & states: `--accent`, `--accent-soft`, `--accent-hover`, `--danger`, `--danger-soft`, `--ok`, `--warn`
  - Geometry & type: `--radius`, `--radius-lg`, `--shadow-1`, `--shadow-2`, `--font`, `--mono`
- **Components** (`web/src/ui.jsx`): `Button`, `IconButton`, `Modal`, `Menu`, `Popover`, `Field`, `Avatar`, `Empty`.
- **People & groups** (`web/src/lib/store.js`): `people`, `peopleById`, `groups`, `user`, `org`, `toast`.
- **Layout classes** (`web/src/style.css`): `.page`, `.page-inner`, `.page-head`, `.tabs`, `.tab`, `.card`, `.table`, `.row`, `.grow`, `.muted`, `.badge`, `.badge-accent`, `.input`, `.select`, `.textarea`.

---

## 5. Permissions model

- **Disabled by default:** Installing an app does not expose it to any organisation. An org administrator enables it under **Admin → Apps**.
- **Org admins/owners:** Automatically receive `admin` role and access to all tabs (`*`) for every enabled app in their org.
- **Members & groups:** Admins grant access to **Everyone**, a **Group**, or a **Person** with:
  - **Role:** `viewer` (read-only), `editor` (read + write), or `admin`.
  - **Tabs:** `["*"]` (all tabs) or specific tab IDs (e.g. `["roster", "stock"]`).
- **Server-side enforcement (`server/customapps.go`):**
  - `GET /api/apps/{slug}/records` filters out records belonging to tabs the caller cannot access.
  - `POST` / `PATCH` / `DELETE` reject `viewer` roles and any write targeting a disallowed tab with HTTP `403`.
  - Tag every tab-specific record with `{ tab: '<tabId>' }` so the server enforces tab boundaries automatically.

---

## 6. Optional custom Go endpoints & background pollers

Most apps need zero Go code because `/api/apps/{slug}/records` handles versioned CRUD and permissions. If a private app needs custom server logic (e.g. proxying/caching an upstream API or running a background poller), place `.go` files inside `<OS_CUSTOM_APPS>/_server/`. `deploy/deploy.sh` stages them into `server/custom_local_*.go` (gitignored) during the build and cleans them up on exit. Register routes via `customAppRoutes` and background workers via `customAppStart`:

```go
package main

import (
	"context"
	"net/http"
)

func init() {
	customAppRoutes = append(customAppRoutes, func(s *Server, m *http.ServeMux) {
		m.HandleFunc("GET /api/apps/ops/summary", s.appAuth("ops", "sales", false, func(w http.ResponseWriter, r *http.Request, u *User, a AppAccess) {
			ok(w, map[string]any{"orgId": u.OrgID, "role": a.Role})
		}))
	})
	customAppStart = append(customAppStart, func(s *Server, ctx context.Context) {
		// Background cache sync loop under ctx
	})
}
```
