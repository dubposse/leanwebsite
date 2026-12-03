import assert from 'node:assert/strict'
import test from 'node:test'
import Stripe from 'stripe'
import { getSocialAudioLicenseCustomer } from '../api/_lib/social-audio-license-customer.js'
import {
  describeLicenseFailure, LICENSE_FAILURE_CATEGORIES, LICENSE_STEPS, withLicenseStep,
} from '../api/_lib/social-audio-license-diagnostics.js'
import { createSocialAudioLicensePdf, SocialAudioLicensePdfError } from '../api/_lib/social-audio-license-pdf.js'
import { issueSocialAudioLicense } from '../api/_lib/social-audio-license-store.js'

const orderId = '11111111-1111-4111-8111-111111111111'
const order = {
  id: orderId, status: 'paid', package_code: 'social-audio',
  stripe_checkout_session_id: 'cs_test_synthetic', amount_cents: 990, currency: 'EUR',
}

// Uses the real SDK resource; only the network layer is replaced. No Stripe request is made.
function sdkWithCapturedRequest() {
  const stripe = new Stripe('sk_test_synthetic')
  const requests = []
  stripe._requestSender._request = (method, host, path, body, auth, options, usage, callback) => {
    requests.push({ method, path, settings: options.settings })
    callback(null, {
      id: 'cs_test_synthetic', client_reference_id: orderId, payment_status: 'paid',
      amount_total: 990, currency: 'eur', customer_details: { individual_name: 'Ada Beispiel', business_name: null },
    })
  }
  return { stripe, requests }
}

test('session retrieval sends timeout and retry limit as SDK options, not as API query parameters', async () => {
  const { stripe, requests } = sdkWithCapturedRequest()
  await getSocialAudioLicenseCustomer({ stripe, order })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'GET')
  assert.equal(requests[0].path, '/v1/checkout/sessions/cs_test_synthetic')
  assert.doesNotMatch(requests[0].path, /timeout|maxNetworkRetries|\?/)
  assert.deepEqual(requests[0].settings, { timeout: 10000, maxNetworkRetries: 0 })
})

test('failure descriptions use only allowlisted steps and categories', () => {
  const secret = 'sk_test_secret Ada Beispiel cs_test_abc 11111111-1111-4111-8111-111111111111 /private/path'
  const cases = [
    [Object.assign(new Error(secret), { type: 'StripeInvalidRequestError' }), 'invalid_request'],
    [Object.assign(new Error(secret), { type: 'StripeAuthenticationError' }), 'authentication'],
    [Object.assign(new Error(secret), { type: 'StripeConnectionError' }), 'network'],
    [Object.assign(new Error(secret), { name: 'TimeoutError' }), 'timeout'],
    [Object.assign(new Error(secret), { code: 'ENOENT' }), 'not_found'],
    [Object.assign(new Error(secret), { code: '23514' }), 'database_constraint'],
    [Object.assign(new Error(secret), { $metadata: { httpStatusCode: 403 } }), 'permission'],
    [new SocialAudioLicensePdfError('customer_name_missing'), 'validation'],
    [new Error(secret), 'unknown'],
    ['plain string ' + secret, 'unknown'],
    [null, 'unknown'],
  ]
  for (const [error, category] of cases) {
    const line = describeLicenseFailure(error)
    assert.equal(line, `social audio license diagnostic: step=unknown category=${category}`)
    assert.ok(LICENSE_FAILURE_CATEGORIES.includes(category))
    assert.doesNotMatch(line, /sk_test|Ada|cs_test|1111|private/)
  }
})

test('steps are tagged once, keep the original error and reject unknown step names', async () => {
  const error = new Error('x')
  await assert.rejects(withLicenseStep('r2_read', async () => {
    await withLicenseStep('db_reserve', async () => { throw error })
  }), caught => caught === error)
  assert.equal(describeLicenseFailure(error), 'social audio license diagnostic: step=db_reserve category=unknown')
  const other = new Error('y')
  await assert.rejects(withLicenseStep('not a step', async () => { throw other }), caught => caught === other)
  assert.equal(describeLicenseFailure(other), 'social audio license diagnostic: step=unknown category=unknown')
  assert.ok(LICENSE_STEPS.includes('stripe_session_retrieve'))
})

