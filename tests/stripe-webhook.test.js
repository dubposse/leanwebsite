import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, describe, it } from 'node:test'
import Stripe from 'stripe'
import { createStripeWebhookHandler } from '../api/stripe-webhook.js'
import { buildRequest, buildResponse, createFakeDb, createFakeStorage } from './helpers/fakes.js'

const SECRET = 'whsec_test_dummy_secret'
const SESSION_ID = 'cs_test_123'
const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const DRAFT_ID = '33333333-3333-4333-8333-333333333333'

function pendingOrder(overrides = {}) {
  return {
    id: ORDER_ID,
    draft_id: DRAFT_ID,
    status: 'pending',
    package_code: 'artist-band-code-and-go',
    amount_cents: 3900,
    currency: 'EUR',
    stripe_checkout_session_id: SESSION_ID,
    stripe_payment_intent_id: null,
    customer_email: null,
    paid_at: null,
    snapshot_key: `orders/${ORDER_ID}/snapshot`,
    ...overrides,
  }
}

function buildEvent({ id = 'evt_1', type = 'checkout.session.completed', session = {} } = {}) {
  return {
    id,
    object: 'event',
    type,
    data: {
      object: {
        id: SESSION_ID,
        object: 'checkout.session',
        payment_status: 'paid',
        amount_total: 3900,
        currency: 'eur',
        client_reference_id: ORDER_ID,
        payment_intent: 'pi_test_1',
        customer_details: { email: 'kunde@example.com' },
        ...session,
      },
    },
  }
}

function signedRequest(payload, { signature, method = 'POST', secret = SECRET } = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const headers = {}
  const sig = signature === undefined ? Stripe.webhooks.generateTestHeaderString({ payload: body, secret }) : signature

  if (sig !== null) headers['stripe-signature'] = sig

  return buildRequest(body, { method, headers })
}

