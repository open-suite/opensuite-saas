import test from 'node:test'
import assert from 'node:assert/strict'
import { applyRecordsDelta, resolveAppAccess } from '../web/src/lib/custom-app-core.js'

test('applyRecordsDelta merges updates, ignores pending local ids, and removes gone ids', () => {
  const cur = [
    { id: 'a', data: { title: 'Old A' } },
    { id: 'b', data: { title: 'Local Pending B' } },
    { id: 'c', data: { title: 'To Delete C' } },
  ]
  const pending = new Set(['b'])
  const next = applyRecordsDelta(
    cur,
    {
      records: [
        { id: 'a', data: { title: 'Server A' } },
        { id: 'b', data: { title: 'Stale Server B' } },
        { id: 'd', data: { title: 'New D' } },
      ],
      gone: ['c', 'b'],
    },
    pending,
  )
  assert.deepEqual(
    next.map((r) => [r.id, r.data.title]),
    [
      ['a', 'Server A'],
      ['b', 'Local Pending B'],
      ['d', 'New D'],
    ],
  )
})

test('resolveAppAccess enforces role and tab permissions', () => {
  const apps = [
    { slug: 'boards', enabled: true, role: 'editor', allTabs: false, tabs: ['board'] },
    { slug: 'internal', enabled: true, role: 'viewer', allTabs: true, tabs: ['*'] },
  ]

  const boards = resolveAppAccess(apps, 'boards')
  assert.equal(boards.allowed, true)
  assert.equal(boards.canWrite, true)
  assert.equal(boards.canAdmin, false)
  assert.equal(boards.canTab('board'), true)
  assert.equal(boards.canTab('backlog'), false)
  assert.equal(boards.canTab(''), true)

  const internal = resolveAppAccess(apps, 'internal')
  assert.equal(internal.allowed, true)
  assert.equal(internal.canWrite, false)
  assert.equal(internal.canTab('sales'), true)

  const missing = resolveAppAccess(apps, 'other')
  assert.equal(missing.allowed, false)
  assert.equal(missing.canTab('anything'), false)
})
