import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runSocialAudioCleanup } from '../api/_lib/social-audio-cleanup.js'
import { createFakeStorage } from './helpers/fakes.js'

const draftId = '11111111-1111-4111-8111-111111111111'
const objectKey = `drafts/${draftId}/content-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`

function runnerHarness({
  queuedObject = false, failDelete = false, lockHeld = false,
  draftCursor = null, retentionRows = [], ordersByDraft = [],
  queueItem = null, stateItem = null, objectPresent = queuedObject, expectedDelete = false,
  tombstoneRows = [], tombstoneQueueOpen = false, failMarkDeleted = false, loseLease = false,
  orderOwnerRows = [], failClaim = null, failEnsure = false,
  noRowsForMarkDeleted = false, failOrphanInsert = false,
  finalizationRows = [], draftDeleteRows = [],
} = {}) {
  const statements = []
  const cursorWrites = []
  const acceptedCursorWrites = []
  const cursorWriteSignals = []
  const tombstoneCursorWrites = []
  const orphanQueueKeys = []
  const transactionStatements = []
  let markDeletedFailurePending = failMarkDeleted
  let queuePending = queuedObject
  let queueActive = queuedObject
  const sql = {
    async query(statement, parameters = [], options = {}) {
      statements.push(statement)
      if (statement.includes('SET lease_token = $1')) {
        if (lockHeld) return []
        return [{ lease_token: parameters[0], draft_cursor: draftCursor, order_cursor: null,
          draft_retention_cursor: null, order_retention_cursor: null }]
      }
      if (statement.includes('SELECT draft_cursor, order_cursor')) {
        return [{ draft_cursor: null, order_cursor: null,
          draft_retention_cursor: null, order_retention_cursor: null }]
      }
      if (statement.includes('SET lease_token = NULL')) return [{ job_id: true }]
      if (statement.includes('draft_cursor = $2, order_cursor = $3')) {
        cursorWrites.push(parameters.slice(1))
        cursorWriteSignals.push(options.fetchOptions?.signal)
        if (loseLease) return []
        acceptedCursorWrites.push(parameters.slice(1))
        return [{ job_id: true }]
      }
      if (statement.includes('SELECT count(*)::integer AS count')) return [{ count: 0 }]
      if (statement.includes('DELETE FROM social_audio_draft_read_leases')) return []
      if (statement.includes('DELETE FROM social_audio_snapshot_read_leases')) return []
      if (statement.includes('pending_until <= clock_timestamp()')) return []
      if (statement.includes('d.updated_at <= clock_timestamp() - interval')) return retentionRows
      if (statement.includes('FROM orders WHERE draft_id = $1 ORDER BY id LIMIT 51')) return ordersByDraft
      if (statement.includes('SET cleanup_check_after =')) return [{ draft_id: parameters[0] }]
      if (statement.includes('INSERT INTO social_audio_draft_storage')) {
        if (failEnsure) {
          throw Object.assign(new Error('private ensure detail'), {
            code: '23514', constraint: 'social_audio_draft_storage_validate',
          })
        }
        return [{ draft_id: parameters[0] }]
      }
      if (statement.includes('SELECT o.id, o.draft_id') && statement.includes('o.paid_at + interval')) return []
      if (statement.includes('FROM orders o JOIN drafts d') && statement.includes('WHERE o.id = $1')) {
        return orderOwnerRows.filter(row => row.id === parameters[0])
      }
      if (statement.includes("VALUES ($1, $2, $3, $4, 'orphan'")) {
        if (failOrphanInsert) {
          throw Object.assign(new Error('private object key and customer data'), {
            code: '23514', constraint: 'social_audio_cleanup_objects_check',
          })
        }
        orphanQueueKeys.push(parameters[0])
        return [{ object_key: parameters[0] }]
      }
      if (statement.includes('SELECT c.draft_id, c.storage_key, c.attempt_count')) return []
      if (statement.includes('SELECT draft_id, last_list_cursor FROM social_audio_cleanup_tombstones')) return tombstoneRows
      if (statement.includes('DELETE FROM social_audio_cleanup_tombstones t')) {
        return tombstoneQueueOpen ? [] : [{ draft_id: parameters[0] }]
      }
      if (statement.includes('UPDATE social_audio_cleanup_tombstones')) {
        if (statement.includes('last_list_cursor = $2')) tombstoneCursorWrites.push(parameters[1])
        return [{ draft_id: parameters[0] }]
      }
      if (statement.includes('SELECT EXISTS (SELECT 1 FROM social_audio_cleanup_objects')) return [{ queued: false }]
      if (statement.includes('SELECT d.id, d.storage_key, d.updated_at')) {
        return [{ id: draftId, builder_slug: 'social-audio', storage_key: null,
          previous_storage_key: null, pending_storage_key: null, pending_operation_id: null,
          cleanup_operation_id: null, cleanup_completed_at: null, leased: false,
          in_rotation_queue: false, in_cleanup_queue: queueActive }]
      }
      if (statement.includes('FROM social_audio_cleanup_objects q')
        && statement.includes('reason, q.cleanup_operation_id, q.attempt_count')
        && statement.includes('ORDER BY q.next_attempt_at')) {
        if (!queuePending) return []
        return [queueItem ?? { object_key: objectKey, draft_id: draftId, order_id: null,
          category: 'draft', reason: 'orphan', cleanup_operation_id: null, attempt_count: 0 }]
      }
      if (statement.includes('WHERE q.object_key = $1 AND q.deleted_at IS NULL')) {
        if (queueItem?.category === 'snapshot') {
          return [{ ...queueItem, ...stateItem, db_now: new Date(),
            draft_read_active: false, snapshot_read_active: false, tombstone_active: false }]
        }
        return [{ object_key: objectKey, draft_id: draftId, order_id: null, category: 'draft', reason: 'orphan',
          cleanup_operation_id: null, attempt_count: 0, draft_status: 'draft', storage_key: null,
          builder_slug: 'social-audio', previous_storage_key: null, pending_storage_key: null,
          pending_operation_id: null, active_cleanup_operation_id: null, cleanup_started_at: null,
          cleanup_completed_at: null, order_status: null, package_code: null, paid_at: null,
          order_created_at: null, snapshot_key: null, snapshot_sha256: null, snapshot_size: null,
          stripe_checkout_session_id: null, db_now: new Date(), draft_read_active: false,
          snapshot_read_active: false, tombstone_active: false, ...queueItem, ...stateItem }]
      }
      if (statement.includes('SELECT EXISTS (') && statement.includes('expected_deleted')) {
        return [{ expected_deleted: expectedDelete }]
      }
      if (statement.includes('SET deletion_started_at = COALESCE')) return [{ object_key: parameters[0] }]
      if (statement.includes('SET next_attempt_at = clock_timestamp() + make_interval')) return [{ object_key: parameters[0] }]
      if (statement.includes('SET deleted_at = clock_timestamp()')) {
        if (markDeletedFailurePending) {
          markDeletedFailurePending = false
          throw new Error('simulated delete marker failure')
        }
        queuePending = false
        queueActive = false
        if (noRowsForMarkDeleted) return []
        return [{ object_key: parameters[0] }]
      }
      if (statement.includes('SET attempt_count = attempt_count + 1')) {
        queuePending = false
        queueActive = true
        return [{ attempt_count: 1 }]
      }
      if (statement.includes('SET draft_cursor = $2')) return [{ job_id: true }]
      if (statement.includes('SELECT draft_id, cleanup_operation_id FROM social_audio_draft_storage')) return finalizationRows
      if (statement.includes('SELECT EXISTS (SELECT 1 FROM orders WHERE draft_id = $1) AS has_order')) {
        return [{ has_order: false }]
      }
      throw new Error(`unexpected fake cleanup query: ${statement.slice(0, 100)}`)
    },
    async transaction(callback) {
      if (failClaim) throw failClaim
      return Promise.all(callback({ async query(statement) {
        transactionStatements.push(statement)
        if (statement.includes('DELETE FROM drafts d USING builders b')) return draftDeleteRows
        return []
      } }))
    },
  }
  const storage = createFakeStorage()
  const getObject = storage.getObject.bind(storage)
  storage.getObject = async key => {
    const object = await getObject(key)
    return object ? { ...object, size: object.body.byteLength } : null
  }
  if (queuedObject && objectPresent) {
    const key = queueItem?.object_key ?? objectKey
    const body = queueItem?.snapshotBody ?? Buffer.from('orphan')
    storage.objects.set(key, { body, contentType: queueItem?.snapshotContentType ?? 'application/json' })
  }
  if (failDelete) storage.failDelete = true
  return { sql, storage, statements, cursorWrites, acceptedCursorWrites, cursorWriteSignals,
    tombstoneCursorWrites, orphanQueueKeys, transactionStatements, expectedDelete }
}

