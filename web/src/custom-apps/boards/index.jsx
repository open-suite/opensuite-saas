// Example Open Suite custom app: Boards (Kanban).
// Demonstrates the 100 ms custom app pattern:
// - Synchronous hydration from localStorage via createAppStore('boards')
// - Optimistic create/update/move/delete with client-minted IDs
// - Reuse of Open Suite's ui.jsx components, people/Avatar, and design tokens
// - Per-tab permissions ('board', 'backlog', 'archive') enforced by server & AppShell

import { useEffect, useState } from 'preact/hooks'
import { Plus, MoreHorizontal, Archive, RotateCcw, Trash2, ArrowRight, Calendar, Inbox, Kanban } from 'lucide-preact'
import { createAppStore, useAppAccess, AppShell } from '../../lib/custom-app.jsx'
import { people, peopleById } from '../../lib/store.js'
import { cx } from '../../lib/util.js'
import { Avatar, Button, Empty, Field, IconButton, Menu, Modal } from '../../ui.jsx'
import manifest from './manifest.js'
import './style.css'

const store = createAppStore('boards')

export function prewarm() {
  store.sync()
}

const DEFAULT_COLUMNS = [
  { id: 'todo', title: 'To do', position: 0 },
  { id: 'doing', title: 'In progress', position: 1 },
  { id: 'done', title: 'Done', position: 2 },
]

