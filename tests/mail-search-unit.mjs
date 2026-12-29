import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMailSearch, jmapSearchFilter, matchesSearch } from '../web/src/lib/mail-search.js'

const byRole = (r) => ({ inbox: { id: 'mb-inbox' }, sent: { id: 'mb-sent' }, trash: { id: 'mb-trash' } }[r])

test('jmapSearchFilter parses Gmail-style operators', () => {
  assert.deepEqual(jmapSearchFilter('from:spar is:unread before:2025', byRole), {
    operator: 'AND',
    conditions: [
      { from: 'spar' },
      { notKeyword: '$seen' },
      { before: '2025-01-01T00:00:00.000Z' },
    ],
  })

  assert.deepEqual(jmapSearchFilter('has:attachment subject:"monthly statement" -from:noreply', byRole), {
    operator: 'AND',
    conditions: [
      { hasAttachment: true },
      { subject: 'monthly statement' },
      { operator: 'NOT', conditions: [{ from: 'noreply' }] },
    ],
  })

  assert.deepEqual(jmapSearchFilter('is:starred in:sent after:2026-06-01 invoice', byRole), {
    operator: 'AND',
    conditions: [
      { hasKeyword: '$flagged' },
      { inMailbox: 'mb-sent' },
      { after: '2026-06-01T00:00:00.000Z' },
      { text: 'invoice' },
    ],
  })

  // Relative date operators
  const fixedNow = Date.UTC(2026, 11, 29) // 2026-12-29
  assert.deepEqual(jmapSearchFilter('newer_than:7d', byRole, fixedNow), {
    after: '2026-12-22T00:00:00.000Z',
  })
  assert.deepEqual(jmapSearchFilter('older_than:1y', byRole, fixedNow), {
    before: '2025-12-29T00:00:00.000Z',
  })
})

test('matchesSearch filters cached emails identically to JMAP operators', () => {
  const email = {
    from: [{ name: 'Spar Accounts', email: 'accounts@spar.co.za' }],
    to: [{ email: 'shared@kentonasian.com' }],
    subject: 'Monthly Statement December',
    receivedAt: '2026-12-28T10:00:00Z',
    hasAttachment: true,
    keywords: { $flagged: true },
    mailboxIds: { 'mb-inbox': true },
  }
  const fullText = 'spar accounts accounts@spar.co.za monthly statement december'

  assert.equal(matchesSearch(email, parseMailSearch('from:spar is:unread has:attachment'), fullText, byRole), true)
  assert.equal(matchesSearch(email, parseMailSearch('is:read'), fullText, byRole), false)
  assert.equal(matchesSearch(email, parseMailSearch('before:2025'), fullText, byRole), false)
  assert.equal(matchesSearch(email, parseMailSearch('after:2026-12-01 before:2027'), fullText, byRole), true)
  assert.equal(matchesSearch(email, parseMailSearch('in:inbox -from:gmail'), fullText, byRole), true)
  assert.equal(matchesSearch(email, parseMailSearch('in:sent'), fullText, byRole), false)
})
