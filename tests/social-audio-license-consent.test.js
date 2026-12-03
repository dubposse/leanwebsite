import assert from 'node:assert/strict'
import test from 'node:test'
import {
  consentMatches, findSocialAudioConsent, saveNewSocialAudioConsent, validateSocialAudioConsent,
} from '../api/_lib/social-audio-license-consent.js'

test('Social Audio consent requires explicit acceptance of the current archived version', async () => {
  for (const input of [
    { accepted: false, version: '1.0' },
    { accepted: true, version: '0.9' },
    { accepted: true, version: '1.1' },
    { accepted: 'true', version: '1.0' },
    {},
  ]) await assert.rejects(validateSocialAudioConsent(input), { statusCode: 400 })
  const consent = await validateSocialAudioConsent({ accepted: true, version: '1.0' })
  assert.equal(consent.version, '1.0')
  assert.match(consent.sha256, /^[0-9a-f]{64}$/)
})

test('new consent uses server-selected version and checksum and cannot silently replace an existing record', async () => {
  const consent = await validateSocialAudioConsent({ accepted: true, version: '1.0' })
  const orderId = '11111111-1111-4111-8111-111111111111'
  let record
  const sql = { async query(statement, args) {
    if (statement.includes('INSERT INTO social_audio_licenses')) {
      if (record) return []
      record = { license_version: args[1], license_text_sha256: args[2], accepted_at: new Date() }
      return [{ order_id: args[0] }]
    }
    return record ? [record] : []
  } }
  await saveNewSocialAudioConsent(sql, orderId, consent)
  assert.equal(consentMatches(await findSocialAudioConsent(sql, orderId), consent), true)
  await assert.rejects(saveNewSocialAudioConsent(sql, orderId, consent), { statusCode: 409 })
  assert.equal(consentMatches({ ...record, license_version: '0.9' }, consent), false)
  assert.equal(consentMatches({ ...record, license_text_sha256: 'a'.repeat(64) }, consent), false)
})
