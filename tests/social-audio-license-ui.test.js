import assert from 'node:assert/strict'
import test from 'node:test'
import { describeSocialAudioLicenseStatus } from '../src/social-audio-builder.js'

test('permanent license issues direct customers to manual contact with their order ID', () => {
  for (const status of ['needs_review', 'not_available']) {
    const result = describeSocialAudioLicenseStatus(status)
    assert.equal(result.canRetry, false)
    assert.match(result.message, /kontaktiere.*Bestell-ID/)
    assert.doesNotMatch(result.message, /erneut/i)
  }
  assert.equal(describeSocialAudioLicenseStatus('processing').canRetry, true)
  assert.match(describeSocialAudioLicenseStatus('retryable_error').message, /erneut/)
})