test('actual cleanup run acquires and releases its persisted job lease', async () => {
  const harness = runnerHarness()
  const summary = await runSocialAudioCleanup({
    sql: harness.sql,
    storage: harness.storage,
    stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.dryRun, false)
  assert.ok(harness.statements.some(statement => statement.includes('SET lease_token = $1')))
  assert.ok(harness.statements.some(statement => statement.includes('SET lease_token = NULL')))
  assert.ok(harness.statements.some(statement => statement.includes('draft_cursor = $2, order_cursor = $3')))
  assert.equal(harness.storage.deleteCalls, 0)
})

test('finalization counts a deleted Draft from transaction result index 7 only', async () => {
  for (const draftDeleteRows of [[{ id: draftId }], []]) {
    const harness = runnerHarness({
      finalizationRows: [{ draft_id: draftId, cleanup_operation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
      draftDeleteRows,
    })

    const summary = await runSocialAudioCleanup({
      sql: harness.sql, storage: harness.storage, stripe: null,
      env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
    })

    assert.equal(harness.transactionStatements.length, 8)
    assert.match(harness.transactionStatements[7], /DELETE FROM drafts d USING builders b/)
    assert.equal(summary.deleted.draftRecords, draftDeleteRows.length ? 1 : 0)
  }
})

test('a concurrent cron run exits without listing or mutating cleanup data', async () => {
  const harness = runnerHarness({ lockHeld: true })
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })
  assert.equal(summary.skippedReasons.cleanup_job_lease_held, 1)
  assert.equal(harness.storage.listCalls.length, 0)
  assert.equal(harness.statements.some(statement => statement.includes('SET lease_token = NULL')), false)
})

test('truncated prefix pages persist cursors for a later run', async () => {
  const harness = runnerHarness()
  harness.storage.listObjectPage = async prefix => ({
    objects: [], isTruncated: true, continuationToken: `${prefix}next`,
  })

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.moreWorkAvailable, true)
  assert.ok(harness.cursorWrites.some(([draftCursor]) => draftCursor === 'drafts/next'))
  assert.ok(harness.cursorWrites.some(([, orderCursor]) => orderCursor === 'orders/next'))
})

test('a timeout inside a retention batch checkpoints only the last fully processed Draft', async () => {
  const firstDraft = '11111111-1111-4111-8111-111111111111'
  const secondDraft = '22222222-2222-4222-8222-222222222222'
  const harness = runnerHarness({
    retentionRows: [
      { id: firstDraft, builder_slug: 'social-audio', inactive_24h: true, pending_active: false,
        storage_key: null, previous_storage_key: null },
      { id: secondDraft, builder_slug: 'social-audio', inactive_24h: true, pending_active: false,
        storage_key: null, previous_storage_key: null },
    ],
    ordersByDraft: [{ id: 'order-unknown', status: 'unresolved', package_code: 'social-audio',
      created_at: new Date(), stripe_checkout_session_id: null }],
  })
  const controller = new AbortController()
  const query = harness.sql.query
  harness.sql.query = async (statement, parameters) => {
    const result = await query(statement, parameters)
    if (statement.includes('FROM orders WHERE draft_id = $1 ORDER BY id LIMIT 51')) controller.abort()
    return result
  }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null, signal: controller.signal,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.moreWorkAvailable, true)
  assert.ok(harness.cursorWrites.some(([, , draftRetentionCursor]) => draftRetentionCursor === firstDraft))
  assert.ok(!harness.cursorWrites.some(([, , draftRetentionCursor]) => draftRetentionCursor === secondDraft))
})

