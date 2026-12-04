import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createSocialAudioCleanupHandler } from '../api/cron/social-audio-cleanup.js'
import { classifyStripeSession, enqueuePaidSocialAudioDraftCleanup, runSocialAudioCleanup } from '../api/_lib/social-audio-cleanup.js'
import { listObjectPage } from '../api/_lib/storage.js'
import { buildRequest, buildResponse } from './helpers/fakes.js'

const secret = 'local-test-cron-secret'

function cleanupRequest({ method = 'GET', authorization = `Bearer ${secret}`, query = {} } = {}) {
  const request = buildRequest('', { method, headers: { authorization } })
  request.query = query
  return request
}

async function invoke(handler, request) {
  const response = buildResponse()
  await handler(request, response)
  return response
}

test('Cron endpoint rejects missing and invalid CRON_SECRET credentials', async () => {
  const handler = createSocialAudioCleanupHandler({ env: { CRON_SECRET: secret } })
  assert.equal((await invoke(handler, cleanupRequest({ authorization: '' }))).statusCode, 401)
  assert.equal((await invoke(createSocialAudioCleanupHandler({ env: {} }), cleanupRequest())).statusCode, 503)
})

test('cleanup remains disabled by default but protected Dry-Run bypasses activation', async () => {
  let runs = 0
  let passedDryRun
  const handler = createSocialAudioCleanupHandler({
    env: { CRON_SECRET: secret },
    getDb: () => ({}),
    run: async options => { runs += 1; passedDryRun = options.dryRun; return { dryRun: options.dryRun } },
  })

  const disabled = await invoke(handler, cleanupRequest())
  assert.equal(disabled.statusCode, 200)
  assert.equal(disabled.body.status, 'disabled')
  assert.equal(runs, 0)

  const dryRun = await invoke(handler, cleanupRequest({ query: { dryRun: 'true' } }))
  assert.equal(dryRun.statusCode, 200)
  assert.equal(passedDryRun, true)
  assert.equal(runs, 1)
})

test('only the exact enabled flag permits actual cleanup and unknown modes are rejected', async () => {
  let actualRuns = 0
  const enabled = createSocialAudioCleanupHandler({
    env: { CRON_SECRET: secret, SOCIAL_AUDIO_CLEANUP_ENABLED: 'true' },
    getDb: () => ({}),
    run: async options => { actualRuns += options.dryRun ? 0 : 1; return { dryRun: options.dryRun } },
  })
  const response = await invoke(enabled, cleanupRequest({ query: { dryRun: 'false' } }))
  assert.equal(response.statusCode, 200)
  assert.equal(actualRuns, 1)

  const rejected = await invoke(enabled, cleanupRequest({ query: { dryRun: 'yes' } }))
  assert.equal(rejected.statusCode, 400)
  assert.equal(actualRuns, 1)
})

test('Dry-Run performs bounded reads only and does not acquire a persisted job lease', async () => {
  const statements = []
  const sql = {
    async query(statement) {
      statements.push(statement)
      if (statement.includes('FROM social_audio_cleanup_jobs')) {
        return [{ draft_cursor: null, order_cursor: null, draft_retention_cursor: null, order_retention_cursor: null }]
      }
      return []
    },
  }
  const storage = {
    listCalls: [],
    async listObjectPage(prefix, options) {
      this.listCalls.push({ prefix, options })
      return { objects: [], isTruncated: false, continuationToken: null }
    },
  }

  const summary = await runSocialAudioCleanup({
    sql, storage, stripe: null, env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' }, dryRun: true,
  })

  assert.equal(summary.dryRun, true)
  assert.deepEqual(storage.listCalls.map(item => item.prefix), ['drafts/', 'orders/'])
  assert.ok(storage.listCalls.every(item => item.options.maxKeys <= 100))
  assert.equal(statements.some(statement => /^\s*(INSERT|UPDATE|DELETE)/i.test(statement)), false)
})

test('unobservable Stripe sessions are skipped; only a matching expired unpaid session is terminal', () => {
  const base = { id: 'cs_example', livemode: true }
  assert.equal(classifyStripeSession({ ...base, status: 'expired', payment_status: 'unpaid' }, 'cs_example', true), 'terminal_unpaid')
  assert.equal(classifyStripeSession({ ...base, status: 'complete', payment_status: 'unpaid' }, 'cs_example', true), 'unresolved')
  assert.equal(classifyStripeSession({ ...base, status: 'expired', payment_status: 'paid' }, 'cs_example', true), 'paid')
  assert.equal(classifyStripeSession({ ...base, status: 'expired', payment_status: 'unpaid' }, 'cs_example', false), 'unknown')
  assert.equal(classifyStripeSession({ ...base, status: 'expired', payment_status: 'unpaid' }, 'cs_other', true), 'unknown')
  assert.equal(classifyStripeSession({ id: 'cs_example', status: 'expired', payment_status: 'unpaid' }, 'cs_example', true), 'unknown')
})