const PRIORITIES = [
  { value: '', label: 'None' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
]

function CardModal({ card, columns, canWrite, canTab, onClose, onSave, onDelete }) {
  const d = card.data || {}
  const [title, setTitle] = useState(d.title || '')
  const [description, setDescription] = useState(d.description || '')
  const [columnId, setColumnId] = useState(d.columnId || columns[0]?.id || 'todo')
  const [assigneeId, setAssigneeId] = useState(d.assigneeId || '')
  const [priority, setPriority] = useState(d.priority || '')
  const [due, setDue] = useState(d.due || '')

  const submit = (e) => {
    e.preventDefault()
    if (!canWrite || !title.trim()) return
    onSave(card.id, {
      data: {
        ...d,
        title: title.trim(),
        description: description.trim(),
        columnId,
        assigneeId,
        priority,
        due,
      },
    })
    onClose()
  }

  return (
    <Modal
      title={canWrite ? 'Edit card' : d.title || 'Card'}
      width={520}
      onClose={onClose}
      footer={
        canWrite ? (
          <>
            <Button kind="danger" icon={Trash2} onClick={() => { onDelete(card.id); onClose() }}>Delete</Button>
            <div class="grow" />
            <Button onClick={onClose}>Cancel</Button>
            <Button kind="primary" type="submit" form="board-card-form">Save</Button>
          </>
        ) : (
          <Button kind="primary" onClick={onClose}>Close</Button>
        )
      }
    >
      <form id="board-card-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Field label="Title">
          <input class="input" value={title} onInput={(e) => setTitle(e.target.value)} disabled={!canWrite} required />
        </Field>
        <Field label="Description">
          <textarea class="textarea" rows={4} style={{ height: 'auto', padding: '8px 11px' }} value={description} onInput={(e) => setDescription(e.target.value)} disabled={!canWrite} placeholder="Add details, links, or notes..." />
        </Field>
        <div class="row" style={{ gap: 10 }}>
          {card.tab === 'board' && (
            <div class="grow">
              <Field label="Column">
                <select class="select" value={columnId} onChange={(e) => setColumnId(e.target.value)} disabled={!canWrite}>
                  {columns.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
                </select>
              </Field>
            </div>
          )}
          <div class="grow">
            <Field label="Assignee">
              <select class="select" value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} disabled={!canWrite}>
                <option value="">Unassigned</option>
                {people.value.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
          </div>
        </div>
        <div class="row" style={{ gap: 10 }}>
          <div class="grow">
            <Field label="Priority">
              <select class="select" value={priority} onChange={(e) => setPriority(e.target.value)} disabled={!canWrite}>
                {PRIORITIES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            </Field>
          </div>
          <div class="grow">
            <Field label="Due date">
              <input class="input" type="date" value={due} onInput={(e) => setDue(e.target.value)} disabled={!canWrite} />
            </Field>
          </div>
        </div>
        {canWrite && (
          <div class="row" style={{ paddingTop: 4, flexWrap: 'wrap' }}>
            {card.tab !== 'board' && canTab('board') && (
              <Button icon={ArrowRight} onClick={() => { onSave(card.id, { tab: 'board', data: { ...d, columnId: columns[0]?.id || 'todo' } }); onClose() }}>Move to Board</Button>
            )}
            {card.tab !== 'backlog' && canTab('backlog') && (
              <Button icon={Inbox} onClick={() => { onSave(card.id, { tab: 'backlog' }); onClose() }}>Move to Backlog</Button>
            )}
            {card.tab !== 'archive' && canTab('archive') && (
              <Button icon={Archive} onClick={() => { onSave(card.id, { tab: 'archive' }); onClose() }}>Archive</Button>
            )}
          </div>
        )}
      </form>
    </Modal>
  )
}

export default function BoardsApp({ slug, sub }) {
  const access = useAppAccess(slug)
  const visibleTabs = manifest.tabs.filter((t) => access.canTab(t.id))
  const requestedTab = sub?.[0] || visibleTabs[0]?.id || 'board'
  const activeTab = access.canTab(requestedTab) ? requestedTab : (visibleTabs[0]?.id || '')

  const [addingIn, setAddingIn] = useState(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [addingCol, setAddingCol] = useState(false)
  const [colTitle, setColTitle] = useState('')
  const [backlogTitle, setBacklogTitle] = useState('')
  const [editingCard, setEditingCard] = useState(null)
  const [dragId, setDragId] = useState(null)
  const [dropCol, setDropCol] = useState(null)

  useEffect(() => {
    store.sync()
  }, [])

  const allRecords = store.records.value
  const storedCols = allRecords
    .filter((r) => r.collection === 'columns')
    .sort((a, b) => (a.data?.position ?? 0) - (b.data?.position ?? 0))
  const columns = storedCols.length
    ? storedCols.map((r) => ({ id: r.id, title: r.data?.title || 'Untitled', custom: true }))
    : DEFAULT_COLUMNS

  const cards = allRecords.filter((r) => r.collection === 'cards')
  const boardCards = cards.filter((c) => c.tab === 'board')
  const backlogCards = cards.filter((c) => c.tab === 'backlog').sort((a, b) => b.updated - a.updated)
  const archiveCards = cards.filter((c) => c.tab === 'archive').sort((a, b) => b.updated - a.updated)

  const addCard = (columnId, e) => {
    e.preventDefault()
    const title = draftTitle.trim()
    if (!title || !access.canWrite) return
    store.create('cards', { title, columnId, description: '', assigneeId: '', priority: '', due: '' }, { tab: 'board' })
    setDraftTitle('')
  }

  const addBacklogCard = (e) => {
    e.preventDefault()
    const title = backlogTitle.trim()
    if (!title || !access.canWrite) return
    store.create('cards', { title, columnId: columns[0]?.id || 'todo', description: '', assigneeId: '', priority: '', due: '' }, { tab: 'backlog' })
    setBacklogTitle('')
  }

  const addColumn = (e) => {
    e.preventDefault()
    const title = colTitle.trim()
    if (!title || !access.canWrite) return
    // If transitioning from default columns, persist them once so ordering stays intact.
    if (!storedCols.length) {
      DEFAULT_COLUMNS.forEach((c) => store.create('columns', { title: c.title, position: c.position }, { tab: 'board', id: c.id }))
    }
    store.create('columns', { title, position: columns.length }, { tab: 'board' })
    setColTitle('')
    setAddingCol(false)
  }

  const moveCardToColumn = (cardId, nextColId) => {
    const card = cards.find((c) => c.id === cardId)
    if (!card || !access.canWrite || card.data?.columnId === nextColId) return
    store.update(cardId, { data: { ...card.data, columnId: nextColId } })
  }

  const moveCardToTab = (card, nextTab) => {
    if (!access.canWrite || !access.canTab(nextTab)) return
    const nextData = nextTab === 'board'
      ? { ...card.data, columnId: columns.some((c) => c.id === card.data?.columnId) ? card.data.columnId : columns[0]?.id || 'todo' }
      : card.data
    store.update(card.id, { tab: nextTab, data: nextData })
  }

  const deleteColumn = (colId) => {
    if (!access.canWrite) return
    const fallback = columns.find((c) => c.id !== colId)?.id || 'todo'
    boardCards.filter((c) => c.data?.columnId === colId).forEach((c) => store.update(c.id, { data: { ...c.data, columnId: fallback } }))
    store.remove(colId)
  }

  return (
    <AppShell slug={slug} title={manifest.name} tabs={manifest.tabs} activeTab={activeTab} wide={activeTab === 'board'}>
      {activeTab === 'board' && (
        <div class="boards-wrap">
          {columns.map((col) => {
            const colCards = boardCards.filter((c) => (c.data?.columnId || columns[0]?.id) === col.id)
            return (
              <section
                key={col.id}
                class={cx('boards-col', dropCol === col.id && 'drag-over')}
                onDragOver={(e) => { if (access.canWrite && dragId) { e.preventDefault(); setDropCol(col.id) } }}
                onDragLeave={() => dropCol === col.id && setDropCol(null)}
                onDrop={(e) => {
                  e.preventDefault()
                  if (dragId) moveCardToColumn(dragId, col.id)
                  setDragId(null)
                  setDropCol(null)
                }}
              >
                <div class="boards-col-head">
                  <span class="boards-col-title">{col.title}</span>
                  <span class="boards-col-count">{colCards.length}</span>
                  {access.canWrite && col.custom && columns.length > 1 && (
                    <Menu
                      align="right"
                      trigger={<IconButton icon={MoreHorizontal} label="Column actions" size={16} />}
                      items={[{ label: 'Delete column', icon: Trash2, danger: true, onSelect: () => deleteColumn(col.id) }]}
                    />
                  )}
                </div>

                <div class="boards-cards">
                  {colCards.map((card) => {
                    const d = card.data || {}
                    const assignee = d.assigneeId ? peopleById.value[d.assigneeId] : null
                    return (
                      <article
                        key={card.id}
                        class={cx('boards-card', dragId === card.id && 'dragging')}
                        draggable={access.canWrite}
                        onDragStart={(e) => { setDragId(card.id); e.dataTransfer?.setData('text/plain', card.id) }}
                        onDragEnd={() => { setDragId(null); setDropCol(null) }}
                        onClick={() => setEditingCard(card)}
                      >
                        <div class="boards-card-top">
                          <div class="boards-card-title">{d.title}</div>
                          {access.canWrite && (
                            <span onClick={(e) => e.stopPropagation()}>
                              <Menu
                                align="right"
                                trigger={<IconButton icon={MoreHorizontal} label="Card actions" size={15} />}
                                items={[
                                  ...columns.filter((c) => c.id !== col.id).map((c) => ({
                                    label: `Move to ${c.title}`,
                                    icon: ArrowRight,
                                    onSelect: () => moveCardToColumn(card.id, c.id),
                                  })),
                                  { divider: true },
                                  access.canTab('backlog') && { label: 'Move to Backlog', icon: Inbox, onSelect: () => moveCardToTab(card, 'backlog') },
                                  access.canTab('archive') && { label: 'Archive', icon: Archive, onSelect: () => moveCardToTab(card, 'archive') },
                                  { label: 'Delete', icon: Trash2, danger: true, onSelect: () => store.remove(card.id) },
                                ]}
                              />
                            </span>
                          )}
                        </div>
                        {d.description && <div class="boards-card-desc">{d.description}</div>}
                        {(d.priority || d.due || assignee) && (
                          <div class="boards-card-foot">
                            <div class="boards-card-meta">
                              {d.priority && <span class={`boards-prio boards-prio-${d.priority}`}>{d.priority}</span>}
                              {d.due && <span class="row" style={{ gap: 4 }}><Calendar size={12} />{d.due}</span>}
                            </div>
                            {assignee && <Avatar name={assignee.name} id={assignee.id} size={22} />}
                          </div>
                        )}
                      </article>
                    )
                  })}
                </div>

                {access.canWrite && (
                  addingIn === col.id ? (
                    <form class="boards-add-form" onSubmit={(e) => addCard(col.id, e)}>
                      <input
                        class="input"
                        autofocus
                        placeholder="Card title…"
                        value={draftTitle}
                        onInput={(e) => setDraftTitle(e.target.value)}
                        onKeyDown={(e) => e.key === 'Escape' && setAddingIn(null)}
                      />
                      <div class="row">
                        <Button kind="primary" type="submit">Add</Button>
                        <Button kind="ghost" onClick={() => { setAddingIn(null); setDraftTitle('') }}>Cancel</Button>
                      </div>
                    </form>
                  ) : (
                    <Button kind="ghost" icon={Plus} onClick={() => { setAddingIn(col.id); setDraftTitle('') }} style={{ justifyContent: 'flex-start' }}>
                      Add card
                    </Button>
                  )
                )}
              </section>
            )
          })}

          {access.canWrite && (
            <div class="boards-add-col">
              {addingCol ? (
                <form class="boards-add-form" onSubmit={addColumn}>
                  <input
                    class="input"
                    autofocus
                    placeholder="Column name…"
                    value={colTitle}
                    onInput={(e) => setColTitle(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setAddingCol(false)}
                  />
                  <div class="row">
                    <Button kind="primary" type="submit">Add column</Button>
                    <Button kind="ghost" onClick={() => { setAddingCol(false); setColTitle('') }}>Cancel</Button>
                  </div>
                </form>
              ) : (
                <Button kind="ghost" icon={Plus} onClick={() => setAddingCol(true)} style={{ width: '100%', justifyContent: 'flex-start' }}>
                  Add column
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {activeTab === 'backlog' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {access.canWrite && (
            <form class="row" onSubmit={addBacklogCard}>
              <input class="input" placeholder="Add an item to the backlog…" value={backlogTitle} onInput={(e) => setBacklogTitle(e.target.value)} />
              <Button kind="primary" icon={Plus} type="submit">Add</Button>
            </form>
          )}
          {backlogCards.length ? (
            <div class="boards-list">
              {backlogCards.map((card) => {
                const d = card.data || {}
                const assignee = d.assigneeId ? peopleById.value[d.assigneeId] : null
                return (
                  <div key={card.id} class="boards-list-row" onClick={() => setEditingCard(card)}>
                    <div class="grow">
                      <div style={{ fontWeight: 550 }}>{d.title}</div>
                      {d.description && <div class="muted" style={{ fontSize: 12.5 }}>{d.description}</div>}
                    </div>
                    {d.priority && <span class={`boards-prio boards-prio-${d.priority}`}>{d.priority}</span>}
                    {assignee && <Avatar name={assignee.name} id={assignee.id} size={24} />}
                    {access.canWrite && access.canTab('board') && (
                      <Button icon={ArrowRight} onClick={(e) => { e.stopPropagation(); moveCardToTab(card, 'board') }}>To Board</Button>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <div class="card">
              <Empty icon={Inbox} title="Backlog is empty" text="Capture upcoming tasks here before moving them onto the board." />
            </div>
          )}
        </div>
      )}

      {activeTab === 'archive' && (
        archiveCards.length ? (
          <div class="boards-list">
            {archiveCards.map((card) => {
              const d = card.data || {}
              return (
                <div key={card.id} class="boards-list-row" onClick={() => setEditingCard(card)}>
                  <div class="grow">
                    <div style={{ fontWeight: 550 }}>{d.title}</div>
                    {d.description && <div class="muted" style={{ fontSize: 12.5 }}>{d.description}</div>}
                  </div>
                  {access.canWrite && (
                    <div class="row" onClick={(e) => e.stopPropagation()}>
                      {access.canTab('board') && (
                        <Button icon={RotateCcw} onClick={() => moveCardToTab(card, 'board')}>Restore</Button>
                      )}
                      <IconButton icon={Trash2} label="Delete permanently" onClick={() => store.remove(card.id)} />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <div class="card">
            <Empty icon={Kanban} title="Nothing archived" text="Archived cards appear here so your board stays focused." />
          </div>
        )
      )}

      {editingCard && (
        <CardModal
          card={editingCard}
          columns={columns}
          canWrite={access.canWrite}
          canTab={access.canTab}
          onClose={() => setEditingCard(null)}
          onSave={(id, changes) => store.update(id, changes)}
          onDelete={(id) => store.remove(id)}
        />
      )}
    </AppShell>
  )
}