test('an abort during an R2 page preserves its input continuation cursor', async () => {
  const harness = runnerHarness({ draftCursor: 'drafts/resume-here' })
  const controller = new AbortController()
  harness.storage.listObjectPage = async prefix => {
    if (prefix === 'drafts/') controller.abort()
    return {
      objects: [], isTruncated: true, continuationToken: 'drafts/next-page',
    }
  }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null, signal: controller.signal,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.moreWorkAvailable, true)
  assert.ok(harness.cursorWrites.some(([draftCursor]) => draftCursor === 'drafts/resume-here'))
  assert.ok(!harness.cursorWrites.some(([draftCursor]) => draftCursor === 'drafts/next-page'))
  assert.ok(harness.cursorWriteSignals.some(signal => signal && !signal.aborted))
})

test('a process whose job lease was replaced cannot save its late cursor', async () => {
  const harness = runnerHarness({ draftCursor: 'drafts/resume-here', loseLease: true })
  const controller = new AbortController()
  harness.storage.listObjectPage = async prefix => {
    if (prefix === 'drafts/') controller.abort()
    return { objects: [], isTruncated: true, continuationToken: 'drafts/next-page' }
  }

  await assert.rejects(runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null, signal: controller.signal,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  }), /cleanup_lease_lost/)

  assert.equal(harness.acceptedCursorWrites.length, 0)
  assert.ok(harness.statements.some(statement => statement.includes('lease_token = $1 AND lease_until > clock_timestamp()')))
})

test('a paid order does not authorize Draft cleanup while a sibling order is unresolved', async () => {
  const paidId = '22222222-2222-4222-8222-222222222222'
  const paidBody = Buffer.from('{"paid":true}')
  const paidOrder = {
    id: paidId, status: 'paid', package_code: 'social-audio', paid_at: new Date(),
    snapshot_key: `orders/${paidId}/snapshot`, snapshot_sha256: createHash('sha256').update(paidBody).digest('hex'),
    snapshot_size: paidBody.length, snapshot_content_type: 'application/json',
  }
  const failedOrder = { id: '33333333-3333-4333-8333-333333333333', status: 'failed',
    package_code: 'social-audio', stripe_checkout_session_id: 'cs_late_payment' }
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
      pending_active: false, active_draft_read: false, storage_key: objectKey, previous_storage_key: null }],
    ordersByDraft: [paidOrder, failedOrder],
  })
  harness.storage.objects.set(paidOrder.snapshot_key, { body: paidBody, contentType: 'application/json' })
  let lookups = 0
  const stripe = { checkout: { sessions: { retrieve: async id => {
    lookups += 1
    return { id, livemode: true, status: 'complete', payment_status: 'unpaid' }
  } } } }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(lookups, 1)
  assert.equal(summary.skipped.paymentUnknown, 1)
  assert.equal(summary.scheduled.paidDraftFiles, 0)
  assert.equal(summary.dryRunPlan.blocked, 2)
})

test('paid-Draft claim failures log safe SQL diagnostics without error details', async () => {
  const paidId = '12121212-1212-4121-8121-121212121212'
  const paidBody = Buffer.from('{"paid":true}')
  const paidOrder = {
    id: paidId, status: 'paid', package_code: 'social-audio', paid_at: new Date(),
    snapshot_key: `orders/${paidId}/snapshot`, snapshot_sha256: createHash('sha256').update(paidBody).digest('hex'),
    snapshot_size: paidBody.length, snapshot_content_type: 'application/json',
  }
  const failure = Object.assign(new Error('raw-private-error customer@example.invalid sk_live_sensitive'), {
    code: '23514', constraint: 'social_audio_cleanup_objects_check',
    detail: 'order=12121212-1212-4121-8121-121212121212 token=secret-token',
    query: 'INSERT INTO social_audio_cleanup_objects ...',
  })
  const harness = runnerHarness({
    failClaim: failure,
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
      pending_active: false, active_draft_read: false, storage_key: objectKey }],
    ordersByDraft: [paidOrder],
  })
  harness.storage.objects.set(paidOrder.snapshot_key, { body: paidBody, contentType: 'application/json' })
  const logs = []
  const logger = { error: message => logs.push(JSON.parse(message)) }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null, logger,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.failures.database, 1)
  assert.equal(logs.length, 1)
  assert.deepEqual(logs[0], {
    event: 'social_audio_cleanup_database_failure',
    step: 'draft_cleanup_claim_transaction',
    kind: 'sql_exception',
    sqlState: '23514',
    constraint: 'social_audio_cleanup_objects_check',
  })
  const serializedLog = JSON.stringify(logs)
  for (const secret of ['raw-private-error', 'customer@example.invalid', 'sk_live_sensitive',
    'secret-token', 'INSERT INTO', paidId, draftId]) {
    assert.equal(serializedLog.includes(secret), false)
  }
})

test('ENSURE_DRAFT_STATE SQL failures use their own fixed diagnostic step', async () => {
  const paidId = '13131313-1313-4131-8131-131313131313'
  const paidBody = Buffer.from('{"paid":true}')
  const paidOrder = {
    id: paidId, status: 'paid', package_code: 'social-audio', paid_at: new Date(),
    snapshot_key: `orders/${paidId}/snapshot`, snapshot_sha256: createHash('sha256').update(paidBody).digest('hex'),
    snapshot_size: paidBody.length, snapshot_content_type: 'application/json',
  }
  const harness = runnerHarness({
    failEnsure: true,
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
      pending_active: false, active_draft_read: false, storage_key: objectKey }],
    ordersByDraft: [paidOrder],
  })
  harness.storage.objects.set(paidOrder.snapshot_key, { body: paidBody, contentType: 'application/json' })
  const logs = []

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null,
    logger: { error: message => logs.push(JSON.parse(message)) },
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.failures.database, 1)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].step, 'ensure_draft_state')
  assert.equal(logs[0].sqlState, '23514')
  assert.equal(logs[0].constraint, 'social_audio_draft_storage_validate')
  assert.equal(JSON.stringify(logs).includes('private ensure detail'), false)
})

