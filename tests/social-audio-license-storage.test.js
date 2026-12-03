import assert from 'node:assert/strict'
import test from 'node:test'
import { assertValidKey, putObject, socialAudioLicenseKey } from '../api/_lib/storage.js'

const orderId = '11111111-1111-4111-8111-111111111111'
const key = `social-audio/licenses/${orderId}/license.pdf`

test('Social Audio license key is derived from a valid order UUID', () => {
  assert.equal(socialAudioLicenseKey(orderId.toUpperCase()), key)
  assert.equal(assertValidKey(key), key)
  for (const value of ['not-a-uuid', '../license', '11111111-1111-4111-1111-111111111111']) {
    assert.throws(() => socialAudioLicenseKey(value), /valid UUID/)
    assert.throws(() => assertValidKey(`social-audio/licenses/${value}/license.pdf`), /Invalid storage key/)
  }
})

test('Social Audio license PDF writes must use the dedicated key, content type and no overwrite', async () => {
  const body = Buffer.from('%PDF-1.7')
  await assert.rejects(putObject(key, body, { contentType: 'application/pdf' }), /conditional write/)
  await assert.rejects(putObject(key, body, { contentType: 'application/json', overwrite: false }), /dedicated key/)
  await assert.rejects(putObject(`orders/${orderId}/snapshot`, body, {
    contentType: 'application/pdf', overwrite: false,
  }), /dedicated key/)
})
