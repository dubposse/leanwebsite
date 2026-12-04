import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createSocialAudioDownloadHandler } from '../api/orders/social-audio-download.js'
import { createOrderStatusHandler } from '../api/orders/status.js'
import { HttpError } from '../api/_lib/http.js'
import { processStripeEvent } from '../api/_lib/stripe-events.js'
import { generateAccessToken } from '../api/_lib/tokens.js'
import { createFakeDb, createFakeStorage } from './helpers/fakes.js'

const orderId = '11111111-1111-4111-8111-111111111111'
const credentials = {
  draftId: '4c43c41f-13d8-458c-b7c1-3a4cbdf35cb1',
  draftToken: 'A'.repeat(43),
}
const config = {
  rhythm: 'bounce',
  kit: 'lofi',
  melodyMode: 'random',
  melodySound: 'BabyDoctor.wav',
  melodySeed: 93,
  chordMode: 0,
  cleanUp: false,
  repeatRate: 0,
  repeatStep: 0,
  repeatCount: 0,
  kitPitch: 0,
  vibrato: 0,
  pitchTarget: 'kit',
  energy: 0.65,
  bass: 0,
  space: 0,
  melody: 0.55,
  saturation: 0,
  release: 1,
}

function request(body, method = 'POST') {
  const req = Readable.from([JSON.stringify(body)])
  req.method = method
  req.headers = { 'content-type': 'application/json' }
  return req
}

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
    send(body) { this.body = body; return this },
  }
}

test('paid Social Audio download returns validated settings, not audio bytes', async () => {
  let snapshotOptions
  const handler = createSocialAudioDownloadHandler({
    getDb: () => ({}),
    loadSnapshot: async options => {
      snapshotOptions = options
      return { body: Buffer.from(JSON.stringify(config)), orderId }
    },
  })
  const res = response()

  await handler(request(credentials), res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, { data: config, orderId })
  assert.equal(snapshotOptions.allowSocialAudio, true)
  assert.equal(snapshotOptions.expectedPackage, 'social-audio')
  assert.equal(res.headers['Cache-Control'], 'no-store')
})

test('Social Audio download rejects unrelated paid products', async () => {
  let expectedPackage
  const handler = createSocialAudioDownloadHandler({
    getDb: () => ({}),
    loadSnapshot: async options => {
      expectedPackage = options.expectedPackage
      throw new HttpError(404, 'Order not found', 'order_not_found')
    },
  })
  const res = response()

  await handler(request(credentials), res)

  assert.equal(res.statusCode, 404)
  assert.equal(res.body.error, 'Order not found')
  assert.equal(expectedPackage, 'social-audio')
})

test('Social Audio download reports unpaid orders and invalid stored settings', async () => {
  const paymentError = new HttpError(402, 'Payment is not confirmed')
  paymentError.code = 'not_paid'
  const unpaid = createSocialAudioDownloadHandler({
    getDb: () => ({}),
    loadSnapshot: async () => { throw paymentError },
  })
  const unpaidResponse = response()
  await unpaid(request(credentials), unpaidResponse)
  assert.equal(unpaidResponse.statusCode, 402)
  assert.equal(unpaidResponse.body.code, 'not_paid')

  const invalid = createSocialAudioDownloadHandler({
    getDb: () => ({}),
    loadSnapshot: async () => ({ body: Buffer.from('{"rhythm":"../invalid"}') }),
  })
  const invalidResponse = response()
  await invalid(request(credentials), invalidResponse)
  assert.equal(invalidResponse.statusCode, 409)
  assert.equal(invalidResponse.body.error, 'The saved Social Audio configuration is invalid')
})

test('Social Audio download endpoint accepts POST only', async () => {
  const handler = createSocialAudioDownloadHandler()
  const res = response()

  await handler(request({}, 'GET'), res)

  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.Allow, 'POST')
})

test('real snapshot checks return only the authorized paid order ID across retries', async () => {
  const db = createFakeDb()
  const storage = createFakeStorage()
  const access = generateAccessToken()
  const otherAccess = generateAccessToken()
  const secondId = '22222222-2222-4222-8222-222222222222'
  const body = Buffer.from(JSON.stringify(config))
  const sha256 = createHash('sha256').update(body).digest('hex')
  db.drafts.push({ id: credentials.draftId, builder_id: 'b1', status: 'locked', access_token_hash: access.hash })
  const order = {
    id: orderId,
    draft_id: credentials.draftId,
    status: 'paid',
    paid_at: new Date(),
    package_code: 'social-audio',
    snapshot_key: `orders/${orderId}/snapshot`,
    snapshot_size: body.length,
    snapshot_sha256: sha256,
  }
  db.orders.push(order)
  storage.objects.set(order.snapshot_key, { body, contentType: 'application/json' })
  const getObject = storage.getObject
  storage.getObject = async (...args) => {
    assert.equal(db.socialAudioSnapshotReads.size, 1)
    return getObject(...args)
  }
  const handler = createSocialAudioDownloadHandler({ getDb: () => db, storage })
  const call = async (input) => {
    const res = response()
    await handler(request(input), res)
    return res
  }
  const input = { draftId: credentials.draftId, draftToken: access.token, orderId: secondId }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await call(input)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { data: config, orderId })
    assert.equal(db.socialAudioSnapshotReads.size, 0, JSON.stringify({
      leases: [...db.socialAudioSnapshotReads.entries()],
      releaseQueries: db.queries.filter(query => query.includes('DELETE FROM social_audio_snapshot_read_leases')),
    }))
  }
  const foreign = await call({ ...input, draftToken: otherAccess.token })
  assert.equal(foreign.statusCode, 404)
  assert.equal(foreign.body.orderId, undefined)

  order.status = 'refunded'
  const refunded = await call(input)
  assert.equal(refunded.statusCode, 402)
  assert.equal(refunded.body.orderId, undefined)

  order.status = 'pending'
  const unpaid = await call(input)
  assert.equal(unpaid.statusCode, 402)
  assert.equal(unpaid.body.orderId, undefined)
  order.status = 'paid'
  order.package_code = 'business-pure-code'
  const wrongProduct = await call(input)
  assert.equal(wrongProduct.statusCode, 404)
  assert.equal(wrongProduct.body.orderId, undefined)
  order.package_code = 'social-audio'
  order.snapshot_sha256 = 'a'.repeat(64)
  const corrupt = await call(input)
  assert.equal(corrupt.statusCode, 409)
  assert.equal(corrupt.body.orderId, undefined)

  order.id = secondId
  order.snapshot_key = `orders/${secondId}/snapshot`
  order.snapshot_sha256 = sha256
  storage.objects.set(order.snapshot_key, { body, contentType: 'application/json' })
  const second = await call(input)
  assert.equal(second.statusCode, 200)
  assert.equal(second.body.orderId, secondId)
})