test('retention eligibility uses Neon time and exact paid_at + 24-hour boundaries', async () => {
  const [source, downloads] = await Promise.all([
    readFile(new URL('../api/_lib/social-audio-cleanup.js', import.meta.url), 'utf8'),
    readFile(new URL('../api/_lib/downloads.js', import.meta.url), 'utf8'),
  ])
  assert.match(source, /d\.updated_at <= clock_timestamp\(\) - interval '24 hours'/)
  assert.match(source, /o\.paid_at \+ interval '24 hours' <= clock_timestamp\(\)/)
  assert.match(downloads, /paid_at \+ interval '24 hours' > clock_timestamp\(\)/)
  assert.match(source, /o\.status IN \('paid', 'refunded'\)/)
  assert.match(source, /MAX_STRIPE_LOOKUPS_PER_RUN = 5/)
  assert.match(source, /STRIPE_LOOKUP_TIMEOUT_MS = 5_000/)
})

test('job SQL is pure and job lease release is fenced by its owner token', async () => {
  const source = await readFile(new URL('../api/_lib/social-audio-cleanup.js', import.meta.url), 'utf8')
  const jobQuery = source.match(/const SELECT_JOB_SQL = `([\s\S]*?)`/)
  const releaseQuery = source.match(/const RELEASE_JOB_SQL = `([\s\S]*?)`/)

  assert.ok(jobQuery)
  assert.match(jobQuery[1], /FROM social_audio_cleanup_jobs WHERE job_id = true/)
  assert.doesNotMatch(jobQuery[1], /await|summary\.staleReservations/)
  assert.ok(releaseQuery)
  assert.match(releaseQuery[1], /WHERE job_id = true AND lease_token = \$1/)
  assert.match(source, /const \[staleReservations\] = await boundedSql\.query\(COUNT_STALE_SAVE_RESERVATIONS_SQL\)/)
  assert.match(source, /fetchOptions: \{ signal: AbortSignal\.timeout\(3_000\) \}/)
  assert.match(source, /FINALIZATION_RESERVE_MS = 5_000/)
  assert.match(source, /WORK_TIMEOUT_MS = RUN_TIMEOUT_MS - FINALIZATION_RESERVE_MS/)
  assert.match(source, /CURSOR_SAVE_TIMEOUT_MS = 2_000/)
  assert.match(source, /lease_token = \$1 AND lease_until > clock_timestamp\(\)/)

  const objectState = source.match(/const SELECT_OBJECT_STATE_SQL = `([\s\S]*?)`/)
  assert.ok(objectState)
  assert.match(objectState[1], /s\.pending_until > clock_timestamp\(\) AS pending_active/)
  assert.match(source, /if \(item\.pending_active\)/)
})

test('R2 object listing forwards continuation tokens, limits, and abort signals', async () => {
  const calls = []
  const client = {
    async send(command, options) {
      calls.push({ command: command.input, options })
      return calls.length === 1
        ? { Contents: [{ Key: 'drafts/id/content-a', Size: 4 }], IsTruncated: true, NextContinuationToken: 'next-page' }
        : { Contents: [{ Key: 'drafts/id/content-b', Size: 5 }], IsTruncated: false }
    },
  }
  const controller = new AbortController()
  const first = await listObjectPage('drafts/', { maxKeys: 50, signal: controller.signal, client, bucket: 'fake' })
  const second = await listObjectPage('drafts/', {
    maxKeys: 50, continuationToken: first.continuationToken, signal: controller.signal,
    client, bucket: 'fake',
  })

  assert.equal(first.objects.length, 1)
  assert.equal(first.isTruncated, true)
  assert.equal(second.isTruncated, false)
  assert.equal(calls[0].command.MaxKeys, 50)
  assert.equal(calls[1].command.ContinuationToken, 'next-page')
  assert.equal(calls[1].options.abortSignal, controller.signal)
  await assert.rejects(listObjectPage('orders/../', { client, bucket: 'fake' }), /Invalid storage prefix/)
  await assert.rejects(listObjectPage('orders/', {
    client: { async send() { return { Contents: [], IsTruncated: true } } }, bucket: 'fake',
  }), /continuation token/)
})