test('missing delete-marker result is logged as a possible concurrent state change', async () => {
  const harness = runnerHarness({ queuedObject: true, noRowsForMarkDeleted: true })
  const logs = []
  const logger = { error: message => logs.push(JSON.parse(message)) }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null, logger,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.failures.database, 1)
  assert.equal(summary.deleted.draftFiles, 0)
  assert.deepEqual(logs, [{
    event: 'social_audio_cleanup_database_failure',
    step: 'mark_cleanup_object_deleted',
    kind: 'no_row_returned',
    possibleConcurrency: true,
  }])
})

test('Draft scanner SQL failures log a fixed queue-insert label without object details', async () => {
  const harness = runnerHarness({ failOrphanInsert: true })
  harness.storage.listObjectPage = async prefix => prefix === 'drafts/'
    ? { objects: [{ key: objectKey, size: 12 }], isTruncated: false, continuationToken: null }
    : { objects: [], isTruncated: false, continuationToken: null }
  const logs = []
  const logger = { error: message => logs.push(JSON.parse(message)) }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null, logger,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.failures.database, 1)
  assert.deepEqual(logs, [{
    event: 'social_audio_cleanup_database_failure',
    step: 'enqueue_draft_orphan',
    kind: 'sql_exception',
    sqlState: '23514',
    constraint: 'social_audio_cleanup_objects_check',
  }])
  assert.equal(JSON.stringify(logs).includes(objectKey), false)
  assert.equal(JSON.stringify(logs).includes('private object key and customer data'), false)
})

test('paid Draft queue deletion rechecks sibling orders immediately before R2 deletion', async () => {
  const paidId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const paidBody = Buffer.from('{"paid":true}')
  const paidOrder = {
    id: paidId, status: 'paid', package_code: 'social-audio', paid_at: new Date(),
    snapshot_key: `orders/${paidId}/snapshot`, snapshot_sha256: createHash('sha256').update(paidBody).digest('hex'),
    snapshot_size: paidBody.length, snapshot_content_type: 'application/json',
  }
  const harness = runnerHarness({
    queuedObject: true,
    queueItem: { object_key: objectKey, draft_id: draftId, order_id: null,
      category: 'draft', reason: 'paid_draft', cleanup_operation_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      attempt_count: 0 },
    stateItem: { builder_slug: 'social-audio', cleanup_started_at: new Date(),
      cleanup_operation_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      active_cleanup_operation_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      storage_key: null, previous_storage_key: null, pending_storage_key: null,
      pending_active: false, draft_read_active: false },
    ordersByDraft: [paidOrder, { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', status: 'failed',
      package_code: 'social-audio', stripe_checkout_session_id: 'cs_late' }],
  })
  harness.storage.objects.set(paidOrder.snapshot_key, { body: paidBody, contentType: 'application/json' })
  const stripe = { checkout: { sessions: { retrieve: async id => ({
    id, livemode: true, status: 'complete', payment_status: 'unpaid',
  }) } } }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(harness.storage.deleteCalls, 0)
  assert.equal(summary.skipped.paymentUnknown, 1)
  assert.ok(harness.statements.some(statement => statement.includes('SET next_attempt_at = clock_timestamp()')))
})

test('a failed order without a stored session ID remains unresolved', async () => {
  const paidId = '44444444-4444-4444-8444-444444444444'
  const paidBody = Buffer.from('{"paid":true}')
  const paidOrder = {
    id: paidId, status: 'paid', package_code: 'social-audio', paid_at: new Date(),
    snapshot_key: `orders/${paidId}/snapshot`, snapshot_sha256: createHash('sha256').update(paidBody).digest('hex'),
    snapshot_size: paidBody.length, snapshot_content_type: 'application/json',
  }
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
      pending_active: false, active_draft_read: false, storage_key: objectKey }],
    ordersByDraft: [paidOrder, { id: '55555555-5555-4555-8555-555555555555', status: 'failed',
      package_code: 'social-audio', stripe_checkout_session_id: null }],
  })
  harness.storage.objects.set(paidOrder.snapshot_key, { body: paidBody, contentType: 'application/json' })
  let lookups = 0
  const stripe = { checkout: { sessions: { retrieve: async () => { lookups += 1 } } } }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(lookups, 0)
  assert.equal(summary.skipped.paymentUnknown, 1)
  assert.equal(summary.scheduled.paidDraftFiles, 0)
})

test('Stripe failures produce normalized diagnostics without exposing error details', async () => {
  const cases = [
    [{ type: 'StripeAuthenticationError', statusCode: 401 }, 'authentication_error'],
    [{ type: 'StripePermissionError', statusCode: 403 }, 'permission_error'],
    [{ type: 'StripeInvalidRequestError', statusCode: 404 }, 'resource_not_found'],
    [{ type: 'StripeInvalidRequestError', code: 'resource_missing' }, 'resource_not_found'],
    [{ type: 'StripeRateLimitError', statusCode: 429 }, 'rate_limit'],
    [{ type: 'StripeConnectionError' }, 'network_error'],
    [{ type: 'StripeConnectionError', detail: { code: 'ETIMEDOUT' } }, 'timeout'],
    [{ type: 'StripeConnectionError', code: 'connection_error', detail: { code: 'ETIMEDOUT' } }, 'timeout'],
    [{ name: 'TimeoutError' }, 'timeout'],
    [{ name: 'AbortError' }, 'aborted'],
    [{ type: 'StripeAPIError', statusCode: 503 }, 'stripe_api_error'],
    [{ type: 'StripeInvalidRequestError', statusCode: 400 }, 'stripe_api_error'],
    [{ type: 'unrecognized', statusCode: 418 }, 'unknown_error'],
  ]
  for (const [properties, errorClass] of cases) {
    const logs = []
    const harness = runnerHarness({
      retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
      ordersByDraft: [{ id: 'order-private', status: 'pending', package_code: 'social-audio',
        stripe_checkout_session_id: 'cs_test_private' }],
    })
    const error = Object.assign(new Error('sk_test_private customer@example.com draft-token'), properties, {
      requestId: 'req_Valid123', stack: 'private stack', raw: { customer: 'private customer' },
    })
    const stripe = { checkout: { sessions: { retrieve: async () => { throw error } } } }
    const summary = await runSocialAudioCleanup({
      sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
      env: { STRIPE_SECRET_KEY: 'sk_test_private' }, logger: { error: message => logs.push(JSON.parse(message)) },
    })

    assert.deepEqual(logs, [{ event: 'social_audio_cleanup_stripe_failure', dryRun: true,
      expectedLivemode: false, errorClass, ...(properties.statusCode && { statusCode: properties.statusCode }),
      requestId: 'req_Valid123' }])
    assert.equal(summary.failures.stripe, 1)
    assert.equal(summary.stripeLookups, 1)
    assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 1)
    assert.equal(harness.storage.deleteCalls, 0)
    for (const secret of ['sk_test_private', 'customer@example.com', 'draft-token', 'cs_test_private',
      'order-private', 'private stack', 'private customer']) {
      assert.equal(JSON.stringify(logs).includes(secret), false)
    }
  }
})

