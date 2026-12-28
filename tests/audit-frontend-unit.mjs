import test from 'node:test'
import assert from 'node:assert/strict'
import { meetingLink } from '../web/src/lib/invite.js'

test('meetingLink rejects javascript: and data: virtualLocations (#94)', () => {
  assert.equal(meetingLink({ virtualLocations: { a: { uri: 'javascript:alert(1)' } } }), '')
  assert.equal(meetingLink({ virtualLocations: { a: { uri: '  JAVASCRIPT:alert(1)' } } }), '')
  assert.equal(meetingLink({ virtualLocations: { a: { uri: 'data:text/html,<script>alert(1)</script>' } } }), '')
  assert.equal(meetingLink({ virtualLocations: { a: { uri: 'https://office.demo.opensuite.online/meet/abc-defg-hij' } } }), 'https://office.demo.opensuite.online/meet/abc-defg-hij')
  assert.equal(meetingLink({ virtualLocations: { a: { uri: 'javascript:alert(1)' } }, description: 'Join https://meet.jit.si/test-room' }), 'https://meet.jit.si/test-room')
})
