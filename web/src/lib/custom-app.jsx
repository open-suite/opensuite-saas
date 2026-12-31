// SDK for Open Suite custom apps.
// Gives any custom app the same 100 ms feel as core apps:
// - Synchronous hydration from localStorage (os:app:<slug>, cleared on sign-out)
// - Optimistic create/update/remove with client-minted IDs
// - Delta sync via GET /api/apps/<slug>/records?since=<seq>
// - Permission helpers (useAppAccess) and a themed AppShell with tab filtering

import { signal } from '@preact/signals'
import { Lock } from 'lucide-preact'
import { customApps, toast } from './store.js'
import { get, post, patch, del } from './api.js'
import { cx } from './util.js'
import { Empty } from '../ui.jsx'
import { applyRecordsDelta, resolveAppAccess } from './custom-app-core.js'
export { applyRecordsDelta, resolveAppAccess }

const ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'

export function newRecordId(len = 16) {
  const bytes = new Uint8Array(len)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < len; i++) out += ID_CHARS[bytes[i] % ID_CHARS.length]
  return out
}

export function useAppAccess(slug) {
  return resolveAppAccess(customApps.value, slug)
}

const stores = new Map()

// createAppStore returns a singleton reactive store for a custom app slug.
// Hydrates synchronously from localStorage so the first frame paints with
// zero loading spinner, then reconciles via ?since=<seq> in the background.
export function createAppStore(slug) {
  if (stores.has(slug)) return stores.get(slug)
  const key = 'os:app:' + slug
  let saved = { seq: 0, records: [] }
  try {
    const raw = JSON.parse(localStorage.getItem(key))
    if (raw && Array.isArray(raw.records)) saved = raw
  } catch {}

  let seq = saved.seq || 0
  const records = signal(saved.records || [])
  const synced = signal(false)
  const pending = new Set()

  const persist = () => {
    try {
      localStorage.setItem(key, JSON.stringify({ seq, records: records.value }))
    } catch {}
  }

  let syncing = null
  const sync = () => {
    if (syncing) return syncing
    const url = `/api/apps/${encodeURIComponent(slug)}/records${seq > 0 ? `?since=${seq}` : ''}`
    syncing = get(url)
      .then((res) => {
        if (!res.unchanged) {
          if (seq === 0) {
            // Full snapshot: keep any locally-pending optimistic records
            const serverIds = new Set((res.records || []).map((r) => r.id))
            const localPending = records.value.filter((r) => pending.has(r.id) && !serverIds.has(r.id))
            records.value = [...(res.records || []), ...localPending]
          } else {
            records.value = applyRecordsDelta(records.value, res, pending)
          }
        }
        if (typeof res.seq === 'number' && res.seq > seq) seq = res.seq
        synced.value = true
        persist()
      })
      .catch(() => {})
      .finally(() => { syncing = null })
    return syncing
  }

  const create = (collection, data, { tab = '', id = newRecordId() } = {}) => {
    const ts = Math.floor(Date.now() / 1000)
    const optimistic = { id, collection, tab, data, seq: 0, created: ts, updated: ts, updatedBy: '' }
    pending.add(id)
    records.value = [...records.value, optimistic]
    persist()
    post(`/api/apps/${encodeURIComponent(slug)}/records`, { id, collection, tab, data })
      .then((res) => {
        pending.delete(id)
        if (res.record) {
          records.value = records.value.map((r) => (r.id === id ? res.record : r))
        }
        if (typeof res.seq === 'number' && res.seq > seq) seq = res.seq
        persist()
      })
      .catch((e) => {
        pending.delete(id)
        records.value = records.value.filter((r) => r.id !== id)
        persist()
        toast(e.message || 'Could not save', 'error')
      })
    return optimistic
  }

  const update = (id, changes) => {
    const prev = records.value.find((r) => r.id === id)
    if (!prev) return
    const next = {
      ...prev,
      ...(changes.collection !== undefined && { collection: changes.collection }),
      ...(changes.tab !== undefined && { tab: changes.tab }),
      ...(changes.data !== undefined && { data: changes.data }),
      updated: Math.floor(Date.now() / 1000),
    }
    pending.add(id)
    records.value = records.value.map((r) => (r.id === id ? next : r))
    persist()
    patch(`/api/apps/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}`, changes)
      .then((res) => {
        pending.delete(id)
        if (res.record) {
          records.value = records.value.map((r) => (r.id === id ? res.record : r))
        }
        if (typeof res.seq === 'number' && res.seq > seq) seq = res.seq
        persist()
      })
      .catch((e) => {
        pending.delete(id)
        records.value = records.value.map((r) => (r.id === id ? prev : r))
        persist()
        toast(e.message || 'Could not update', 'error')
      })
  }

  const remove = (id) => {
    const idx = records.value.findIndex((r) => r.id === id)
    if (idx < 0) return
    const prev = records.value[idx]
    pending.add(id)
    records.value = records.value.filter((r) => r.id !== id)
    persist()
    del(`/api/apps/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}`)
      .then((res) => {
        pending.delete(id)
        if (typeof res.seq === 'number' && res.seq > seq) seq = res.seq
        persist()
      })
      .catch((e) => {
        pending.delete(id)
        const list = [...records.value]
        list.splice(idx, 0, prev)
        records.value = list
        persist()
        toast(e.message || 'Could not delete', 'error')
      })
  }

  const store = { records, synced, sync, create, update, remove }
  stores.set(slug, store)
  return store
}

// AppShell wraps a custom app in Open Suite's standard page chrome and filters
// tabs automatically against the caller's permissions.
export function AppShell({ slug, title, tabs = [], activeTab, actions, wide, children }) {
  const access = useAppAccess(slug)
  if (!access.allowed) {
    return (
      <div class="page">
        <div class="page-inner">
          <Empty icon={Lock} title="No access" text="Ask your administrator to grant you access to this app." />
        </div>
      </div>
    )
  }
  const visibleTabs = tabs.filter((t) => access.canTab(t.id))
  return (
    <div class="page">
      <div class={cx('page-inner', wide && 'app-wide')}>
        <div class="page-head">
          <div class="row" style={{ gap: 10 }}>
            <h1>{title}</h1>
            {!access.canWrite && <span class="badge">Read-only</span>}
          </div>
          {actions && <div class="row">{actions}</div>}
        </div>
        {visibleTabs.length > 0 && (
          <div class="tabs">
            {visibleTabs.map((t) => (
              <a key={t.id} href={`/app/${slug}/${t.id}`} class={cx('tab', activeTab === t.id && 'on')}>
                {t.label}
              </a>
            ))}
          </div>
        )}
        {children}
      </div>
    </div>
  )
}
