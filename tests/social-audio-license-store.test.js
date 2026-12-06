import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { issueSocialAudioLicense } from '../api/_lib/social-audio-license-store.js'

const orderId = '11111111-1111-4111-8111-111111111111'
const pdf = Buffer.from('%PDF-1.7\nlicense')
const hash = createHash('sha256').update(pdf).digest('hex')

function harness(initial = {}) {
  let now = Date.parse('2026-03-28T12:34:56Z')
  const license = {
    order_id: orderId, status: 'pending', order_status: 'paid', package_code: 'social-audio',
    paid_at: new Date(now), attempt_count: 0, pdf_sha256: null, pdf_size: null,
    stripe_checkout_session_id: 'cs_test', amount_cents: 990, currency: 'EUR', ...initial,
  }
  const objects = new Map()
  const statements = []
  const sql = {
    async query(statement, args) {
      statements.push(statement)
      if (statement.includes("SET status = 'processing'")) {
        if (license.attempt_count >= 10 || license.order_status !== 'paid'
          || now >= new Date(license.paid_at).getTime() + 86400000
          || !(['pending', 'retryable_error'].includes(license.status)
            || (license.status === 'processing' && license.processing_until <= now))
          || (license.last_attempt_at && license.last_attempt_at > now - 30000)) return []
        license.status = 'processing'
        license.processing_id = args[1]
        license.processing_until = now + 120000
        license.last_attempt_at = now
        license.attempt_count += 1
        return [{ ...license }]
      }
      if (statement.includes('SET pdf_sha256')) {
        if (license.processing_id !== args[1]
          || (license.pdf_sha256 && (license.pdf_sha256 !== args[2] || license.pdf_size !== args[3]))) return []
        license.pdf_sha256 = args[2]
        license.pdf_size = args[3]
        return [{ order_id: orderId }]
      }
      if (statement.includes("SET status = 'ready'")) {
        if (license.processing_id !== args[1] || license.order_status !== 'paid') return []
        license.status = 'ready'
        return [{ order_id: orderId }]
      }
      if (statement.includes('SET status = $3')) {
        if (license.processing_id !== args[1]) return []
        license.status = args[2]
        license.error_code = args[3]
        return [{ order_id: orderId }]
      }
      if (statement.includes("SET status = 'needs_review'")) {
        if (license.order_status !== 'paid' || license.attempt_count < 10
          || now >= new Date(license.paid_at).getTime() + 86400000
          || license.status !== 'processing' || license.processing_until > now) return []
        Object.assign(license, { status: 'needs_review', error_code: 'attempt_limit_reached',
          processing_id: null, processing_until: null })
        return [{ order_id: orderId }]
      }
      if (statement.includes('ELSE status END AS status')) return [{
        ...license, status: ['pending', 'retryable_error'].includes(license.status) && license.attempt_count >= 10
          ? 'needs_review' : license.status,
      }]
      throw new Error('Unexpected query')
    },
  }
  const storage = {
    async getObject(key) { return objects.get(key) ?? null },
    async putObject(key, body, options) {
      assert.equal(options.overwrite, false)
      if (objects.has(key)) throw Object.assign(new Error('exists'), { code: 'OBJECT_EXISTS' })
      objects.set(key, { body, contentType: options.contentType })
    },
  }
  const run = (stripe = {}, options = {}) =>
    issueSocialAudioLicense({ sql, storage, orderId, stripe, createCandidate: async () => pdf, ...options })
  return { license, storage, objects, run, statements, advance: ms => { now += ms } }
}

test('license issuing stores reserved bytes once and repeated calls do not overwrite', async () => {
  const h = harness()
  assert.deepEqual(await h.run(), { status: 'ready' })
  assert.equal(h.license.pdf_sha256, hash)
  assert.equal(h.license.pdf_size, pdf.length)
  assert.deepEqual(await h.run(), { status: 'ready' })
  assert.equal(h.objects.size, 1)
  assert.equal(h.license.attempt_count, 1)
  assert.deepEqual(await h.run(() => { throw new Error('Stripe unavailable') }), { status: 'ready' })
})

test('recovery accepts only an object matching persisted metadata', async () => {
  const h = harness({ status: 'retryable_error', pdf_sha256: hash, pdf_size: pdf.length })
  h.objects.set(`social-audio/licenses/${orderId}/license.pdf`, { body: pdf, contentType: 'application/pdf' })
  assert.deepEqual(await h.run(), { status: 'ready' })
  const corrupt = harness({ status: 'retryable_error', pdf_sha256: hash, pdf_size: pdf.length })
  corrupt.objects.set(`social-audio/licenses/${orderId}/license.pdf`, { body: Buffer.from('%PDF-other'), contentType: 'application/pdf' })
  assert.deepEqual(await corrupt.run(), { status: 'needs_review' })
  assert.equal(corrupt.license.error_code, 'stored_pdf_unverified')
})

