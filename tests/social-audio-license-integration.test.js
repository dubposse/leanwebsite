import assert from 'node:assert/strict'
import test from 'node:test'
import Stripe from 'stripe'
import { createCheckoutHandler } from '../api/checkout.js'
import { createStripeWebhookHandler } from '../api/stripe-webhook.js'
import { createSocialAudioDownloadHandler } from '../api/orders/social-audio-download.js'
import { createSocialAudioLicenseHandler } from '../api/orders/social-audio-license.js'
import { createSocialAudioLicenseStatusHandler } from '../api/orders/social-audio-license-status.js'
import { issueSocialAudioLicense } from '../api/_lib/social-audio-license-store.js'
import { generateAccessToken } from '../api/_lib/tokens.js'
import { buildRequest, buildResponse, createFakeDb, createFakeStorage, createFakeStripe } from './helpers/fakes.js'

const draftId = '33333333-3333-4333-8333-333333333333'
const secret = 'whsec_local_fake'
const headers = { 'content-type': 'application/json' }
const settings = {
  rhythm: 'bounce', kit: 'lofi', melodyMode: 'random', melodySound: 'BabyDoctor.wav',
  melodySeed: 93, chordMode: 0, cleanUp: false, repeatRate: 0, repeatStep: 0,
  repeatCount: 0, kitPitch: 0, vibrato: 0, pitchTarget: 'kit', energy: 0.65,
  bass: 0, space: 0, melody: 0.55, saturation: 0, release: 1,
}

// Model only the state transitions needed by this integration test; this is not a PostgreSQL test.
function addLicenseQueries(db) {
  const query = db.query
  db.query = async (text, args, options) => {
    const license = db.licenses.get(args?.[0])
    const order = db.orders.find(item => item.id === args?.[0])
    if (text.includes("SET status = 'processing'")) {
      if (!license || !order || order.status !== 'paid' || !['pending', 'retryable_error'].includes(license.status)) return []
      if (license.attempt_count >= 10 || db.now() >= new Date(order.paid_at.getTime() + 86400000)) return []
      if (license.last_attempt_at && db.now() - license.last_attempt_at < 30000) return []
      Object.assign(license, { status: 'processing', processing_id: args[1],
        attempt_count: license.attempt_count + 1, last_attempt_at: db.now() })
      return [{ ...license, order_id: order.id, order_status: order.status, package_code: order.package_code,
        paid_at: order.paid_at, stripe_checkout_session_id: order.stripe_checkout_session_id,
        amount_cents: order.amount_cents, currency: order.currency }]
    }
    if (text.includes('SET pdf_sha256')) {
      if (!license || license.processing_id !== args[1]
        || (license.pdf_sha256 && (license.pdf_sha256 !== args[2] || license.pdf_size !== args[3]))) return []
      Object.assign(license, { pdf_sha256: args[2], pdf_size: args[3] })
      return [{ order_id: args[0] }]
    }
    if (text.includes("SET status = 'ready'")) {
      if (!license || license.processing_id !== args[1] || order.status !== 'paid') return []
      license.status = 'ready'
      return [{ order_id: args[0] }]
    }
    if (text.includes('SET status = $3')) {
      if (!license || license.processing_id !== args[1]) return []
      Object.assign(license, { status: args[2], error_code: args[3] })
      return [{ order_id: args[0] }]
    }
    if (text.includes("SET status = 'needs_review'")) return []
    if (text.includes('ELSE status END AS status')
      || text.includes('SELECT status, pdf_sha256, pdf_size FROM social_audio_licenses')) {
      return license ? [{ ...license }] : []
    }
    const result = await query(text, args, options)
    if (text.includes('INSERT INTO social_audio_licenses') && result.length) {
      Object.assign(db.licenses.get(args[0]), { status: 'pending', attempt_count: 0, pdf_sha256: null, pdf_size: null })
    }
    return result
  }
}

