// Admin -> Apps: enable/disable installed custom apps for this organisation
// and configure per-user, per-group, or organisation-wide role & tab access.
import { useEffect, useState } from 'preact/hooks'
import { Plus, Trash2, Puzzle, Users, User, Globe } from 'lucide-preact'
import { installedApps } from '../custom-apps/registry.js'
import { people, groups, toast } from '../lib/store.js'
import { get, put, del, refreshBoot } from '../lib/api.js'
import { Avatar, Button, Empty, Field, IconButton, Modal } from '../ui.jsx'

const roleLabels = { viewer: 'Viewer', editor: 'Editor', admin: 'Admin' }

function AddAccessModal({ app, onClose, onSaved }) {
  const [ptype, setPtype] = useState('all')
  const [pid, setPid] = useState('*')
  const [role, setRole] = useState('editor')
  const [allTabs, setAllTabs] = useState(true)
  const [pickedTabs, setPickedTabs] = useState(() => (app.tabs || []).map((t) => t.id))
  const [busy, setBusy] = useState(false)

  const peopleList = people.value.filter((p) => p.role === 'member')
  const groupList = groups.value

  const onTypeChange = (next) => {
    setPtype(next)
    if (next === 'all') setPid('*')
    else if (next === 'user') setPid(peopleList[0]?.id || '')
    else if (next === 'group') setPid(groupList[0]?.id || '')
  }

  const toggleTab = (id) => {
    setPickedTabs((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  }

  const submit = async (e) => {
    e.preventDefault()
    if (ptype !== 'all' && !pid) return toast('Choose a person or group.', 'error')
    const tabs = !app.tabs?.length || allTabs ? ['*'] : pickedTabs
    if (!allTabs && tabs.length === 0) return toast('Select at least one tab.', 'error')
    setBusy(true)
    try {
      const rule = await put(`/api/admin/apps/${app.slug}/access`, {
        principalType: ptype,
        principalId: ptype === 'all' ? '*' : pid,
        role,
        tabs,
      })
      onSaved(rule)
    } catch (err) {
      toast(err.message, 'error')
      setBusy(false)
    }
  }

  return (
    <Modal
      title={`Grant access to ${app.name}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" type="submit" form="add-app-access" busy={busy}>Save access</Button>
        </>
      }
    >
      <form id="add-app-access" onSubmit={submit} style={{ display: 'contents' }}>
        <Field label="Who">
          <select class="select" value={ptype} onChange={(e) => onTypeChange(e.target.value)}>
            <option value="all">Everyone in organisation</option>
            <option value="user" disabled={!peopleList.length}>A specific person</option>
            <option value="group" disabled={!groupList.length}>A group</option>
          </select>
        </Field>
        {ptype === 'user' && (
          <Field label="Person">
            <select class="select" value={pid} onChange={(e) => setPid(e.target.value)}>
              {peopleList.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.email})</option>)}
            </select>
          </Field>
        )}
        {ptype === 'group' && (
          <Field label="Group">
            <select class="select" value={pid} onChange={(e) => setPid(e.target.value)}>
              {groupList.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.email})</option>)}
            </select>
          </Field>
        )}
        <Field label="Role">
          <select class="select" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="editor">Editor — can view and edit</option>
            <option value="viewer">Viewer — read-only</option>
            <option value="admin">Admin — full access</option>
          </select>
        </Field>
        {app.tabs?.length > 0 && (
          <Field label="Tabs">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 2 }}>
              <label class="row" style={{ cursor: 'pointer' }}>
                <input type="checkbox" checked={allTabs} onChange={(e) => setAllTabs(e.target.checked)} />
                <span>All tabs</span>
              </label>
              {!allTabs && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, paddingLeft: 22 }}>
                  {app.tabs.map((t) => (
                    <label key={t.id} class="row" style={{ cursor: 'pointer', gap: 5 }}>
                      <input type="checkbox" checked={pickedTabs.includes(t.id)} onChange={() => toggleTab(t.id)} />
                      <span>{t.label}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </Field>
        )}
      </form>
    </Modal>
  )
}

export function AppsAdmin() {
  const [configs, setConfigs] = useState({})
  const [modalApp, setModalApp] = useState(null)

  const load = () => {
    get('/api/admin/apps')
      .then((res) => {
        const next = {}
        for (const a of res.apps || []) next[a.slug] = a
        setConfigs(next)
      })
      .catch((e) => toast(e.message, 'error'))
  }
  useEffect(load, [])

  const toggle = async (app, enabled) => {
    setConfigs((cur) => ({ ...cur, [app.slug]: { ...(cur[app.slug] || { slug: app.slug, access: [] }), enabled } }))
    try {
      await put(`/api/admin/apps/${app.slug}`, { enabled })
      toast(enabled ? `${app.name} enabled` : `${app.name} disabled`)
      refreshBoot()
    } catch (e) {
      toast(e.message, 'error')
      load()
    }
  }

  const removeRule = async (app, rule) => {
    setConfigs((cur) => {
      const entry = cur[app.slug]
      if (!entry) return cur
      return {
        ...cur,
        [app.slug]: {
          ...entry,
          access: entry.access.filter((r) => !(r.principalType === rule.principalType && r.principalId === rule.principalId)),
        },
      }
    })
    try {
      await del(`/api/admin/apps/${app.slug}/access/${encodeURIComponent(rule.principalType)}/${encodeURIComponent(rule.principalId)}`)
      toast('Access removed')
      refreshBoot()
    } catch (e) {
      toast(e.message, 'error')
      load()
    }
  }

  const onRuleSaved = (app, rule) => {
    setModalApp(null)
    setConfigs((cur) => {
      const entry = cur[app.slug] || { slug: app.slug, enabled: true, access: [] }
      const rest = entry.access.filter((r) => !(r.principalType === rule.principalType && r.principalId === rule.principalId))
      return { ...cur, [app.slug]: { ...entry, access: [...rest, rule] } }
    })
    toast('Access updated')
    refreshBoot()
  }

  const describePrincipal = (rule) => {
    if (rule.principalType === 'all') {
      return <span class="row"><Globe size={15} class="muted" /><strong>Everyone</strong></span>
    }
    if (rule.principalType === 'group') {
      const g = groups.value.find((x) => x.id === rule.principalId)
      return <span class="row"><Users size={15} class="muted" /><strong>{g ? g.name : rule.principalId}</strong></span>
    }
    const p = people.value.find((x) => x.id === rule.principalId)
    return (
      <span class="row">
        {p ? <Avatar name={p.name} id={p.id} size={22} /> : <User size={15} class="muted" />}
        <strong>{p ? p.name : rule.principalId}</strong>
      </span>
    )
  }

  const describeTabs = (app, tabs) => {
    if (!app.tabs?.length || !tabs?.length || tabs.includes('*')) return 'All tabs'
    return tabs.map((id) => app.tabs.find((t) => t.id === id)?.label || id).join(', ')
  }

  if (!installedApps.length) {
    return (
      <div class="card">
        <Empty icon={Puzzle} title="No custom apps installed" text="Add custom apps under web/src/custom-apps/ to enable them here." />
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {installedApps.map((app) => {
        const cfg = configs[app.slug] || { slug: app.slug, enabled: false, access: [] }
        const Icon = app.icon || Puzzle
        return (
          <div class="card" key={app.slug} style={{ padding: 18 }}>
            <div class="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
              <div class="row" style={{ gap: 12, alignItems: 'flex-start' }}>
                <span style={{ display: 'inline-grid', placeItems: 'center', width: 38, height: 38, borderRadius: 9, background: 'var(--sunken)', color: 'var(--ink)' }}>
                  <Icon size={20} />
                </span>
                <div>
                  <div class="row" style={{ gap: 8 }}>
                    <h2>{app.name}</h2>
                    <span class={cfg.enabled ? 'badge badge-accent' : 'badge'}>{cfg.enabled ? 'Enabled' : 'Disabled'}</span>
                  </div>
                  {app.description && <p class="muted" style={{ marginTop: 2 }}>{app.description}</p>}
                  {app.tabs?.length > 0 && (
                    <p class="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
                      Tabs: {app.tabs.map((t) => t.label).join(' · ')}
                    </p>
                  )}
                </div>
              </div>
              <Button kind={cfg.enabled ? 'default' : 'primary'} onClick={() => toggle(app, !cfg.enabled)}>
                {cfg.enabled ? 'Disable' : 'Enable'}
              </Button>
            </div>

            {cfg.enabled && (
              <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
                <div class="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                  <div>
                    <h3>Access</h3>
                    <p class="muted" style={{ fontSize: 12.5 }}>Organisation administrators always have full access to every tab.</p>
                  </div>
                  <Button icon={Plus} onClick={() => setModalApp(app)}>Grant access</Button>
                </div>
                {cfg.access.length > 0 ? (
                  <table class="table">
                    <thead>
                      <tr><th>Who</th><th>Role</th><th>Tabs</th><th /></tr>
                    </thead>
                    <tbody>
                      {cfg.access.map((r) => (
                        <tr key={`${r.principalType}:${r.principalId}`}>
                          <td>{describePrincipal(r)}</td>
                          <td><span class="badge">{roleLabels[r.role] || r.role}</span></td>
                          <td class="muted">{describeTabs(app, r.tabs)}</td>
                          <td style={{ textAlign: 'right' }}>
                            <IconButton icon={Trash2} label="Remove access" onClick={() => removeRule(app, r)} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p class="muted" style={{ fontSize: 13 }}>Only administrators can see {app.name} right now. Click “Grant access” to share it with your team.</p>
                )}
              </div>
            )}
          </div>
        )
      })}
      {modalApp && (
        <AddAccessModal app={modalApp} onClose={() => setModalApp(null)} onSaved={(r) => onRuleSaved(modalApp, r)} />
      )}
    </div>
  )
}