test('Draft cleanup claim compares UUID order IDs on both sides of EXCEPT', async () => {
  const [cleanupSource, initialSchema] = await Promise.all([
    readFile(new URL('../api/_lib/social-audio-cleanup.js', import.meta.url), 'utf8'),
    readFile(new URL('../db/migrations/0001_init.sql', import.meta.url), 'utf8'),
  ])
  const claimSql = cleanupSource.match(/const CLAIM_DRAFT_CLEANUP_SQL = `([\s\S]*?)`/)

  assert.ok(claimSql)
  assert.match(initialSchema, /CREATE TABLE orders \(\s+id uuid PRIMARY KEY/)
  assert.match(claimSql[1], /SELECT o\.id FROM orders o WHERE o\.draft_id = d\.id\s+EXCEPT\s+SELECT x\.id/)
  assert.match(claimSql[1], /AS x\(id uuid, status text, session_id text, created_at timestamptz\)/)
  assert.doesNotMatch(claimSql[1], /SELECT 1 FROM orders o WHERE o\.draft_id = d\.id\s+EXCEPT/)
})

test('Migration 0010 is additive and Vercel schedules exactly one daily UTC cleanup', async () => {
  const [migration, configText, checkoutMigration, checkout, stripeEvents, cleanupSource] = await Promise.all([
    readFile(new URL('../db/migrations/0010_social_audio_cleanup.sql', import.meta.url), 'utf8'),
    readFile(new URL('../vercel.json', import.meta.url), 'utf8'),
    readFile(new URL('../db/migrations/0002_checkout.sql', import.meta.url), 'utf8'),
    readFile(new URL('../api/_lib/checkout.js', import.meta.url), 'utf8'),
    readFile(new URL('../api/_lib/stripe-events.js', import.meta.url), 'utf8'),
    readFile(new URL('../api/_lib/social-audio-cleanup.js', import.meta.url), 'utf8'),
  ])
  const config = JSON.parse(configText)

  assert.match(migration, /CREATE TABLE social_audio_cleanup_jobs/)
  assert.match(migration, /CREATE TABLE social_audio_cleanup_objects/)
  assert.match(migration, /CREATE TABLE social_audio_snapshot_read_leases/)
  assert.match(migration, /CREATE TABLE social_audio_cleanup_tombstones/)
  assert.match(migration, /last_list_cursor text/)
  assert.match(migration, /social_audio_order_cleanup_guard/)
  assert.match(migration, /OLD\.status IN \('pending', 'failed'\) AND NEW\.status = 'paid'/)
  assert.match(migration, /NEW\.stripe_checkout_session_id IS NOT DISTINCT FROM OLD\.stripe_checkout_session_id/)
  assert.match(migration, /cleanup_check_after/)
  assert.match(cleanupSource, /q\.reason = 'terminal_order_snapshot' AND q\.deleted_at IS NULL/)
  assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE|DELETE FROM drafts)\b/i)
  assert.match(checkoutMigration, /CREATE UNIQUE INDEX orders_one_pending_per_draft_idx ON orders \(draft_id\) WHERE status = 'pending'/)
  assert.match(checkout, /idempotencyKey: `leanwebsite-checkout-\$\{order\.id\}`/)
  assert.match(checkout, /const saved = await sql\.query\(SAVE_SESSION_SQL/)
  assert.ok(checkout.indexOf('const saved = await sql.query(SAVE_SESSION_SQL') < checkout.indexOf('return session.url'))
  assert.match(stripeEvents, /status = 'failed' AND package_code = 'social-audio'/)
  assert.match(cleanupSource, /return 'unknown'/)
  assert.deepEqual(config.crons, [{ path: '/api/cron/social-audio-cleanup', schedule: '0 3 * * *' }])
})

test('paid Draft cleanup skips when another order has no provable terminal Stripe state', async () => {
  const orderId = '99999999-9999-4999-8999-999999999999'
  const snapshotBody = Buffer.from('{"loop":true}')
  const paidOrder = {
    id: orderId, draft_id: '88888888-8888-4888-8888-888888888888', status: 'paid',
    package_code: 'social-audio', paid_at: new Date(), snapshot_key: `orders/${orderId}/snapshot`,
    snapshot_sha256: createHash('sha256').update(snapshotBody).digest('hex'),
    snapshot_size: snapshotBody.length, snapshot_content_type: 'application/json',
    builder_slug: 'social-audio',
  }
  const sibling = { id: '77777777-7777-4777-8777-777777777777', status: 'failed',
    package_code: 'social-audio', stripe_checkout_session_id: null }
  const statements = []
  const sql = { async query(statement) {
    statements.push(statement)
    if (statement.includes('WHERE o.id = $1')) return [paidOrder]
    if (statement.includes('FROM orders WHERE draft_id = $1 ORDER BY id LIMIT 51')) return [paidOrder, sibling]
    throw new Error(`unexpected query: ${statement.slice(0, 80)}`)
  } }
  const storage = { async getObject(key) {
    return { key, body: snapshotBody, size: snapshotBody.length, contentType: 'application/json' }
  } }

  const result = await enqueuePaidSocialAudioDraftCleanup({
    sql, storage, orderId, env: { STRIPE_SECRET_KEY: 'sk_live_placeholder' },
  })

  assert.equal(result, false)
  assert.equal(statements.some(statement => statement.includes('CLAIM_DRAFT_CLEANUP_SQL')), false)
})