function paidCleanupHarness({ siblingStatus, stripeStates = ['terminal'], readActive = false,
  failFinalization = false, failLookup = false, liveMode = true } = {}) {
  const db = createFakeDb()
  const storage = createFakeStorage()
  const getObject = storage.getObject.bind(storage)
  storage.getObject = async key => {
    const object = await getObject(key)
    return object && { ...object, size: object.body.length }
  }
  const currentKey = `drafts/${DRAFT_ID}/content-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
  const previousKey = `drafts/${DRAFT_ID}/content-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`
  const snapshotKey = `orders/${ORDER_ID}/snapshot`
  const licenseKey = `social-audio/licenses/${ORDER_ID}/license.pdf`
  const snapshot = Buffer.from('{"loop":"test"}')
  const license = Buffer.from('%PDF-1.7 test license')
  storage.objects.set(currentKey, { body: Buffer.from('current'), contentType: 'application/json' })
  storage.objects.set(previousKey, { body: Buffer.from('previous'), contentType: 'application/json' })
  storage.objects.set(snapshotKey, { body: snapshot, contentType: 'application/json' })
  storage.objects.set(licenseKey, { body: license, contentType: 'application/pdf' })
  db.drafts.push({ id: DRAFT_ID, builder_id: 'social', status: 'draft', storage_key: currentKey })
  db.orders.push(pendingOrder({ package_code: 'social-audio', amount_cents: 990,
    snapshot_sha256: createHash('sha256').update(snapshot).digest('hex'),
    snapshot_size: snapshot.length, snapshot_content_type: 'application/json' }))
  if (siblingStatus) db.orders.push(pendingOrder({ id: '44444444-4444-4444-8444-444444444444',
    package_code: 'social-audio', status: siblingStatus, stripe_checkout_session_id: 'cs_sibling', created_at: new Date() }))
  const state = { previous_storage_key: previousKey, cleanup_operation_id: null, cleanup_completed_at: null }
  const queue = new Map()
  const logs = []
  const logger = { info: message => logs.push(JSON.parse(message)), error: message => logs.push(JSON.parse(message)) }
  let now = Date.now()
  let stripeCalls = 0
  let licenseCalls = 0
  const stripe = { checkout: { sessions: { retrieve: async id => {
    const result = stripeStates[Math.min(stripeCalls, stripeStates.length - 1)]
    stripeCalls += 1
    return { id, livemode: liveMode, status: result === 'terminal' ? 'expired' : 'complete', payment_status: 'unpaid' }
  } } } }
  const originalQuery = db.query
  db.query = async (statement, parameters = [], options) => {
    if (statement.includes('SELECT o.id, o.draft_id') && statement.includes('WHERE o.id = $1')) {
      if (failLookup) throw new Error('private database details')
      const order = db.orders.find(item => item.id === parameters[0])
      return order ? [{ ...order, ...state, builder_slug: 'social-audio' }] : []
    }
    if (statement.includes('FROM orders WHERE draft_id = $1 ORDER BY id LIMIT 51')) {
      return db.orders.filter(order => order.draft_id === parameters[0]).map(order => ({ ...order }))
    }
    if (statement.includes('SELECT d.id, d.status, d.storage_key')) {
      return [{ ...db.drafts[0], ...state, builder_slug: 'social-audio' }]
    }
    if (statement.includes('INSERT INTO social_audio_draft_storage')) return []
    if (statement.includes('WITH candidate AS MATERIALIZED') && statement.includes('queued AS')) {
      if (state.cleanup_completed_at || (state.cleanup_operation_id && state.cleanup_until > now)) return []
      state.cleanup_operation_id = parameters[1]
      state.cleanup_started_at = state.cleanup_started_at ?? new Date(now)
      state.cleanup_until = now + 120000
      for (const key of [currentKey, previousKey]) {
        const existing = queue.get(key)
        if (existing?.deleted_at) continue
        queue.set(key, { ...existing, object_key: key, draft_id: DRAFT_ID, category: 'draft',
          reason: 'paid_draft', cleanup_operation_id: parameters[1], attempt_count: existing?.attempt_count ?? 0,
          next_attempt_at: existing?.next_attempt_at ?? now })
      }
      return [{ id: DRAFT_ID, storage_key: currentKey, previous_storage_key: previousKey }]
    }
    if (statement.includes('FOR UPDATE')) return []
    if (statement.includes('q.draft_id = $1 AND q.deleted_at IS NULL') && statement.includes('ORDER BY q.next_attempt_at')) {
      return [...queue.values()].filter(item => !item.deleted_at && item.next_attempt_at <= now).map(item => ({ ...item }))
    }
    if (statement.includes('WHERE q.object_key = $1 AND q.deleted_at IS NULL')) {
      const item = queue.get(parameters[0])
      return item && !item.deleted_at ? [{ ...item, builder_slug: 'social-audio', storage_key: currentKey,
        previous_storage_key: previousKey, active_cleanup_operation_id: state.cleanup_operation_id,
        cleanup_started_at: state.cleanup_started_at, pending_active: false, draft_read_active: readActive }] : []
    }
    if (statement.includes('SET deletion_started_at = COALESCE')) {
      const item = queue.get(parameters[0])
      item.deletion_started_at = new Date(now)
      item.attempt_count += 1
      return [{ object_key: item.object_key }]
    }
    if (statement.includes('SET next_attempt_at = clock_timestamp() + make_interval')) {
      const item = queue.get(parameters[0])
      item.next_attempt_at = now + parameters[1] * 1000
      item.last_error_code = parameters[2]
      return [{ object_key: item.object_key, attempt_count: item.attempt_count }]
    }
    if (statement.includes('SET deleted_at = clock_timestamp()')) {
      const item = queue.get(parameters[0])
      item.deleted_at = new Date(now)
      return [{ object_key: item.object_key }]
    }
    if (statement.includes('SET\n    cleanup_completed_at = clock_timestamp()')) {
      if (failFinalization) throw new Error('private database details')
      if (state.cleanup_operation_id !== parameters[1] || [...queue.values()].some(item => !item.deleted_at)) return []
      state.cleanup_completed_at = new Date(now)
      state.cleanup_operation_id = null
      return [{ draft_id: DRAFT_ID }]
    }
    return originalQuery(statement, parameters, options)
  }
  db.transaction = async callback => Promise.all(callback({ query: db.query }))
  const handler = createStripeWebhookHandler({
    getSecret: () => SECRET, getDb: () => db, getStripeClient: () => stripe, storage, logger,
    env: { SOCIAL_AUDIO_CLEANUP_ENABLED: 'false', STRIPE_SECRET_KEY: liveMode ? 'sk_live_placeholder' : 'sk_test_placeholder' },
    issueLicense: async () => { licenseCalls += 1; return { status: 'ready' } },
  })
  const send = async (event = buildEvent({ session: { amount_total: 990 } })) => {
    const response = buildResponse()
    await handler(signedRequest(event), response)
    return response
  }
  return { db, storage, state, queue, logs, currentKey, previousKey, snapshotKey, licenseKey, snapshot, license,
    send, advance: milliseconds => { now += milliseconds },
    stripeCalls: () => stripeCalls, licenseCalls: () => licenseCalls }
}

describe('immediate Social Audio cleanup integration', () => {
  it('cleans both drafts with the cron disabled, preserves purchased objects, and handles replays', async () => {
    const harness = paidCleanupHarness()
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.db.orders[0].status, 'paid')
    assert.equal(harness.db.drafts[0].status, 'locked')
    assert.equal(harness.licenseCalls(), 1)
    assert.equal(harness.storage.objects.has(harness.currentKey), false)
    assert.equal(harness.storage.objects.has(harness.previousKey), false)
    assert.deepEqual(harness.storage.objects.get(harness.snapshotKey).body, harness.snapshot)
    assert.deepEqual(harness.storage.objects.get(harness.licenseKey).body, harness.license)
    assert.equal(harness.storage.deleteCalls, 2)
    assert.ok([...harness.queue.values()].every(item => item.deleted_at))
    assert.deepEqual(harness.logs[0], { event: 'social_audio_paid_draft_cleanup', status: 'completed',
      claimed: true, completed: true, claimedDraftFiles: 2, deletedDraftFiles: 2 })
    const paidAt = harness.db.orders[0].paid_at
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.db.orders[0].paid_at, paidAt)
    assert.equal(harness.licenseCalls(), 2)
    assert.equal(harness.storage.deleteCalls, 2)
    assert.deepEqual(harness.logs[1], { event: 'social_audio_paid_draft_cleanup', status: 'skipped',
      reason: 'claim_unavailable', claimed: false })
  })

  for (const liveMode of [true, false]) {
    it(`passes Stripe and ${liveMode ? 'live' : 'test'} mode to the second safety check`, async () => {
      const harness = paidCleanupHarness({ siblingStatus: 'failed', liveMode })
      assert.equal((await harness.send()).statusCode, 200)
      assert.equal(harness.stripeCalls(), 2)
      assert.equal(harness.storage.deleteCalls, 2)
      assert.equal(harness.logs[0].status, 'completed')
    })
  }

  for (const siblingStatus of ['pending', 'failed']) {
    it(`does not claim cleanup for an unresolved ${siblingStatus} sibling order`, async () => {
      const harness = paidCleanupHarness({ siblingStatus, stripeStates: ['open'] })
      assert.equal((await harness.send()).statusCode, 200)
      assert.equal(harness.db.orders[0].status, 'paid')
      assert.equal(harness.licenseCalls(), 1)
      assert.equal(harness.queue.size, 0)
      assert.equal(harness.storage.deleteCalls, 0)
      assert.deepEqual(harness.logs[0], { event: 'social_audio_paid_draft_cleanup', status: 'skipped',
        reason: 'payment_unknown', claimed: false })
    })
  }

  it('rechecks sibling payment state after the claim before deleting', async () => {
    const harness = paidCleanupHarness({ siblingStatus: 'failed', stripeStates: ['terminal', 'open'] })
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.stripeCalls(), 2)
    assert.equal(harness.storage.deleteCalls, 0)
    assert.equal(harness.queue.size, 2)
    assert.ok([...harness.queue.values()].every(item => item.last_error_code === 'payment_state_unknown'))
    assert.deepEqual(harness.logs[0], { event: 'social_audio_paid_draft_cleanup', status: 'deferred',
      claimed: true, completed: false, claimedDraftFiles: 2, deletedDraftFiles: 0,
      reasons: ['payment_state_no_longer_terminal'] })
  })

  it('preserves both drafts if the paid snapshot fails integrity verification', async () => {
    const harness = paidCleanupHarness()
    harness.storage.objects.get(harness.snapshotKey).body = Buffer.from('tampered')
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.storage.deleteCalls, 0)
    assert.equal(harness.queue.size, 0)
    assert.equal(harness.logs[0].reason, 'snapshot_invalid')
  })

  it('keeps failed deletions queued and retries them after the lease and backoff', async () => {
    const harness = paidCleanupHarness()
    harness.storage.failDelete = true
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.db.orders[0].status, 'paid')
    assert.equal(harness.licenseCalls(), 1)
    assert.ok([...harness.queue.values()].every(item => !item.deleted_at && item.last_error_code === 'delete_failed'))
    assert.deepEqual(harness.logs[0], { event: 'social_audio_paid_draft_cleanup', status: 'failed',
      claimed: true, completed: false, claimedDraftFiles: 2, deletedDraftFiles: 0,
      failures: { stripe: 0, r2: 2, database: 0 }, retry: 'pending' })
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.storage.deleteCalls, 2)
    harness.storage.failDelete = false
    harness.advance(120001)
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.storage.deleteCalls, 4)
    assert.ok([...harness.queue.values()].every(item => item.deleted_at))
    assert.equal(harness.logs.at(-1).status, 'completed')
    assert.deepEqual(harness.storage.objects.get(harness.snapshotKey).body, harness.snapshot)
    assert.deepEqual(harness.storage.objects.get(harness.licenseKey).body, harness.license)
  })

  it('reports partial deletion without claiming full completion', async () => {
    const harness = paidCleanupHarness()
    const remove = harness.storage.deleteObject
    harness.storage.deleteObject = async (key, options) => {
      if (key === harness.previousKey) throw new Error('private storage error')
      return remove(key, options)
    }
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.storage.objects.has(harness.currentKey), false)
    assert.equal(harness.storage.objects.has(harness.previousKey), true)
    assert.equal(harness.queue.get(harness.previousKey).last_error_code, 'delete_failed')
    assert.deepEqual(harness.logs[0], { event: 'social_audio_paid_draft_cleanup', status: 'failed',
      claimed: true, completed: false, claimedDraftFiles: 2, deletedDraftFiles: 1,
      failures: { stripe: 0, r2: 1, database: 0 }, retry: 'pending' })
  })

  it('reports an active read after the claim as deferred rather than completed', async () => {
    const harness = paidCleanupHarness({ readActive: true })
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.storage.deleteCalls, 0)
    assert.ok([...harness.queue.values()].every(item => item.last_error_code === 'read_active'))
    assert.equal(harness.logs[0].status, 'deferred')
    assert.equal(harness.logs[0].claimed, true)
    assert.equal(harness.logs[0].completed, false)
    assert.doesNotMatch(JSON.stringify(harness.logs), /11111111|33333333|cs_sibling|sk_live|kunde@example/)
  })

  it('reports exceptions after a claim without exposing details or changing the payment', async () => {
    const harness = paidCleanupHarness({ failFinalization: true })
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.db.orders[0].status, 'paid')
    assert.equal(harness.licenseCalls(), 1)
    assert.deepEqual(harness.logs[0], { event: 'social_audio_paid_draft_cleanup', status: 'failed',
      reason: 'processing_exception', claimed: true, completed: false, claimedDraftFiles: 2, deletedDraftFiles: 2 })
    assert.doesNotMatch(JSON.stringify(harness.logs), /private database details/)
  })

  it('reports exceptions before a claim without exposing details or changing the payment', async () => {
    const harness = paidCleanupHarness({ failLookup: true })
    assert.equal((await harness.send()).statusCode, 200)
    assert.equal(harness.db.orders[0].status, 'paid')
    assert.equal(harness.licenseCalls(), 1)
    assert.equal(harness.queue.size, 0)
    assert.deepEqual(harness.logs[0], { event: 'social_audio_paid_draft_cleanup', status: 'failed', reason: 'exception' })
    assert.doesNotMatch(JSON.stringify(harness.logs), /private database details/)
  })
})

describe('POST /api/stripe-webhook', () => {
  let db
  let handler

  const send = async (payload, options) => {
    const res = buildResponse()
    await handler(signedRequest(payload, options), res)
    return res
  }

  beforeEach(() => {
    db = createFakeDb()
    db.drafts.push({ id: DRAFT_ID, builder_id: 'b1', status: 'draft', access_token_hash: null })
    db.orders.push(pendingOrder())
    handler = createStripeWebhookHandler({ getSecret: () => SECRET, getDb: () => db })
  })

  describe('signature handling', () => {
    it('rejects an invalid signature with 400 and changes nothing', async () => {
      const res = await send(buildEvent(), { signature: 't=1,v1=deadbeef' })
      assert.equal(res.statusCode, 400)
      assert.equal(db.orders[0].status, 'pending')
      assert.equal(db.events.size, 0)
    })

    it('rejects a missing signature header with 400', async () => {
      assert.equal((await send(buildEvent(), { signature: null })).statusCode, 400)
    })

    it('rejects a payload modified after signing', async () => {
      const body = JSON.stringify(buildEvent())
      const signature = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET })
      const res = await send(body.replace('3900', '1'), { signature })
      assert.equal(res.statusCode, 400)
      assert.equal(db.orders[0].status, 'pending')
    })

    it('rejects a signature made with another secret', async () => {
      assert.equal((await send(buildEvent(), { secret: 'whsec_other' })).statusCode, 400)
    })

    it('rejects non-POST methods with 405', async () => {
      const res = await send(buildEvent(), { method: 'GET' })
      assert.equal(res.statusCode, 405)
      assert.equal(res.headers.Allow, 'POST')
    })

    it('answers 500 when the webhook secret is not configured', async () => {
      handler = createStripeWebhookHandler({
        getSecret: () => {
          throw new Error('missing')
        },
        getDb: () => db,
      })
      assert.equal((await send(buildEvent())).statusCode, 500)
    })
  })

  describe('event handling', () => {
    it('attempts license issuing after Social Audio payment without undoing payment on failure', async () => {
      db.orders[0].package_code = 'social-audio'
      db.orders[0].amount_cents = 990
      let calls = 0
      handler = createStripeWebhookHandler({
        getSecret: () => SECRET, getDb: () => db, getStripeClient: () => ({}),
        issueLicense: async ({ orderId }) => {
          calls += 1
          assert.equal(orderId, ORDER_ID)
          assert.equal(db.orders[0].status, 'paid')
          throw new Error('simulated failure')
        },
      })
      const event = buildEvent({ session: { amount_total: 990 } })
      assert.equal((await send(event)).statusCode, 200)
      assert.equal(db.orders[0].status, 'paid')
      const paidAt = db.orders[0].paid_at
      assert.equal((await send(event)).statusCode, 200)
      assert.equal(calls, 2)
      assert.equal(db.orders[0].paid_at, paidAt)
      assert.equal((await send(buildEvent({ id: 'evt_second', session: { amount_total: 990 } }))).statusCode, 200)
      assert.equal(calls, 3)
      assert.equal(db.orders[0].paid_at, paidAt)
      for (const change of [{ amount_total: 991 }, { currency: 'usd' },
        { client_reference_id: '22222222-2222-4222-8222-222222222222' },
        { id: 'cs_foreign' }, { payment_status: 'unpaid' }]) {
        await send(buildEvent({ session: { amount_total: 990, ...change } }))
        assert.equal(calls, 3)
      }
      db.orders[0].status = 'refunded'
      await send(event)
      assert.equal(calls, 3)
    })

    it('marks the order paid and locks the draft for checkout.session.completed', async () => {
      const res = await send(buildEvent())
      assert.equal(res.statusCode, 200)
      assert.equal(db.orders[0].status, 'paid')
      assert.ok(db.orders[0].paid_at)
      assert.equal(db.orders[0].stripe_payment_intent_id, 'pi_test_1')
      assert.equal(db.orders[0].customer_email, 'kunde@example.com')
      assert.equal(db.drafts[0].status, 'locked')
      assert.equal(db.events.get('evt_1').outcome, 'paid')
      assert.equal(db.events.get('evt_1').review_reason, null)
    })

    it('does not fail payment acknowledgment when immediate Draft cleanup fails', async () => {
      db.orders[0].package_code = 'social-audio'
      db.orders[0].amount_cents = 990
      handler = createStripeWebhookHandler({
        getSecret: () => SECRET,
        getDb: () => db,
        getStripeClient: () => ({}),
        env: { SOCIAL_AUDIO_CLEANUP_ENABLED: 'true' },
        issueLicense: async () => ({ status: 'ready' }),
        cleanupPaidDraft: async ({ orderId }) => {
          assert.equal(orderId, ORDER_ID)
          assert.equal(db.orders[0].status, 'paid')
          throw new Error('simulated cleanup failure')
        },
      })

      const response = await send(buildEvent({ session: { amount_total: 990 } }))
      assert.equal(response.statusCode, 200)
      assert.equal(db.orders[0].status, 'paid')
    })

    it('runs immediate cleanup on payment and replay even when the cron is disabled', async () => {
      db.orders[0].package_code = 'social-audio'
      db.orders[0].amount_cents = 990
      let cleanupCalls = 0
      handler = createStripeWebhookHandler({
        getSecret: () => SECRET, getDb: () => db, getStripeClient: () => ({}),
        env: { SOCIAL_AUDIO_CLEANUP_ENABLED: 'false' },
        issueLicense: async () => ({ status: 'ready' }),
        cleanupPaidDraft: async ({ storage, orderId }) => {
          assert.equal(orderId, ORDER_ID)
          assert.equal(typeof storage.getObject, 'function')
          assert.equal(typeof storage.deleteObject, 'function')
          cleanupCalls += 1
        },
      })
      const event = buildEvent({ session: { amount_total: 990 } })
      assert.equal((await send(event)).statusCode, 200)
      assert.equal((await send(event)).statusCode, 200)
      assert.equal(db.orders[0].status, 'paid')
      assert.equal(cleanupCalls, 2)
    })

    it('marks the order paid for checkout.session.async_payment_succeeded', async () => {
      await send(buildEvent({ type: 'checkout.session.async_payment_succeeded' }))
      assert.equal(db.orders[0].status, 'paid')
    })

    it('does not mark unpaid sessions as paid and keeps the draft editable', async () => {
      const res = await send(buildEvent({ session: { payment_status: 'unpaid' } }))
      assert.equal(res.statusCode, 200)
      assert.equal(db.orders[0].status, 'pending')
      assert.equal(db.drafts[0].status, 'draft')
    })

    it('ignores unknown event types without touching the database', async () => {
      const res = await send(buildEvent({ type: 'customer.created' }))
      assert.equal(res.statusCode, 200)
      assert.equal(db.queries.length, 0)
      assert.equal(db.events.size, 0)
    })

    it('closes foreign sessions without changing any order and flags them for review', async () => {
      const res = await send(buildEvent({ session: { id: 'cs_test_foreign', metadata: { order_id: ORDER_ID } } }))
      assert.equal(res.statusCode, 200)
      assert.equal(db.orders[0].status, 'pending')
      assert.equal(db.events.get('evt_1').review_reason, 'unknown_checkout_session')
    })

    it('drops an invalid customer email instead of failing', async () => {
      await send(buildEvent({ session: { customer_details: { email: 'not an email' } } }))
      assert.equal(db.orders[0].status, 'paid')
      assert.equal(db.orders[0].customer_email, null)
    })
  })

  describe('validation against stored order data', () => {
    for (const [name, session, reason] of [
      ['amount', { amount_total: 100 }, 'amount_mismatch'],
      ['currency', { currency: 'usd' }, 'currency_mismatch'],
      ['client_reference_id', { client_reference_id: '22222222-2222-4222-8222-222222222222' }, 'reference_mismatch'],
      ['missing client_reference_id', { client_reference_id: null }, 'reference_mismatch'],
    ]) {
      it(`leaves the order pending and flags it on ${name} mismatch`, async () => {
        const res = await send(buildEvent({ session }))
        assert.equal(res.statusCode, 200)
        assert.equal(db.orders[0].status, 'pending')
        assert.equal(db.orders[0].paid_at, null)
        assert.equal(db.drafts[0].status, 'draft')
        assert.equal(db.events.get('evt_1').review_reason, reason)
        assert.equal(db.events.get('evt_1').order_id, ORDER_ID)
      })
    }

    it('never marks an order without a stored snapshot as paid', async () => {
      db.orders[0].snapshot_key = null
      const res = await send(buildEvent())
      assert.equal(res.statusCode, 200)
      assert.equal(db.orders[0].status, 'pending')
      assert.equal(db.events.get('evt_1').review_reason, 'snapshot_missing')
    })

    it('keeps the snapshot reference of a paid order unchanged', async () => {
      const before = db.orders[0].snapshot_key
      await send(buildEvent())
      assert.equal(db.orders[0].status, 'paid')
      assert.equal(db.orders[0].snapshot_key, before)
    })

    it('reports every mismatch at once', async () => {
      await send(buildEvent({ session: { amount_total: 1, currency: 'usd' } }))
      assert.equal(db.events.get('evt_1').review_reason, 'amount_mismatch,currency_mismatch')
    })
  })

  describe('idempotency and failure handling', () => {
    it('processes a redelivered event only once', async () => {
      await send(buildEvent())
      const paidAt = db.orders[0].paid_at
      const writes = db.queries.length
      const res = await send(buildEvent())
      assert.equal(res.statusCode, 200)
      assert.equal(db.queries.length, writes + 1)
      assert.equal(db.orders[0].paid_at, paidAt)
    })

    it('does not reprocess an already paid order for a new event id and needs no review', async () => {
      db.orders[0] = pendingOrder({ status: 'paid', paid_at: new Date('2026-01-01') })
      const paidAt = db.orders[0].paid_at
      await send(buildEvent({ id: 'evt_2' }))
      assert.equal(db.orders[0].paid_at, paidAt)
      assert.equal(db.events.get('evt_2').review_reason, null)
    })

    it('accepts a verified late payment confirmation for a failed order', async () => {
      db.orders[0] = pendingOrder({ status: 'failed', package_code: 'social-audio', amount_cents: 990 })
      await send(buildEvent({ session: { amount_total: 990 } }))
      assert.equal(db.orders[0].status, 'paid')
      assert.ok(db.orders[0].paid_at)
      assert.equal(db.events.get('evt_1').outcome, 'paid')
    })

    it('does not change failed-order webhook behavior for other builders', async () => {
      db.orders[0] = pendingOrder({ status: 'failed' })
      await send(buildEvent())
      assert.equal(db.orders[0].status, 'failed')
      assert.equal(db.events.get('evt_1').review_reason, 'order_failed')
    })

    it('still flags a payment for a refunded order', async () => {
      db.orders[0] = pendingOrder({ status: 'refunded' })
      await send(buildEvent())
      assert.equal(db.orders[0].status, 'refunded')
      assert.equal(db.events.get('evt_1').review_reason, 'order_refunded')
    })

    it('returns 500 on a database failure, leaves no trace, and succeeds on redelivery', async () => {
      db.failNextWrite = true
      const failed = await send(buildEvent())
      assert.equal(failed.statusCode, 500)
      assert.equal(db.orders[0].status, 'pending')
      assert.equal(db.drafts[0].status, 'draft')
      assert.equal(db.events.size, 0)

      const retried = await send(buildEvent())
      assert.equal(retried.statusCode, 200)
      assert.equal(db.orders[0].status, 'paid')
    })

    it('does not leak details in error responses', async () => {
      db.failNextWrite = true
      const res = await send(buildEvent())
      assert.deepEqual(res.body, { error: 'Processing failed' })
    })
  })
})
