import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSocialAudioLicenseStatusHandler } from '../api/orders/social-audio-license-status.js'
import { generateAccessToken } from '../api/_lib/tokens.js'
import { buildRequest, buildResponse, createFakeDb } from './helpers/fakes.js'

test('license retries require valid credentials, a paid Social Audio order and an open download window', async () => {
  const db = createFakeDb()
  const access = generateAccessToken()
  const draftId = '33333333-3333-4333-8333-333333333333'
  const orderId = '11111111-1111-4111-8111-111111111111'
  const start = Date.parse('2026-03-28T12:34:56Z')
  let now = start
  let attempts = 0
  db.now = () => new Date(now)
  db.builders.push({ id: 'b3', slug: 'social-audio', name: 'Social Audio', active: true })
  db.drafts.push({ id: draftId, builder_id: 'b3', status: 'locked', access_token_hash: access.hash })
  db.orders.push({ id: orderId, draft_id: draftId, status: 'paid', package_code: 'social-audio',
    paid_at: new Date(start), snapshot_key: `orders/${orderId}/snapshot` })
  const handler = createSocialAudioLicenseStatusHandler({
    getDb: () => db, getStripeClient: () => ({}), issue: async () => { attempts += 1; return { status: 'ready' } },
  })
  const call = async body => {
    const res = buildResponse()
    await handler(buildRequest(body, { headers: { 'content-type': 'application/json' } }), res)
    return res
  }
  const body = { draftId, draftToken: access.token }
  assert.equal((await call({ ...body, draftToken: 'invalid' })).statusCode, 404)
  assert.equal(attempts, 0)
  assert.deepEqual((await call(body)).body, { status: 'ready', orderId })
  assert.equal(attempts, 1)
  db.orders[0].status = 'refunded'
  assert.equal((await call(body)).statusCode, 402)
  db.orders[0].status = 'paid'
  now += 24 * 60 * 60 * 1000
  assert.equal((await call(body)).statusCode, 410)
  assert.equal(attempts, 1)
})