test('Social Audio window starts at first payment and does not change on downloads or webhook replays', async () => {
  const db = createFakeDb()
  const storage = createFakeStorage()
  const access = generateAccessToken()
  const paidTime = Date.parse('2026-03-28T12:34:56.000Z')
  const duration = 24 * 60 * 60 * 1000
  let now = paidTime
  db.now = () => new Date(now)
  const body = Buffer.from(JSON.stringify(config))
  const key = `orders/${orderId}/snapshot`
  db.drafts.push({ id: credentials.draftId, builder_id: 'b1', status: 'draft', access_token_hash: access.hash })
  const order = {
    id: orderId, draft_id: credentials.draftId, status: 'pending', paid_at: null,
    package_code: 'social-audio', amount_cents: 990, currency: 'EUR',
    stripe_checkout_session_id: 'cs_test_audio', snapshot_key: key,
    snapshot_size: body.length, snapshot_sha256: createHash('sha256').update(body).digest('hex'),
  }
  db.orders.push(order)
  storage.objects.set(key, { body, contentType: 'application/json' })
  const download = createSocialAudioDownloadHandler({ getDb: () => db, storage })
  const status = createOrderStatusHandler({ getDb: () => db })
  const input = { draftId: credentials.draftId, draftToken: access.token }
  const call = async handler => {
    const res = response()
    await handler(request(input), res)
    return res
  }
  const event = id => ({
    id, type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_audio', payment_status: 'paid', amount_total: 990, currency: 'eur', client_reference_id: orderId } },
  })

  assert.equal((await processStripeEvent(event('evt_first'), db)).outcome, 'paid')
  assert.equal(order.paid_at.getTime(), paidTime)
  for (const offset of [0, 1000, duration / 2, duration - 1]) {
    now = paidTime + offset
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await call(status)
      assert.equal(current.body.downloadAvailable, true)
      assert.equal(current.body.downloadExpired, false)
      assert.equal(current.body.orderId, orderId)
      assert.equal(current.body.downloadExpiresAt, new Date(paidTime + duration).toISOString())
      assert.equal((await call(download)).statusCode, 200)
    }
    assert.equal((await processStripeEvent(event('evt_first'), db)).outcome, 'duplicate')
    assert.equal((await processStripeEvent(event(`evt_replay_${offset}`), db)).outcome, 'not_pending')
    assert.equal(order.paid_at.getTime(), paidTime)
  }
  for (const offset of [duration, duration + 1, duration + 3600000]) {
    now = paidTime + offset
    const current = await call(status)
    assert.equal(current.body.downloadAvailable, false)
    assert.equal(current.body.downloadExpired, true)
    assert.equal(current.body.downloadExpiresAt, new Date(paidTime + duration).toISOString())
    const result = await call(download)
    assert.equal(result.statusCode, 410)
    assert.equal(result.body.code, 'download_expired')
  }
  assert.equal((await processStripeEvent(event('evt_late'), db)).outcome, 'not_pending')
  assert.equal(order.paid_at.getTime(), paidTime)

  for (const invalid of [null, 'invalid']) {
    order.paid_at = invalid
    assert.equal((await call(status)).statusCode, 409)
    assert.equal((await call(download)).body.code, 'download_window_unavailable')
  }
})

test('Social Audio is not released if the window closes during snapshot retrieval', async () => {
  const db = createFakeDb()
  const storage = createFakeStorage()
  const access = generateAccessToken()
  const paidTime = Date.parse('2026-01-01T00:00:00Z')
  let now = paidTime + 24 * 60 * 60 * 1000 - 1
  db.now = () => new Date(now)
  const body = Buffer.from(JSON.stringify(config))
  const key = `orders/${orderId}/snapshot`
  db.drafts.push({ id: credentials.draftId, builder_id: 'b1', status: 'locked', access_token_hash: access.hash })
  db.orders.push({
    id: orderId, draft_id: credentials.draftId, status: 'paid', paid_at: new Date(paidTime),
    package_code: 'social-audio', snapshot_key: key, snapshot_size: body.length,
    snapshot_sha256: createHash('sha256').update(body).digest('hex'),
  })
  storage.objects.set(key, { body, contentType: 'application/json' })
  const originalGet = storage.getObject
  storage.getObject = async key => {
    const result = await originalGet(key)
    now += 1
    return result
  }
  const handler = createSocialAudioDownloadHandler({ getDb: () => db, storage })
  const res = response()
  await handler(request({ draftId: credentials.draftId, draftToken: access.token }), res)
  assert.equal(res.statusCode, 410)
  assert.equal(res.body.code, 'download_expired')
  assert.equal(res.body.data, undefined)
})
