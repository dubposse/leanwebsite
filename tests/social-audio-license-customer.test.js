import assert from 'node:assert/strict'
import test from 'node:test'
import { getSocialAudioLicenseCustomer } from '../api/_lib/social-audio-license-customer.js'
import { createSocialAudioLicenseCandidate } from '../api/_lib/social-audio-license-issue.js'

const order = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'paid',
  package_code: 'social-audio',
  stripe_checkout_session_id: 'cs_test_1',
  amount_cents: 990,
  currency: 'EUR',
}
const session = {
  id: 'cs_test_1',
  client_reference_id: order.id,
  payment_status: 'paid',
  amount_total: 990,
  currency: 'eur',
  customer_details: { individual_name: 'Zoë Müller', business_name: 'Beispiel GmbH' },
}
const client = value => ({ checkout: { sessions: { retrieve: async () => value } } })

test('Social Audio license names are read from the matching paid Stripe session', async () => {
  assert.deepEqual(await getSocialAudioLicenseCustomer({ stripe: client(session), order }), {
    individualName: 'Zoë Müller',
    businessName: 'Beispiel GmbH',
  })
  const privateSession = { ...session, customer_details: { individual_name: 'Ada Beispiel', business_name: null } }
  assert.deepEqual(await getSocialAudioLicenseCustomer({ stripe: client(privateSession), order }), {
    individualName: 'Ada Beispiel', businessName: null,
  })
})

test('Social Audio license generation rejects unrelated, unpaid or inconsistent sessions', async () => {
  for (const change of [
    { id: 'cs_foreign' },
    { client_reference_id: '22222222-2222-4222-8222-222222222222' },
    { payment_status: 'unpaid' },
    { amount_total: 991 },
    { currency: 'usd' },
  ]) {
    await assert.rejects(getSocialAudioLicenseCustomer({ stripe: client({ ...session, ...change }), order }),
      { code: 'stripe_session_mismatch' })
  }
  for (const change of [{ status: 'refunded' }, { package_code: 'business-pure-code' }, { amount_cents: 999 }]) {
    await assert.rejects(getSocialAudioLicenseCustomer({ stripe: client(session), order: { ...order, ...change } }),
      { code: 'order_inconsistent' })
  }
})

test('Social Audio license names are required and malformed company names are rejected', async () => {
  for (const details of [{}, { individual_name: '' }, { individual_name: 'Ada', business_name: 42 }]) {
    await assert.rejects(getSocialAudioLicenseCustomer({
      stripe: client({ ...session, customer_details: details }), order,
    }), error => ['customer_name_missing', 'customer_name_invalid'].includes(error.code))
  }
})

test('candidate PDF requires consent bound to the same paid order and verified Stripe identity', async () => {
  const paidOrder = { ...order, paid_at: new Date('2026-03-28T12:34:56Z') }
  const license = {
    order_id: order.id,
    accepted_at: new Date('2026-03-28T12:30:00Z'),
    license_version: '1.0',
    license_text_sha256: 'bfe398bf5e45c41e7e79502fff52fc8452d0f19c23df65e74bc455d17ba4f787',
  }
  const pdf = await createSocialAudioLicenseCandidate({ stripe: client(session), order: paidOrder, license })
  assert.match(pdf.subarray(0, 8).toString('ascii'), /^%PDF-1\./)
  await assert.rejects(createSocialAudioLicenseCandidate({
    stripe: client(session), order: paidOrder, license: { ...license, order_id: 'foreign' },
  }), { code: 'license_consent_missing' })
  await assert.rejects(createSocialAudioLicenseCandidate({
    stripe: client({ ...session, payment_status: 'unpaid' }), order: paidOrder, license,
  }), { code: 'stripe_session_mismatch' })
})