test('Stripe diagnostics reject malformed request metadata and tolerate throwing loggers', async () => {
  for (const loggerThrows of [false, true]) {
    const logs = []
    const harness = runnerHarness({
      retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
      ordersByDraft: [{ id: 'order-private', status: 'failed', package_code: 'social-audio',
        stripe_checkout_session_id: 'cs_private' }],
    })
    const stripe = { checkout: { sessions: { retrieve: async () => {
      throw Object.assign(new Error('private'), { type: 'StripeAPIError', statusCode: '503',
        requestId: 'req_secret\ncustomer@example.com' })
    } } } }
    const summary = await runSocialAudioCleanup({
      sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
      env: { STRIPE_SECRET_KEY: 'sk_live_private' },
      logger: { error: message => { if (loggerThrows) throw new Error('logger failed'); logs.push(JSON.parse(message)) } },
    })
    assert.equal(summary.failures.stripe, 1)
    assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 1)
    assert.equal(harness.storage.deleteCalls, 0)
    assert.deepEqual(logs, loggerThrows ? [] : [{ event: 'social_audio_cleanup_stripe_failure',
      dryRun: true, expectedLivemode: true, errorClass: 'stripe_api_error' }])
  }
})

test('missing Stripe configuration is diagnosed without a lookup', async () => {
  for (const [stripe, env, errorClasses, expectedLivemode] of [
    [null, { STRIPE_SECRET_KEY: 'sk_live_private' }, ['missing_stripe_client'], true],
    [{}, { STRIPE_SECRET_KEY: 'unrecognized' }, ['unknown_key_mode'], null],
    [null, {}, ['missing_stripe_client', 'unknown_key_mode'], null],
  ]) {
    const logs = []
    const harness = runnerHarness({
      retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
      ordersByDraft: [{ status: 'pending', package_code: 'social-audio', stripe_checkout_session_id: 'cs_private' }],
    })
    const summary = await runSocialAudioCleanup({
      sql: harness.sql, storage: harness.storage, stripe, env, dryRun: true,
      logger: { error: message => logs.push(JSON.parse(message)) },
    })
    assert.equal(summary.stripeLookups, 0)
    assert.equal(summary.failures.stripe, 1)
    assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 1)
    assert.deepEqual(logs, errorClasses.map(errorClass => ({ event: 'social_audio_cleanup_stripe_failure',
      dryRun: true, expectedLivemode, errorClass })))
  }
})

test('a successful Stripe livemode mismatch is logged without increasing the failure counter', async () => {
  const logs = []
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
    ordersByDraft: [{ status: 'pending', package_code: 'social-audio', stripe_checkout_session_id: 'cs_private' }],
  })
  const stripe = { checkout: { sessions: { retrieve: async id => ({
    id, livemode: false, status: 'expired', payment_status: 'unpaid',
  }) } } }
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_private' }, logger: { error: message => logs.push(JSON.parse(message)) },
  })
  assert.equal(summary.stripeLookups, 1)
  assert.equal(summary.failures.stripe, 0)
  assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 1)
  assert.equal(harness.storage.deleteCalls, 0)
  assert.deepEqual(logs, [{ event: 'social_audio_cleanup_stripe_failure', dryRun: true,
    expectedLivemode: true, errorClass: 'livemode_mismatch' }])
})

test('a livemode mismatch is diagnosed even when the response session ID also differs', async () => {
  const logs = []
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
    ordersByDraft: [{ status: 'failed', package_code: 'social-audio', stripe_checkout_session_id: 'cs_private' }],
  })
  const stripe = { checkout: { sessions: { retrieve: async () => ({ id: 'cs_other', livemode: false }) } } }
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_private' }, logger: { error: message => logs.push(JSON.parse(message)) },
  })
  assert.equal(summary.failures.stripe, 0)
  assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 1)
  assert.equal(logs[0].errorClass, 'livemode_mismatch')
})

test('unreadable Stripe mode metadata cannot turn an unknown session into a lookup failure', async () => {
  const logs = []
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
    ordersByDraft: [{ status: 'failed', package_code: 'social-audio', stripe_checkout_session_id: 'cs_private' }],
  })
  const stripe = { checkout: { sessions: { retrieve: async () => ({
    id: 'cs_other', get livemode() { throw new Error('private') },
  }) } } }
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_private' }, logger: { error: message => logs.push(JSON.parse(message)) },
  })
  assert.equal(summary.stripeLookups, 1)
  assert.equal(summary.failures.stripe, 0)
  assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 1)
  assert.deepEqual(logs, [])
})

test('cached Stripe failure blocks both checks but logs and looks up only once', async () => {
  const logs = []
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
    ordersByDraft: [{ status: 'failed', package_code: 'social-audio', stripe_checkout_session_id: 'cs_private' }],
    queuedObject: true,
    queueItem: { object_key: objectKey, draft_id: draftId, order_id: null, category: 'draft',
      reason: 'expired_draft', cleanup_operation_id: null, attempt_count: 0 },
  })
  const stripe = { checkout: { sessions: { retrieve: async () => { throw new Error('private') } } } }
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_private' }, logger: { error: message => logs.push(JSON.parse(message)) },
  })
  assert.equal(summary.stripeLookups, 1)
  assert.equal(summary.failures.stripe, 1)
  assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 2)
  assert.equal(logs.length, 1)
  assert.equal(harness.storage.deleteCalls, 0)
})

