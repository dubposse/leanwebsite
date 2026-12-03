import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, describe, it } from 'node:test'
import { createSocialAudioLicenseHandler } from '../api/orders/social-audio-license.js'
import { generateAccessToken } from '../api/_lib/tokens.js'
import { buildRequest, buildResponse, createFakeDb, createFakeStorage } from './helpers/fakes.js'

const draftId = '33333333-3333-4333-8333-333333333333'
const orderId = '11111111-1111-4111-8111-111111111111'
const key = `social-audio/licenses/${orderId}/license.pdf`
const bytes = Buffer.from('%PDF-1.7\nexample\n%%EOF')
const paidTime = Date.parse('2026-03-28T12:34:56Z')

describe('protected Social Audio license download', () => {
  let db, storage, handler, token, license, order, now
  const credentials = () => ({ draftId, draftToken: token })
  const send = async (input = credentials(), method = 'POST') => {
    const response = buildResponse()
    await handler(buildRequest(input, { headers: { 'content-type': 'application/json' }, method }), response)
    return response
  }

  beforeEach(() => {
    db = createFakeDb()
    storage = createFakeStorage()
    const access = generateAccessToken()
    token = access.token
    now = paidTime
    db.now = () => new Date(now)
    db.builders.push({ id: 'b3', slug: 'social-audio', name: 'Social Audio', active: true })
    db.drafts.push({ id: draftId, builder_id: 'b3', status: 'locked', access_token_hash: access.hash })
    order = {
      id: orderId, draft_id: draftId, package_code: 'social-audio', status: 'paid',
      paid_at: new Date(paidTime), snapshot_key: `orders/${orderId}/snapshot`,
    }
    db.orders.push(order)
    license = { status: 'ready', pdf_size: bytes.length, pdf_sha256: createHash('sha256').update(bytes).digest('hex') }
    storage.objects.set(key, { body: bytes, contentType: 'application/pdf' })
    const query = db.query
    db.query = async (text, params) => text.includes('FROM social_audio_licenses WHERE order_id')
      ? params[0] === orderId && license ? [license] : []
      : query(text, params)
    handler = createSocialAudioLicenseHandler({ getDb: () => db, storage })
  })

  it('serves verified bytes with private headers and the stable order-based filename', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await send()
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.body, bytes)
      assert.equal(res.headers['Content-Type'], 'application/pdf')
      assert.equal(res.headers['Content-Disposition'], `attachment; filename="social-audio-${orderId}-license.pdf"`)
      assert.equal(res.headers['Cache-Control'], 'private, no-store, max-age=0')
      assert.equal(res.headers['X-Content-Type-Options'], 'nosniff')
    }
  })

  it('rejects unauthorized, unpaid, refunded and unrelated orders', async () => {
    assert.equal((await send({ draftId, draftToken: 'invalid' })).statusCode, 404)
    order.status = 'pending'
    assert.equal((await send()).statusCode, 402)
    order.status = 'refunded'
    assert.equal((await send()).statusCode, 402)
    order.status = 'paid'
    order.package_code = 'business-pure-code'
    assert.equal((await send()).statusCode, 404)
  })

  it('checks status, metadata, bytes, type and post-read expiry', async () => {
    license.status = 'processing'
    assert.equal((await send()).body.code, 'license_unavailable')
    license.status = 'ready'
    license.pdf_sha256 = 'a'.repeat(64)
    assert.equal((await send()).body.code, 'license_corrupt')
    license.pdf_sha256 = createHash('sha256').update(bytes).digest('hex')
    storage.objects.set(key, { body: bytes, contentType: 'application/json' })
    assert.equal((await send()).body.code, 'license_corrupt')
    storage.objects.set(key, { body: bytes, contentType: 'application/pdf' })
    const originalGet = storage.getObject
    storage.getObject = async (...args) => {
      const object = await originalGet(...args)
      now = paidTime + 24 * 60 * 60 * 1000
      return object
    }
    assert.equal((await send()).body.code, 'download_expired')
  })

  it('rejects the exact expiration instant and later attempts', async () => {
    now = paidTime + 24 * 60 * 60 * 1000 - 1
    assert.equal((await send()).statusCode, 200)
    now += 1
    assert.equal((await send()).statusCode, 410)
    now += 1
    assert.equal((await send()).statusCode, 410)
  })

  it('refuses release when the order is refunded while the object is read', async () => {
    const originalGet = storage.getObject
    storage.getObject = async (...args) => {
      const object = await originalGet(...args)
      order.status = 'refunded'
      return object
    }
    assert.equal((await send()).statusCode, 402)
  })
})