test('unverified existing object is never adopted and transient storage errors are retryable', async () => {
  const h = harness()
  h.objects.set(`social-audio/licenses/${orderId}/license.pdf`, { body: pdf, contentType: 'application/pdf' })
  assert.deepEqual(await h.run(), { status: 'needs_review' })
  const transient = harness()
  transient.storage.getObject = async () => { throw new Error('temporary') }
  assert.deepEqual(await transient.run(), { status: 'retryable_error' })
})

test('a write failure can be retried without changing the reserved integrity metadata', async () => {
  const h = harness()
  const put = h.storage.putObject
  h.storage.putObject = async () => { throw new Error('temporary') }
  assert.deepEqual(await h.run(), { status: 'retryable_error' })
  assert.equal(h.license.pdf_sha256, hash)
  h.storage.putObject = put
  h.advance(30000)
  assert.deepEqual(await h.run(), { status: 'ready' })
  assert.equal(h.license.pdf_sha256, hash)
  assert.equal(h.license.attempt_count, 2)
})

test('a different layout cannot replace a reserved PDF when the object is missing', async () => {
  const h = harness({ status: 'retryable_error', pdf_sha256: hash, pdf_size: pdf.length })
  const replacement = Buffer.from('%PDF-1.7\nnew layout')
  assert.deepEqual(await h.run({}, { createCandidate: async () => replacement }), { status: 'needs_review' })
  assert.equal(h.license.error_code, 'pdf_reservation_failed')
  assert.equal(h.license.pdf_sha256, hash)
  assert.equal(h.license.pdf_size, pdf.length)
  assert.equal(h.objects.size, 0)
})

test('expired leases from hard failures stop at ten claims, including concurrent retries', async () => {
  const h = harness()
  h.storage.getObject = async () => new Promise(() => {})
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    void h.run()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.license.attempt_count, attempt)
    assert.deepEqual(await h.run(), { status: 'processing' })
    h.advance(120000)
  }
  const results = await Promise.all([h.run(), h.run(), h.run()])
  assert.deepEqual(results, [{ status: 'needs_review' }, { status: 'needs_review' }, { status: 'needs_review' }])
  assert.equal(h.license.attempt_count, 10)
  assert.equal(h.license.error_code, 'attempt_limit_reached')
  assert.equal(h.license.processing_id, null)
  assert.match(h.statements.find(statement => statement.includes("SET status = 'processing'")), /l\.attempt_count < 10/)
  assert.match(h.statements.find(statement => statement.includes("SET status = 'needs_review'")), /processing_until <= clock_timestamp\(\)/)
})

test('no license attempt is claimed at or after the paid download deadline', async () => {
  const h = harness()
  h.advance(24 * 60 * 60 * 1000)
  assert.deepEqual(await h.run(), { status: 'pending' })
  assert.equal(h.license.attempt_count, 0)
  assert.equal(h.objects.size, 0)
  assert.match(h.statements[0], /clock_timestamp\(\) < o\.paid_at \+ interval '24 hours'/)
})

test('a previously exhausted retryable record is reported for review without an invalid transition', async () => {
  const h = harness({ status: 'retryable_error', attempt_count: 10 })
  assert.deepEqual(await h.run(), { status: 'needs_review' })
  assert.equal(h.license.status, 'retryable_error')
  assert.equal(h.license.attempt_count, 10)
  assert.match(h.statements.find(statement => statement.includes('ELSE status END AS status')), /attempt_count >= 10/)
})

test('parallel attempts cannot acquire the same processing lease', async () => {
  const h = harness()
  let release
  const barrier = new Promise(resolve => { release = resolve })
  const originalGet = h.storage.getObject
  h.storage.getObject = async (...args) => {
    await barrier
    return originalGet(...args)
  }
  const first = h.run()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await h.run(), { status: 'processing' })
  release()
  assert.deepEqual(await first, { status: 'ready' })
  assert.equal(h.license.attempt_count, 1)
})

test('an aborted issue attempt stops before writing and remains retryable', async () => {
  const h = harness()
  const controller = new AbortController()
  let receivedSignal
  const originalGet = h.storage.getObject
  h.storage.getObject = async (key, options) => {
    receivedSignal = options.signal
    const result = await originalGet(key)
    controller.abort()
    return result
  }
  assert.deepEqual(await h.run({}, { signal: controller.signal }), { status: 'retryable_error' })
  assert.equal(receivedSignal, controller.signal)
  assert.equal(h.objects.size, 0)
  assert.equal(h.license.error_code, 'temporary_failure')
})