test('a Stripe failure defers the affected draft while unrelated queue work continues', async () => {
  const logs = []
  const otherDraftId = '22222222-2222-4222-8222-222222222222'
  const otherObjectKey = `drafts/${otherDraftId}/content`
  const harness = runnerHarness({
    queuedObject: true,
    queueItem: { object_key: otherObjectKey, draft_id: otherDraftId, order_id: null, category: 'draft',
      reason: 'orphan', cleanup_operation_id: null, attempt_count: 0 },
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true, storage_key: objectKey }],
    ordersByDraft: [{ status: 'failed', package_code: 'social-audio', stripe_checkout_session_id: 'cs_private' }],
  })
  const stripe = { checkout: { sessions: { retrieve: async () => { throw new Error('private') } } } }
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, env: { STRIPE_SECRET_KEY: 'sk_live_private' },
    logger: { error: message => logs.push(JSON.parse(message)) },
  })
  assert.equal(summary.failures.stripe, 1)
  assert.equal(summary.skippedReasons.payment_state_no_longer_terminal, 1)
  assert.ok(harness.statements.some(statement => statement.includes('SET cleanup_check_after =')))
  assert.equal(harness.storage.deleteCalls, 1)
  assert.equal(logs[0].dryRun, false)
})

test('Stripe failures leave affected queued drafts and snapshots undeleted and deferred', async () => {
  const orderId = '33333333-3333-4333-8333-333333333333'
  for (const reason of ['paid_draft', 'expired_draft', 'orphan']) {
    const snapshot = reason === 'orphan'
    const queuedKey = snapshot ? `orders/${orderId}/snapshot` : objectKey
    const harness = runnerHarness({
      queuedObject: true,
      queueItem: { object_key: queuedKey, draft_id: draftId, order_id: snapshot ? orderId : null,
        category: snapshot ? 'snapshot' : 'draft', reason, cleanup_operation_id: null, attempt_count: 0 },
      stateItem: snapshot ? { builder_slug: 'social-audio', package_code: 'social-audio',
        order_status: 'failed', stripe_checkout_session_id: 'cs_private', snapshot_key: null } : null,
      ordersByDraft: [{ status: 'failed', package_code: 'social-audio', stripe_checkout_session_id: 'cs_private' }],
    })
    const stripe = { checkout: { sessions: { retrieve: async () => { throw new Error('private') } } } }
    const summary = await runSocialAudioCleanup({
      sql: harness.sql, storage: harness.storage, stripe, env: { STRIPE_SECRET_KEY: 'sk_live_private' },
      logger: { error() {} },
    })
    assert.equal(summary.failures.stripe, 1)
    assert.equal(summary.skipped.paymentUnknown, 1)
    assert.equal(harness.storage.deleteCalls, 0)
    assert.ok(harness.statements.some(statement => statement.includes('SET next_attempt_at = clock_timestamp()')))
  }
})

test('Stripe lookups are deduplicated within a run and terminal failures do not consume the budget twice', async () => {
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
      pending_active: false, active_draft_read: false, storage_key: objectKey }],
    ordersByDraft: [
      { id: '66666666-6666-4666-8666-666666666666', status: 'pending', package_code: 'social-audio',
        stripe_checkout_session_id: 'cs_same' },
      { id: '77777777-7777-4777-8777-777777777777', status: 'failed', package_code: 'social-audio',
        stripe_checkout_session_id: 'cs_same' },
    ],
  })
  let lookups = 0
  const stripe = { checkout: { sessions: { retrieve: async id => {
    lookups += 1
    return { id, livemode: true, status: 'expired', payment_status: 'unpaid' }
  } } } }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(lookups, 1)
  assert.equal(summary.stripeLookups, 1)
  assert.equal(summary.scheduled.expiredDraftFiles, 1)
})

test('Stripe lookup exhaustion preserves a Draft keyset checkpoint for fair later runs', async () => {
  const harness = runnerHarness({
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
      pending_active: false, active_draft_read: false, storage_key: objectKey }],
    ordersByDraft: Array.from({ length: 6 }, (_, index) => ({
      id: `${index + 1}1111111-1111-4111-8111-111111111111`, status: 'failed',
      package_code: 'social-audio', stripe_checkout_session_id: `cs_${index}`,
    })),
  })
  const stripe = { checkout: { sessions: { retrieve: async id => ({
    id, livemode: true, status: 'expired', payment_status: 'unpaid',
  }) } } }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.stripeLookups, 5)
  assert.equal(summary.moreWorkAvailable, true)
  assert.ok(harness.cursorWrites.some(([, , retentionCursor]) => retentionCursor === draftId))
})

test('R2 scan queues owned unresolved snapshots after the Stripe budget is exhausted', async () => {
  const owners = Array.from({ length: 6 }, (_, index) => {
    const id = `${index + 1}1111111-1111-4111-8111-111111111111`
    return { id, draft_id: draftId, builder_slug: 'social-audio', package_code: 'social-audio',
      status: 'failed', snapshot_key: null, stripe_checkout_session_id: `cs_scan_${index}`,
      in_cleanup_queue: false, previously_deleted: false, db_now: new Date() }
  })
  const harness = runnerHarness({ orderOwnerRows: owners })
  harness.storage.listObjectPage = async prefix => prefix === 'orders/'
    ? { objects: owners.map(order => ({ key: `orders/${order.id}/snapshot`, size: 12 })),
      isTruncated: false, continuationToken: null }
    : { objects: [], isTruncated: false, continuationToken: null }
  const stripe = { checkout: { sessions: { retrieve: async id => ({
    id, livemode: true, status: 'complete', payment_status: 'unpaid',
  }) } } }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.stripeLookups, 5)
  assert.equal(summary.scheduled.orphans, owners.length)
  assert.equal(harness.orphanQueueKeys.length, owners.length)
  assert.ok(harness.statements.some(statement => statement.includes("clock_timestamp() + interval '24 hours'")))
})

test('Dry-Run evaluates due queue objects without deleting or mutating queue state', async () => {
  const harness = runnerHarness({
    queuedObject: true,
    retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
      pending_active: false, active_draft_read: false, storage_key: objectKey,
      storage_key_queued: true, previous_storage_key: null }],
  })
  const summary = await runSocialAudioCleanup({
    sql: harness.sql,
    storage: harness.storage,
    stripe: null,
    dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.dryRun, true)
  assert.equal(summary.scheduled.orphans, 1)
  assert.equal(summary.dryRunPlan.readyToDelete, 1)
  assert.equal(summary.dryRunPlan.newlyQueued, 0)
  assert.equal(summary.dryRunPlan.blocked, 0)
  assert.equal(harness.storage.deleteCalls, 0)
  assert.equal(harness.sql.socialAudioDraftCleanup?.size ?? 0, 0)
  assert.equal(harness.statements.some(statement => /^\s*(INSERT|UPDATE|DELETE)/i.test(statement)), false)
})