function harness(overrides = {}) {
  const license = {
    order_id: orderId, status: 'pending', order_status: 'paid', package_code: 'social-audio',
    paid_at: new Date(), attempt_count: 0, pdf_sha256: null, pdf_size: null,
    stripe_checkout_session_id: 'cs_test_synthetic', amount_cents: 990, currency: 'EUR',
    processing_id: null, accepted_at: new Date(Date.now() - 60000), license_version: '1.0',
    license_text_sha256: 'bfe398bf5e45c41e7e79502fff52fc8452d0f19c23df65e74bc455d17ba4f787', ...overrides.license,
  }
  const sql = {
    async query(statement, args) {
      if (statement.includes("SET status = 'processing'")) {
        license.processing_id = args[1]
        license.attempt_count += 1
        return [{ ...license }]
      }
      if (statement.includes('SET pdf_sha256')) {
        if (overrides.reserveError) throw overrides.reserveError
        return [{ order_id: orderId }]
      }
      if (statement.includes('SET status = $3')) {
        license.status = args[2]
        license.error_code = args[3]
        return [{ order_id: orderId }]
      }
      throw new Error('Unexpected query')
    },
  }
  const storage = { async getObject() { return null }, async putObject() {}, ...overrides.storage }
  return { license, run: () => issueSocialAudioLicense({ sql, storage, orderId, stripe: overrides.stripe ?? {}, ...overrides.options }) }
}

async function captureLogs(action) {
  const lines = []
  const original = console.error
  console.error = (...args) => { lines.push(args.join(' ')) }
  try { return { result: await action(), lines } } finally { console.error = original }
}

test('issuance logs the failing step for Stripe errors without customer or order data', async () => {
  const stripeError = Object.assign(new Error('Received unknown parameters: timeout cs_test_synthetic Ada Beispiel'), {
    type: 'StripeInvalidRequestError', code: 'parameter_unknown',
  })
  const stripe = { checkout: { sessions: { retrieve: async () => { throw stripeError } } } }
  const h = harness({ stripe })
  const { result, lines } = await captureLogs(h.run)
  assert.deepEqual(result, { status: 'retryable_error' })
  assert.equal(h.license.error_code, 'temporary_failure')
  assert.deepEqual(lines, [
    'social audio license: temporary_failure',
    'social audio license diagnostic: step=stripe_session_retrieve category=invalid_request',
  ])
  assert.doesNotMatch(lines.join('\n'), new RegExp(`${orderId}|cs_test|Ada|parameter_unknown`))
})

test('issuance logs storage and database steps with fixed categories', async () => {
  const read = harness({ storage: { getObject: async () => { throw Object.assign(new Error('secret'), { code: 'ETIMEDOUT' }) } } })
  assert.deepEqual((await captureLogs(read.run)).lines.at(-1), 'social audio license diagnostic: step=r2_read category=timeout')
  const write = harness({
    options: { createCandidate: async () => Buffer.from('%PDF-1.7\nx') },
    storage: { putObject: async () => { throw Object.assign(new Error('secret'), { $metadata: { httpStatusCode: 403 } }) } },
  })
  assert.deepEqual((await captureLogs(write.run)).lines.at(-1), 'social audio license diagnostic: step=r2_write category=permission')
  const reserve = harness({
    options: { createCandidate: async () => Buffer.from('%PDF-1.7\nx') },
    reserveError: Object.assign(new Error('secret'), { code: '23514' }),
  })
  assert.deepEqual((await captureLogs(reserve.run)).lines.at(-1), 'social audio license diagnostic: step=db_reserve category=database_constraint')
})

test('domain errors keep their customer-facing outcome and are logged as validation', async () => {
  const h = harness({ options: { createCandidate: async () => { throw new SocialAudioLicensePdfError('customer_name_missing') } } })
  const { result, lines } = await captureLogs(h.run)
  assert.deepEqual(result, { status: 'needs_review' })
  assert.equal(h.license.error_code, 'customer_name_missing')
  assert.equal(lines[0], 'social audio license: customer_name_missing')
  assert.equal(lines[1], 'social audio license diagnostic: step=unknown category=validation')
})

test('file and render failures are tagged with their step', async () => {
  await assert.rejects(createSocialAudioLicensePdf({
    orderId, paidAt: new Date(), licenseVersion: '9.9', licenseTextSha256: 'x', individualName: 'Ada',
  }), error => {
    assert.equal(error.code, 'license_version_unavailable')
    assert.equal(describeLicenseFailure(error), 'social audio license diagnostic: step=pdf_render category=validation')
    return true
  })
})
