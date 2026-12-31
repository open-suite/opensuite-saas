import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_THREAD_ACTIONS,
  normalizeThreadActions,
  splitThreadActions,
  resolveNavPins,
} from '../web/src/lib/prefs-core.js'

test('normalizeThreadActions keeps user order, drops unknown ids, and appends missing defaults', () => {
  assert.deepEqual(
    normalizeThreadActions(['delete', 'bogus', 'replyAll', 'delete']),
    ['delete', 'replyAll', 'archive', 'forward', 'star', 'unread', 'reply'],
  )
  assert.deepEqual(normalizeThreadActions(null), DEFAULT_THREAD_ACTIONS)
})

test('splitThreadActions respects order, cutoff slider, and unavailable actions', () => {
  const actions = {
    replyAll: { id: 'replyAll' },
    archive: { id: 'archive' },
    delete: { id: 'delete' },
    forward: { id: 'forward' },
    star: { id: 'star' },
    unread: { id: 'unread' },
    reply: { id: 'reply' },
  }
  const { visible, overflow } = splitThreadActions(actions, ['replyAll', 'archive', 'delete', 'forward', 'star', 'unread', 'reply'], 3)
  assert.deepEqual(visible.map((a) => a.id), ['replyAll', 'archive', 'delete'])
  assert.deepEqual(overflow.map((a) => a.id), ['forward', 'star', 'unread', 'reply'])

  // Cutoff of 1 demotes everything except the first action
  const one = splitThreadActions(actions, ['forward', 'replyAll'], 1)
  assert.deepEqual(one.visible.map((a) => a.id), ['forward'])
  assert.equal(one.overflow.length, 6)
})

test('resolveNavPins puts custom app in mobile bottom bar and moves replaced core app to More', () => {
  const available = [
    { key: 'home' },
    { key: 'mail' },
    { key: 'calendar' },
    { key: 'chat' },
    { key: 'meet' },
    { key: 'docs' },
    { key: 'contacts' },
    { key: 'app:kenton-asian' },
  ]
  const { pinned, more } = resolveNavPins(['home', 'mail', 'app:kenton-asian', 'chat'], available)
  assert.deepEqual(pinned.map((x) => x.key), ['home', 'mail', 'app:kenton-asian', 'chat'])
  assert.ok(more.some((x) => x.key === 'calendar'))
  assert.ok(!more.some((x) => x.key === 'app:kenton-asian'))
})

test('resolveNavPins backfills if a saved custom app is no longer accessible', () => {
  const available = [
    { key: 'home' },
    { key: 'mail' },
    { key: 'calendar' },
    { key: 'chat' },
    { key: 'docs' },
  ]
  const { pinned } = resolveNavPins(['home', 'mail', 'app:removed', 'chat'], available)
  assert.deepEqual(pinned.map((x) => x.key), ['home', 'mail', 'chat', 'calendar'])
})