test('Dry-Run blocks active Draft read leases and write reservations without scheduling duplicate keys', async () => {
  for (const activeState of [
    { pending_active: true, active_draft_read: false },
    { pending_active: false, active_draft_read: true },
  ]) {
    const harness = runnerHarness({
      retentionRows: [{ id: draftId, builder_slug: 'social-audio', inactive_24h: true,
        storage_key: objectKey, previous_storage_key: null, ...activeState }],
    })
    const summary = await runSocialAudioCleanup({
      sql: harness.sql, storage: harness.storage, stripe: null, dryRun: true,
      env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
    })
    assert.equal(summary.scheduled.expiredDraftFiles, 0)
    assert.equal(summary.dryRunPlan.blocked, 1)
    assert.equal(harness.statements.some(statement => /^\s*(INSERT|UPDATE|DELETE)/i.test(statement)), false)
  }
})

test('the bounded queue worker deletes a confirmed orphan and persists completion', async () => {
  const harness = runnerHarness({ queuedObject: true })
  const summary = await runSocialAudioCleanup({
    sql: harness.sql,
    storage: harness.storage,
    stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.deleted.draftFiles, 1, JSON.stringify({ summary, statements: harness.statements }))
  assert.equal(harness.storage.objects.has(objectKey), false)
  assert.ok(harness.statements.some(statement => statement.includes('SET deleted_at = clock_timestamp()')))
})

test('failed object deletion remains queued with backoff and no attempt ceiling', async () => {
  const harness = runnerHarness({ queuedObject: true, failDelete: true })
  const summary = await runSocialAudioCleanup({
    sql: harness.sql,
    storage: harness.storage,
    stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.failures.r2, 1, JSON.stringify({ summary, statements: harness.statements }))
  assert.equal(harness.storage.objects.has(objectKey), true)
  assert.ok(harness.statements.some(statement => statement.includes('SET deletion_started_at = COALESCE')))
  assert.ok(harness.statements.some(statement => statement.includes('make_interval(secs => $2)')))
})

test('a failed terminal Snapshot deletion is retried under the same Draft cleanup operation', async () => {
  const orderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const snapshotKey = `orders/${orderId}/snapshot`
  const snapshotBody = Buffer.from('{"unpaid":true}')
  const queueItem = { object_key: snapshotKey, draft_id: draftId, order_id: orderId,
    category: 'snapshot', reason: 'terminal_order_snapshot', cleanup_operation_id: operationId,
    attempt_count: 0, snapshotBody, snapshotContentType: 'application/json' }
  const stateItem = { builder_slug: 'social-audio', order_status: 'failed', package_code: 'social-audio',
    cleanup_operation_id: operationId, active_cleanup_operation_id: operationId,
    cleanup_started_at: new Date(), snapshot_key: snapshotKey, snapshot_sha256: createHash('sha256').update(snapshotBody).digest('hex'),
    snapshot_size: snapshotBody.length, snapshot_content_type: 'application/json', stripe_checkout_session_id: 'cs_expired' }
  const stripe = { checkout: { sessions: { retrieve: async id => ({
    id, livemode: true, status: 'expired', payment_status: 'unpaid',
  }) } } }
  const first = runnerHarness({ queuedObject: true, failDelete: true, queueItem, stateItem })
  const firstSummary = await runSocialAudioCleanup({
    sql: first.sql, storage: first.storage, stripe, env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })
  assert.equal(firstSummary.failures.r2, 1)
  assert.ok(first.statements.some(statement => statement.includes('deletion_started_at = COALESCE')))

  const retry = runnerHarness({
    queuedObject: true, objectPresent: false,
    queueItem: { ...queueItem, attempt_count: 1, deletion_started_at: new Date() }, stateItem,
    expectedDelete: true,
  })
  const retrySummary = await runSocialAudioCleanup({
    sql: retry.sql, storage: retry.storage, stripe, env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })
  assert.equal(retrySummary.deleted.snapshots, 1)
  assert.ok(retry.statements.some(statement => statement.includes('SET deleted_at = clock_timestamp()')))
})

test('a deleted terminal Snapshot with failed Neon marking completes from its durable purge intent', async () => {
  const orderId = 'abababab-abab-4bab-8bab-abababababab'
  const operationId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
  const snapshotKey = `orders/${orderId}/snapshot`
  const snapshotBody = Buffer.from('{"terminal":true}')
  const queueItem = { object_key: snapshotKey, draft_id: draftId, order_id: orderId,
    category: 'snapshot', reason: 'terminal_order_snapshot', cleanup_operation_id: operationId,
    attempt_count: 0, snapshotBody, snapshotContentType: 'application/json' }
  const stateItem = { builder_slug: 'social-audio', order_status: 'failed', package_code: 'social-audio',
    cleanup_operation_id: operationId, active_cleanup_operation_id: operationId,
    cleanup_started_at: new Date(), snapshot_key: snapshotKey,
    snapshot_sha256: createHash('sha256').update(snapshotBody).digest('hex'),
    snapshot_size: snapshotBody.length, snapshot_content_type: 'application/json',
    stripe_checkout_session_id: 'cs_terminal' }
  const stripe = { checkout: { sessions: { retrieve: async id => ({
    id, livemode: true, status: 'expired', payment_status: 'unpaid',
  }) } } }
  const first = runnerHarness({ queuedObject: true, failMarkDeleted: true, queueItem, stateItem })
  const firstSummary = await runSocialAudioCleanup({
    sql: first.sql, storage: first.storage, stripe, env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })
  assert.equal(firstSummary.failures.database, 1)
  assert.equal(first.storage.objects.has(snapshotKey), false)

  const retry = runnerHarness({
    queuedObject: true, objectPresent: false,
    queueItem: { ...queueItem, attempt_count: 1, deletion_started_at: new Date() },
    stateItem, expectedDelete: true,
  })
  const retrySummary = await runSocialAudioCleanup({
    sql: retry.sql, storage: retry.storage, stripe, env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })
  assert.equal(retrySummary.deleted.snapshots, 1)
  assert.ok(retry.statements.some(statement => statement.includes('EXPECTED_TERMINAL_SNAPSHOT_DELETE_SQL')
    || statement.includes("q.reason = 'terminal_order_snapshot' AND q.deletion_started_at IS NOT NULL")))
})

test('a successful R2 delete with a failed Neon marker remains retryable and keeps its tombstone', async () => {
  const harness = runnerHarness({
    queuedObject: true,
    failMarkDeleted: true,
    tombstoneRows: [{ draft_id: draftId, last_list_cursor: null }],
    tombstoneQueueOpen: true,
  })

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(harness.storage.objects.has(objectKey), false)
  assert.equal(summary.deleted.draftFiles, 0)
  assert.equal(summary.failures.database, 1)
  assert.ok(harness.statements.some(statement => statement.includes('DELETE FROM social_audio_cleanup_tombstones t')
    && statement.includes('q.category = \'draft\' AND q.deleted_at IS NULL')))
  assert.ok(harness.statements.some(statement => statement.includes('UPDATE social_audio_cleanup_tombstones')
    && statement.includes('last_list_cursor = NULL')))

  const retry = runnerHarness({ queuedObject: true, objectPresent: false })
  const retrySummary = await runSocialAudioCleanup({
    sql: retry.sql, storage: retry.storage, stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })
  assert.equal(retrySummary.deleted.draftFiles, 1)
})

test('tombstone R2 scans persist continuation tokens before returning', async () => {
  const harness = runnerHarness({ tombstoneRows: [{ draft_id: draftId, last_list_cursor: null }] })
  harness.storage.listObjectPage = async prefix => prefix === `drafts/${draftId}/`
    ? { objects: [{ key: objectKey, size: 12 }], isTruncated: true, continuationToken: 'next-tombstone-page' }
    : { objects: [], isTruncated: false, continuationToken: null }

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.moreWorkAvailable, true)
  assert.deepEqual(harness.tombstoneCursorWrites, ['next-tombstone-page'])
  assert.equal(harness.statements.some(statement => statement.includes('DELETE FROM social_audio_cleanup_tombstones t')),
    false)
})

test('a missing paid Snapshot without prior delete intent is treated as unexpected', async () => {
  const orderId = '22222222-2222-4222-8222-222222222222'
  const snapshotKey = `orders/${orderId}/snapshot`
  const snapshotBody = Buffer.from('{"loop":true}')
  const hash = createHash('sha256').update(snapshotBody).digest('hex')
  const harness = runnerHarness({
    queuedObject: true,
    objectPresent: false,
    queueItem: { object_key: snapshotKey, draft_id: draftId, order_id: orderId,
      category: 'snapshot', reason: 'paid_snapshot_retention', cleanup_operation_id: null,
      attempt_count: 0, snapshotBody, snapshotContentType: 'application/json' },
    stateItem: { builder_slug: 'social-audio', order_status: 'paid', package_code: 'social-audio',
      paid_at: new Date(Date.now() - 25 * 60 * 60 * 1000), snapshot_key: snapshotKey,
      snapshot_sha256: hash, snapshot_size: snapshotBody.length, snapshot_content_type: 'application/json' },
    expectedDelete: false,
  })
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.deleted.snapshots, 0)
  assert.equal(summary.skipped.integrity, 1)
  assert.ok(harness.statements.some(statement => statement.includes('deletion_started_at IS NOT NULL')))
})