test('checkout, signed payment, recoverable issue and independent protected downloads work together with fakes', async () => {
  const db = createFakeDb()
  addLicenseQueries(db)
  const storage = createFakeStorage()
  const stripe = createFakeStripe()
  const access = generateAccessToken()
  let now = Date.parse('2026-03-28T12:34:56Z')
  db.now = () => new Date(now)
  db.builders.push({ id: 'b3', slug: 'social-audio', name: 'Social Audio', active: true })
  const key = `drafts/${draftId}/content`
  db.drafts.push({ id: draftId, builder_id: 'b3', status: 'draft', access_token_hash: access.hash, storage_key: key })
  storage.objects.set(key, { body: Buffer.from(JSON.stringify(settings)), contentType: 'application/json' })
  const credentials = { draftId, draftToken: access.token }
  const send = async (handler, body, requestHeaders = headers) => {
    const res = buildResponse()
    await handler(buildRequest(body, { headers: requestHeaders }), res)
    return res
  }
  const checkout = createCheckoutHandler({ getDb: () => db, getStripeClient: () => stripe,
    resolveSiteUrl: () => 'https://example.test', storage })
  assert.equal((await send(checkout, { ...credentials, builder: 'social-audio', package: 'social-audio',
    licenseConsent: true, licenseVersion: '1.0' })).statusCode, 200)
  const [order] = db.orders
  assert.equal(db.licenses.get(order.id).license_version, '1.0')
  const session = stripe.sessions.get(order.stripe_checkout_session_id)
  Object.assign(session, { payment_status: 'paid', amount_total: 990, currency: 'eur',
    client_reference_id: order.id, customer_details: { individual_name: 'Zoë Müller', business_name: null } })
  const event = { id: 'evt_local_fake', type: 'checkout.session.completed', data: { object: session } }
  const payload = JSON.stringify(event)
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret })
  let failLicenseStorage = true
  const getObject = storage.getObject
  storage.getObject = async (objectKey, options) => {
    if (failLicenseStorage && objectKey.startsWith('social-audio/licenses/')) throw new Error('simulated outage')
    return getObject(objectKey, options)
  }
  const issue = options => issueSocialAudioLicense({ ...options, storage })
  const webhook = createStripeWebhookHandler({ getSecret: () => secret, getDb: () => db,
    getStripeClient: () => stripe, issueLicense: issue })
  assert.equal((await send(webhook, payload, { 'stripe-signature': signature })).statusCode, 200)
  assert.equal(order.status, 'paid')
  assert.equal(db.licenses.get(order.id).status, 'retryable_error')
  const paidAt = order.paid_at.getTime()
  assert.equal((await send(webhook, payload, { 'stripe-signature': signature })).statusCode, 200)
  assert.equal(db.licenses.get(order.id).attempt_count, 1)
  const wav = createSocialAudioDownloadHandler({ getDb: () => db, storage })
  assert.equal((await send(wav, credentials)).statusCode, 200)

  failLicenseStorage = false
  now += 30000
  assert.equal((await send(webhook, payload, { 'stripe-signature': signature })).statusCode, 200)
  assert.equal(db.licenses.get(order.id).status, 'ready')
  const status = createSocialAudioLicenseStatusHandler({ getDb: () => db, getStripeClient: () => stripe, issue })
  assert.equal((await send(status, credentials)).body.status, 'ready')
  const pdf = createSocialAudioLicenseHandler({ getDb: () => db, storage })
  for (let i = 0; i < 2; i += 1) {
    const result = await send(pdf, credentials)
    assert.equal(result.statusCode, 200)
    assert.match(result.body.subarray(0, 5).toString('ascii'), /^%PDF-/)
  }
  assert.equal(db.licenses.get(order.id).attempt_count, 2)
  assert.equal(order.paid_at.getTime(), paidAt)
  now = paidAt + 24 * 60 * 60 * 1000
  assert.equal((await send(pdf, credentials)).body.code, 'download_expired')
  assert.equal((await send(wav, credentials)).body.code, 'download_expired')
  assert.equal((await send(status, credentials)).body.code, 'download_expired')
  assert.equal((await send(webhook, payload, { 'stripe-signature': signature })).statusCode, 200)
  assert.equal(db.licenses.get(order.id).attempt_count, 2)
  assert.equal(order.paid_at.getTime(), paidAt)
})