test('Dry-Run reports an unexpectedly missing paid Snapshot without mutating cleanup state', async () => {
  const orderId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const snapshotKey = `orders/${orderId}/snapshot`
  const snapshotBody = Buffer.from('{"loop":true}')
  const hash = createHash('sha256').update(snapshotBody).digest('hex')
  const harness = runnerHarness({
    queuedObject: true,
    objectPresent: false,
    queueItem: { object_key: snapshotKey, draft_id: draftId, order_id: orderId,
      category: 'snapshot', reason: 'paid_snapshot_retention', cleanup_operation_id: null,
      attempt_count: 0, snapshotBody, snapshotContentType: 'application/json' },
    stateItem: { builder_slug: 'social-audio', order_status: 'paid', package_code: 'social-audio',
      paid_at: new Date(Date.now() - 25 * 60 * 60 * 1000), snapshot_key: snapshotKey,
      snapshot_sha256: hash, snapshot_size: snapshotBody.length, snapshot_content_type: 'application/json' },
  })

  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null, dryRun: true,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.skipped.integrity, 1)
  assert.equal(harness.storage.deleteCalls, 0)
  assert.equal(harness.statements.some(statement => /^\s*(INSERT|UPDATE|DELETE)/i.test(statement)), false)
})

test('a missing paid Snapshot with durable prior delete intent is finalized as expected', async () => {
  const orderId = '33333333-3333-4333-8333-333333333333'
  const snapshotKey = `orders/${orderId}/snapshot`
  const snapshotBody = Buffer.from('{"loop":true}')
  const hash = createHash('sha256').update(snapshotBody).digest('hex')
  const harness = runnerHarness({
    queuedObject: true,
    objectPresent: false,
    queueItem: { object_key: snapshotKey, draft_id: draftId, order_id: orderId,
      category: 'snapshot', reason: 'paid_snapshot_retention', cleanup_operation_id: null,
      attempt_count: 1, deletion_started_at: new Date(), snapshotBody, snapshotContentType: 'application/json' },
    stateItem: { builder_slug: 'social-audio', order_status: 'paid', package_code: 'social-audio',
      paid_at: new Date(Date.now() - 25 * 60 * 60 * 1000), snapshot_key: snapshotKey,
      snapshot_sha256: hash, snapshot_size: snapshotBody.length, snapshot_content_type: 'application/json' },
    expectedDelete: true,
  })
  const summary = await runSocialAudioCleanup({
    sql: harness.sql, storage: harness.storage, stripe: null,
    env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(summary.deleted.snapshots, 1, JSON.stringify({ summary, statements: harness.statements }))
  assert.equal(summary.skipped.integrity, 0)
})
