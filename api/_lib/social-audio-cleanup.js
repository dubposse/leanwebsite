import { createHash, randomUUID } from 'node:crypto'
import { recoverStaleSocialAudioDraftSaves } from './drafts.js'
import { getConfiguredStripeLivemode } from './stripe.js'
import { deleteObject, getObject, listObjectPage } from './storage.js'

const DAY_MS = 24 * 60 * 60 * 1000
const PAGE_SIZE = 100
const MAX_PAGES_PER_PREFIX = 1
const MAX_QUEUE_ATTEMPTS_PER_RUN = 50
const MAX_DRAFTS_PER_RUN = 50
const MAX_STRIPE_LOOKUPS_PER_RUN = 5
const RUN_TIMEOUT_MS = 45_000
const FINALIZATION_RESERVE_MS = 5_000
const WORK_TIMEOUT_MS = RUN_TIMEOUT_MS - FINALIZATION_RESERVE_MS
const CURSOR_SAVE_TIMEOUT_MS = 2_000
const OBJECT_DELETE_TIMEOUT_MS = 5_000
const STRIPE_LOOKUP_TIMEOUT_MS = 5_000
const UNKNOWN_CHECK_DELAY_MS = 60 * 60 * 1000
const CLEANUP_ERROR_STEP = Symbol('socialAudioCleanupErrorStep')
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/
const CONSTRAINT_PATTERN = /^[A-Za-z0-9_]{1,63}$/

function tagCleanupError(error, step) {
  if (error && typeof error === 'object') {
    try {
      Object.defineProperty(error, CLEANUP_ERROR_STEP, { value: step })
      return error
    } catch {
      // Fall through to a message-free wrapper when the driver error is not extensible.
    }
  }
  const tagged = new Error('social_audio_cleanup_database_operation_failed')
  Object.defineProperty(tagged, CLEANUP_ERROR_STEP, { value: step })
  if (typeof error?.code === 'string' && SQLSTATE_PATTERN.test(error.code)) tagged.code = error.code
  if (typeof error?.constraint === 'string' && CONSTRAINT_PATTERN.test(error.constraint)) {
    tagged.constraint = error.constraint
  }
  return tagged
}

function logDatabaseFailure(logger, step, error, { kind, possibleConcurrency = false } = {}) {
  const sqlState = typeof error?.code === 'string' && SQLSTATE_PATTERN.test(error.code)
    ? error.code : null
  const constraint = typeof error?.constraint === 'string' && CONSTRAINT_PATTERN.test(error.constraint)
    ? error.constraint : null
  const record = {
    event: 'social_audio_cleanup_database_failure',
    step,
    kind: kind ?? (sqlState ? 'sql_exception' : 'operation_exception'),
    ...(sqlState && { sqlState }),
    ...(constraint && { constraint }),
    ...(possibleConcurrency && { possibleConcurrency: true }),
  }
  try {
    logger.error(JSON.stringify(record))
  } catch {
    // Diagnostics must never alter cleanup behavior.
  }
}

function logStripeFailure(logger, { summary, expectedLivemode, kind, error }) {
  try {
    const statusCode = Number.isInteger(error?.statusCode) && error.statusCode >= 100 && error.statusCode <= 599
      ? error.statusCode : null
    const requestId = typeof error?.requestId === 'string' && /^req_[A-Za-z0-9]{1,128}$/.test(error.requestId)
      ? error.requestId : null
    const codes = [error?.code, error?.detail?.code]
    const names = [error?.name, error?.detail?.name]
    const type = error?.type
    const errorClass = kind
      ?? (codes.some(code => ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) || names.includes('TimeoutError') ? 'timeout'
        : names.includes('AbortError') || codes.includes('ABORT_ERR') ? 'aborted'
          : type === 'StripeAuthenticationError' || statusCode === 401 ? 'authentication_error'
            : type === 'StripePermissionError' || statusCode === 403 ? 'permission_error'
              : statusCode === 404 || codes.includes('resource_missing') ? 'resource_not_found'
                : type === 'StripeRateLimitError' || statusCode === 429 ? 'rate_limit'
                  : type === 'StripeConnectionError' || codes.some(code => ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) ? 'network_error'
                    : ['StripeAPIError', 'StripeInvalidRequestError'].includes(type) ? 'stripe_api_error' : 'unknown_error')
    logger.error(JSON.stringify({
      event: 'social_audio_cleanup_stripe_failure',
      ...(typeof summary?.dryRun === 'boolean' && { dryRun: summary.dryRun }),
      expectedLivemode: typeof expectedLivemode === 'boolean' ? expectedLivemode : null,
      errorClass,
      ...(statusCode !== null && { statusCode }),
      ...(requestId && { requestId }),
    }))
  } catch {
  }
}

const SELECT_JOB_SQL = `SELECT draft_cursor, order_cursor, draft_retention_cursor, order_retention_cursor
  FROM social_audio_cleanup_jobs WHERE job_id = true`
const CLAIM_JOB_SQL = `UPDATE social_audio_cleanup_jobs
  SET lease_token = $1, lease_until = clock_timestamp() + interval '90 seconds', updated_at = clock_timestamp()
  WHERE job_id = true AND (lease_until IS NULL OR lease_until <= clock_timestamp())
  RETURNING lease_token, draft_cursor, order_cursor, draft_retention_cursor, order_retention_cursor`
const SAVE_JOB_CURSORS_SQL = `UPDATE social_audio_cleanup_jobs SET
    draft_cursor = $2, order_cursor = $3, draft_retention_cursor = $4, order_retention_cursor = $5,
    lease_until = clock_timestamp() + interval '90 seconds', updated_at = clock_timestamp()
  WHERE job_id = true AND lease_token = $1 AND lease_until > clock_timestamp() RETURNING job_id`
const RELEASE_JOB_SQL = `UPDATE social_audio_cleanup_jobs SET lease_token = NULL, lease_until = NULL,
  updated_at = clock_timestamp() WHERE job_id = true AND lease_token = $1`
const DELETE_EXPIRED_LEASES_SQL = `WITH expired AS MATERIALIZED (
    SELECT lease_id FROM social_audio_draft_read_leases
    WHERE lease_until <= clock_timestamp() ORDER BY lease_until
    LIMIT $1 FOR UPDATE SKIP LOCKED
  )
  DELETE FROM social_audio_draft_read_leases l USING expired e
  WHERE l.lease_id = e.lease_id RETURNING l.lease_id`
const DELETE_EXPIRED_SNAPSHOT_LEASES_SQL = `WITH expired AS MATERIALIZED (
    SELECT lease_id FROM social_audio_snapshot_read_leases
    WHERE lease_until <= clock_timestamp() ORDER BY lease_until
    LIMIT $1 FOR UPDATE SKIP LOCKED
  )
  DELETE FROM social_audio_snapshot_read_leases l USING expired e
  WHERE l.lease_id = e.lease_id RETURNING l.lease_id`
const COUNT_EXPIRED_DRAFT_LEASES_SQL = `SELECT count(*)::integer AS count
  FROM social_audio_draft_read_leases WHERE lease_until <= clock_timestamp()`
const COUNT_EXPIRED_SNAPSHOT_LEASES_SQL = `SELECT count(*)::integer AS count
  FROM social_audio_snapshot_read_leases WHERE lease_until <= clock_timestamp()`
const COUNT_STALE_SAVE_RESERVATIONS_SQL = `SELECT count(*)::integer AS count
  FROM social_audio_draft_storage s JOIN drafts d ON d.id = s.draft_id
    JOIN builders b ON b.id = d.builder_id
  WHERE b.slug = 'social-audio' AND s.pending_until <= clock_timestamp()`
const SELECT_DUE_DRAFT_CLEANUP_SQL = `SELECT c.draft_id, c.storage_key, c.attempt_count
  FROM social_audio_draft_cleanup c
    JOIN drafts d ON d.id = c.draft_id
    JOIN builders b ON b.id = d.builder_id
    JOIN social_audio_draft_storage s ON s.draft_id = d.id
  WHERE b.slug = 'social-audio' AND c.eligible_after <= clock_timestamp()
    AND (c.last_attempt_at IS NULL OR c.eligible_after <= clock_timestamp())
  ORDER BY c.eligible_after, c.created_at LIMIT $1`
const SELECT_DUE_OBJECTS_SQL = `SELECT q.object_key, q.draft_id, q.order_id, q.category,
    q.reason, q.cleanup_operation_id, q.attempt_count
  FROM social_audio_cleanup_objects q
  WHERE q.deleted_at IS NULL AND q.eligible_after <= clock_timestamp()
    AND q.next_attempt_at <= clock_timestamp()
  ORDER BY q.next_attempt_at, q.eligible_after, q.created_at LIMIT $1`
const SELECT_DUE_OBJECTS_FOR_DRAFT_SQL = `SELECT q.object_key, q.draft_id, q.order_id, q.category,
    q.reason, q.cleanup_operation_id, q.attempt_count
  FROM social_audio_cleanup_objects q
  WHERE q.draft_id = $1 AND q.deleted_at IS NULL AND q.eligible_after <= clock_timestamp()
    AND q.next_attempt_at <= clock_timestamp()
  ORDER BY q.next_attempt_at, q.eligible_after, q.created_at LIMIT $2`
const SELECT_OBJECT_STATE_SQL = `SELECT q.object_key, q.draft_id, q.order_id, q.category,
    q.reason, q.cleanup_operation_id, q.attempt_count,
    q.deletion_started_at,
    d.status AS draft_status, d.storage_key, d.updated_at,
    b.slug AS builder_slug,
    s.previous_storage_key, s.pending_storage_key, s.pending_operation_id, s.pending_until,
    s.pending_until > clock_timestamp() AS pending_active,
    s.cleanup_operation_id AS active_cleanup_operation_id,
    s.cleanup_started_at, s.cleanup_completed_at,
    o.status AS order_status, o.package_code, o.paid_at, o.created_at AS order_created_at,
    o.snapshot_key, o.snapshot_sha256, o.snapshot_size, o.snapshot_content_type,
    o.stripe_checkout_session_id,
    o.created_at <= clock_timestamp() - interval '24 hours' AS no_session_terminal_eligible,
    clock_timestamp() AS db_now,
    EXISTS (SELECT 1 FROM social_audio_draft_read_leases l
      WHERE l.draft_id = q.draft_id AND l.storage_key = q.object_key
        AND l.lease_until > clock_timestamp()) AS draft_read_active,
    EXISTS (SELECT 1 FROM social_audio_snapshot_read_leases l
      WHERE l.order_id = q.order_id AND l.lease_until > clock_timestamp()) AS snapshot_read_active,
    EXISTS (SELECT 1 FROM social_audio_cleanup_tombstones t
      WHERE t.draft_id = q.draft_id) AS tombstone_active
  FROM social_audio_cleanup_objects q
  LEFT JOIN drafts d ON d.id = q.draft_id
  LEFT JOIN builders b ON b.id = d.builder_id
  LEFT JOIN social_audio_draft_storage s ON s.draft_id = d.id
  LEFT JOIN orders o ON o.id = q.order_id
  WHERE q.object_key = $1 AND q.deleted_at IS NULL`
const MARK_OBJECT_DELETED_SQL = `UPDATE social_audio_cleanup_objects
  SET deleted_at = clock_timestamp(), last_error_code = NULL
  WHERE object_key = $1 AND deleted_at IS NULL AND deletion_started_at IS NOT NULL
  RETURNING object_key`
const MARK_OBJECT_DELETE_STARTED_SQL = `UPDATE social_audio_cleanup_objects
  SET deletion_started_at = COALESCE(deletion_started_at, clock_timestamp()),
      attempt_count = attempt_count + 1, last_attempt_at = clock_timestamp()
  WHERE object_key = $1 AND deleted_at IS NULL AND eligible_after <= clock_timestamp()
  RETURNING object_key`
const MARK_OBJECT_FAILED_SQL = `UPDATE social_audio_cleanup_objects
  SET next_attempt_at = clock_timestamp() + make_interval(secs => $2), last_error_code = $3
  WHERE object_key = $1 AND deleted_at IS NULL RETURNING attempt_count`
const DEFER_OBJECT_SQL = `UPDATE social_audio_cleanup_objects
  SET next_attempt_at = clock_timestamp() + make_interval(secs => $2), last_error_code = $3
  WHERE object_key = $1 AND deleted_at IS NULL RETURNING object_key`
const DELETE_DRAFT_CLEANUP_ROW_SQL = `DELETE FROM social_audio_draft_cleanup c
  WHERE c.draft_id = $1 AND c.storage_key = $2
    AND EXISTS (SELECT 1 FROM drafts d JOIN builders b ON b.id = d.builder_id
      WHERE d.id = c.draft_id AND b.slug = 'social-audio')
    AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.id = c.draft_id AND d.storage_key = c.storage_key)
    AND NOT EXISTS (SELECT 1 FROM social_audio_draft_storage s
      WHERE s.draft_id = c.draft_id AND (s.previous_storage_key = c.storage_key
        OR s.pending_storage_key = c.storage_key))
    AND NOT EXISTS (SELECT 1 FROM social_audio_draft_read_leases l
      WHERE l.draft_id = c.draft_id AND l.storage_key = c.storage_key
        AND l.lease_until > clock_timestamp())
  RETURNING c.storage_key`
const MARK_DRAFT_CLEANUP_FAILED_SQL = `UPDATE social_audio_draft_cleanup
  SET attempt_count = attempt_count + 1, last_attempt_at = clock_timestamp(),
      eligible_after = clock_timestamp() + make_interval(secs => $3), last_error_code = $4
  WHERE draft_id = $1 AND storage_key = $2 RETURNING attempt_count`
const SELECT_DRAFT_RETENTION_SQL = `SELECT d.id, d.status, d.storage_key, d.updated_at,
  true AS inactive_24h,
    b.slug AS builder_slug, s.previous_storage_key, s.pending_storage_key,
    s.pending_operation_id, s.pending_until, s.cleanup_operation_id, s.cleanup_until,
  s.cleanup_started_at, s.cleanup_completed_at, s.cleanup_check_after,
  s.pending_until > clock_timestamp() AS pending_active,
  EXISTS (SELECT 1 FROM social_audio_draft_read_leases l
    WHERE l.draft_id = d.id AND l.lease_until > clock_timestamp()
      AND l.storage_key IN (d.storage_key, s.previous_storage_key)) AS active_draft_read,
  EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
    WHERE q.object_key = d.storage_key AND q.deleted_at IS NULL) AS storage_key_queued,
  EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
    WHERE q.object_key = s.previous_storage_key AND q.deleted_at IS NULL) AS previous_storage_key_queued
  FROM drafts d JOIN builders b ON b.id = d.builder_id
  LEFT JOIN social_audio_draft_storage s ON s.draft_id = d.id
  WHERE b.slug = 'social-audio' AND d.updated_at <= clock_timestamp() - interval '24 hours'
    AND (s.cleanup_check_after IS NULL OR s.cleanup_check_after <= clock_timestamp())
    AND (s.cleanup_completed_at IS NULL)
    AND (s.cleanup_operation_id IS NULL OR s.cleanup_until <= clock_timestamp())
    AND ($2::uuid IS NULL OR d.id > $2)
  ORDER BY d.id LIMIT $1`
const SELECT_DRAFT_ORDERS_SQL = `SELECT id, status, package_code, created_at, paid_at,
  stripe_checkout_session_id, snapshot_key, snapshot_sha256, snapshot_size, snapshot_content_type
  FROM orders WHERE draft_id = $1 ORDER BY id LIMIT 51`
const SELECT_EXPIRED_PAID_SNAPSHOTS_SQL = `SELECT o.id, o.draft_id, o.status, o.paid_at,
  o.snapshot_key, o.snapshot_sha256, o.snapshot_size, o.snapshot_content_type
  FROM orders o JOIN drafts d ON d.id = o.draft_id JOIN builders b ON b.id = d.builder_id
  WHERE b.slug = 'social-audio' AND o.package_code = 'social-audio'
    AND o.status IN ('paid', 'refunded') AND o.paid_at + interval '24 hours' <= clock_timestamp()
    AND o.snapshot_key = 'orders/' || o.id::text || '/snapshot'
    AND o.snapshot_sha256 ~ '^[0-9a-f]{64}$'
    AND o.snapshot_size BETWEEN 1 AND 52428800
    AND o.snapshot_content_type = 'application/json'
    AND NOT EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
      WHERE q.order_id = o.id AND q.category = 'snapshot'
        AND q.reason = 'paid_snapshot_retention')
    AND ($2::uuid IS NULL OR o.id > $2)
  ORDER BY o.id LIMIT $1`
const SELECT_DRAFT_INFO_SQL = `SELECT d.id, d.status, d.storage_key, d.updated_at, b.slug AS builder_slug,
    s.previous_storage_key, s.pending_storage_key, s.pending_operation_id, s.pending_until,
    s.cleanup_operation_id, s.cleanup_until, s.cleanup_started_at, s.cleanup_completed_at,
    s.cleanup_check_after
  FROM drafts d JOIN builders b ON b.id = d.builder_id
  LEFT JOIN social_audio_draft_storage s ON s.draft_id = d.id
  WHERE d.id = $1`
const ENSURE_DRAFT_STATE_SQL = `INSERT INTO social_audio_draft_storage (draft_id)
  SELECT d.id FROM drafts d JOIN builders b ON b.id = d.builder_id
  WHERE d.id = $1 AND b.slug = 'social-audio'
  ON CONFLICT (draft_id) DO NOTHING RETURNING draft_id`
const DEFER_DRAFT_CHECK_SQL = `UPDATE social_audio_draft_storage SET cleanup_check_after =
    clock_timestamp() + make_interval(secs => $2)
  WHERE draft_id = $1 AND cleanup_completed_at IS NULL RETURNING draft_id`
const INSERT_CLEANUP_OBJECT_SQL = `INSERT INTO social_audio_cleanup_objects
    (object_key, draft_id, order_id, category, reason, cleanup_operation_id,
     eligible_after, first_seen_at, next_attempt_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp(), $7)
  ON CONFLICT (object_key) DO UPDATE SET
    reason = CASE WHEN EXCLUDED.reason IN ('paid_draft', 'paid_snapshot_retention') THEN EXCLUDED.reason
      ELSE social_audio_cleanup_objects.reason END,
    eligible_after = CASE WHEN EXCLUDED.reason = 'paid_snapshot_retention'
      THEN GREATEST(social_audio_cleanup_objects.eligible_after, EXCLUDED.eligible_after)
      ELSE LEAST(social_audio_cleanup_objects.eligible_after, EXCLUDED.eligible_after) END,
    next_attempt_at = CASE WHEN EXCLUDED.reason = 'paid_snapshot_retention'
      THEN GREATEST(social_audio_cleanup_objects.next_attempt_at, EXCLUDED.eligible_after)
      ELSE social_audio_cleanup_objects.next_attempt_at END,
    cleanup_operation_id = CASE WHEN EXCLUDED.reason = 'paid_snapshot_retention'
      THEN NULL ELSE COALESCE(EXCLUDED.cleanup_operation_id,
        social_audio_cleanup_objects.cleanup_operation_id) END,
    deleted_at = NULL,
    attempt_count = 0,
    last_attempt_at = NULL,
    last_error_code = NULL,
    first_seen_at = clock_timestamp()
  WHERE social_audio_cleanup_objects.deleted_at IS NOT NULL
  RETURNING object_key`
const INSERT_ORPHAN_OBJECT_SQL = `INSERT INTO social_audio_cleanup_objects
    (object_key, draft_id, order_id, category, reason, eligible_after, first_seen_at, next_attempt_at)
  VALUES ($1, $2, $3, $4, 'orphan', clock_timestamp() + interval '24 hours',
    clock_timestamp(), clock_timestamp() + interval '24 hours')
  ON CONFLICT (object_key) DO UPDATE SET
    draft_id = EXCLUDED.draft_id,
    order_id = EXCLUDED.order_id,
    category = EXCLUDED.category,
    reason = 'orphan',
    cleanup_operation_id = NULL,
    eligible_after = clock_timestamp() + interval '24 hours',
    first_seen_at = clock_timestamp(), next_attempt_at = clock_timestamp() + interval '24 hours',
    deleted_at = NULL, attempt_count = 0, last_attempt_at = NULL, last_error_code = NULL
  WHERE social_audio_cleanup_objects.deleted_at IS NOT NULL
  RETURNING object_key`
const SELECT_OBJECT_OWNER_DRAFT_SQL = `SELECT d.id, d.storage_key, d.updated_at, d.status,
    b.slug AS builder_slug, s.previous_storage_key, s.pending_storage_key,
    s.pending_operation_id, s.cleanup_operation_id, s.cleanup_completed_at,
    s.pending_until > clock_timestamp() AS pending_active,
    EXISTS (SELECT 1 FROM social_audio_draft_read_leases l
      WHERE l.draft_id = d.id AND l.storage_key = $2 AND l.lease_until > clock_timestamp()) AS leased,
    EXISTS (SELECT 1 FROM social_audio_draft_cleanup c
      WHERE c.draft_id = d.id AND c.storage_key = $2) AS in_rotation_queue,
    EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
      WHERE q.object_key = $2 AND q.deleted_at IS NULL) AS in_cleanup_queue
  FROM drafts d JOIN builders b ON b.id = d.builder_id
  LEFT JOIN social_audio_draft_storage s ON s.draft_id = d.id
  WHERE d.id = $1`
const SELECT_TOMBSTONE_SQL = `SELECT draft_id FROM social_audio_cleanup_tombstones
  WHERE draft_id = $1`
const EXPECTED_PAID_SNAPSHOT_DELETE_SQL = `SELECT EXISTS (
    SELECT 1 FROM social_audio_cleanup_objects q JOIN orders o ON o.id = q.order_id
    WHERE q.object_key = $1 AND q.order_id = $2 AND q.category = 'snapshot'
      AND q.reason = 'paid_snapshot_retention' AND q.deletion_started_at IS NOT NULL
      AND o.paid_at + interval '24 hours' <= clock_timestamp()
      AND o.status IN ('paid', 'refunded') AND o.snapshot_key = $1
  ) AS expected_deleted`
const EXPECTED_TERMINAL_SNAPSHOT_DELETE_SQL = `SELECT EXISTS (
    SELECT 1 FROM social_audio_cleanup_objects q JOIN orders o ON o.id = q.order_id
      JOIN social_audio_draft_storage s ON s.draft_id = q.draft_id
    WHERE q.object_key = $1 AND q.order_id = $2 AND q.category = 'snapshot'
      AND q.reason = 'terminal_order_snapshot' AND q.deletion_started_at IS NOT NULL
      AND q.cleanup_operation_id = s.cleanup_operation_id AND s.cleanup_started_at IS NOT NULL
      AND o.status IN ('pending', 'failed', 'refunded')
  ) AS expected_deleted`
const SELECT_ORDER_OWNER_SQL = `SELECT o.id, o.draft_id, o.status, o.package_code, o.created_at,
    o.paid_at, o.snapshot_key, o.snapshot_sha256, o.snapshot_size, o.stripe_checkout_session_id,
    clock_timestamp() AS db_now,
    d.status AS draft_status, d.updated_at AS draft_updated_at, b.slug AS builder_slug,
    s.cleanup_started_at, s.cleanup_completed_at,
    EXISTS (SELECT 1 FROM social_audio_snapshot_read_leases l
      WHERE l.order_id = o.id AND l.lease_until > clock_timestamp()) AS leased,
    EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
      WHERE q.object_key = $2 AND q.deleted_at IS NULL) AS in_cleanup_queue,
    EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
      WHERE q.object_key = $2 AND q.deleted_at IS NOT NULL) AS previously_deleted
  FROM orders o JOIN drafts d ON d.id = o.draft_id
    JOIN builders b ON b.id = d.builder_id
    LEFT JOIN social_audio_draft_storage s ON s.draft_id = d.id
  WHERE o.id = $1`
const CLAIM_DRAFT_CLEANUP_SQL = `WITH candidate AS MATERIALIZED (
    SELECT d.id, d.storage_key, s.previous_storage_key
    FROM drafts d JOIN builders b ON b.id = d.builder_id
      JOIN social_audio_draft_storage s ON s.draft_id = d.id
    WHERE d.id = $1 AND b.slug = 'social-audio' AND s.cleanup_completed_at IS NULL
      AND (s.cleanup_operation_id IS NULL OR s.cleanup_until <= clock_timestamp())
      AND s.pending_operation_id IS NULL
      AND ($3 = 'paid_draft' OR d.status = 'draft')
      AND ($3 = 'paid_draft' OR d.updated_at <= clock_timestamp() - interval '24 hours')
      AND ($3 <> 'paid_draft' OR EXISTS (SELECT 1 FROM orders paid
        WHERE paid.draft_id = d.id AND paid.package_code = 'social-audio'
          AND paid.status IN ('paid', 'refunded') AND paid.paid_at IS NOT NULL))
      AND ($3 <> 'expired_draft' OR NOT EXISTS (SELECT 1 FROM orders paid
        WHERE paid.draft_id = d.id AND paid.status IN ('paid', 'refunded')))
      AND NOT EXISTS (SELECT 1 FROM social_audio_draft_read_leases l
        WHERE l.draft_id = d.id AND l.lease_until > clock_timestamp()
          AND l.storage_key IN (d.storage_key, s.previous_storage_key))
      AND NOT EXISTS (SELECT 1 FROM orders foreign_order
        WHERE foreign_order.draft_id = d.id AND foreign_order.package_code <> 'social-audio')
      AND NOT EXISTS (
        SELECT o.id FROM orders o WHERE o.draft_id = d.id
        EXCEPT
        SELECT x.id FROM jsonb_to_recordset($4::jsonb) AS x(id uuid, status text, session_id text, created_at timestamptz)
        WHERE $3 = 'paid_draft' OR x.created_at <= clock_timestamp() - interval '24 hours'
      )
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset($4::jsonb) AS x(id uuid, status text, session_id text, created_at timestamptz)
        WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = x.id AND o.draft_id = d.id
          AND o.status = x.status AND o.stripe_checkout_session_id IS NOT DISTINCT FROM x.session_id)
      )
    FOR UPDATE OF d, s
  ), claimed AS (
    UPDATE social_audio_draft_storage s SET cleanup_operation_id = $2,
      cleanup_until = clock_timestamp() + interval '2 minutes',
      cleanup_started_at = COALESCE(s.cleanup_started_at, clock_timestamp()), cleanup_check_after = NULL
    FROM candidate c WHERE s.draft_id = c.id
    RETURNING c.id, c.storage_key, c.previous_storage_key
  ), queued AS (
    INSERT INTO social_audio_cleanup_objects
      (object_key, draft_id, category, reason, cleanup_operation_id, eligible_after, next_attempt_at)
    SELECT keys.object_key, claimed.id, 'draft', $3, $2, clock_timestamp(), clock_timestamp()
    FROM claimed CROSS JOIN LATERAL (VALUES (claimed.storage_key), (claimed.previous_storage_key)) AS keys(object_key)
    WHERE keys.object_key IS NOT NULL
    ON CONFLICT (object_key) DO UPDATE SET
      reason = CASE WHEN EXCLUDED.reason = 'paid_draft' THEN EXCLUDED.reason
        ELSE social_audio_cleanup_objects.reason END,
      cleanup_operation_id = EXCLUDED.cleanup_operation_id,
      eligible_after = LEAST(social_audio_cleanup_objects.eligible_after, EXCLUDED.eligible_after),
      next_attempt_at = CASE WHEN social_audio_cleanup_objects.attempt_count > 0
        THEN GREATEST(social_audio_cleanup_objects.next_attempt_at, EXCLUDED.next_attempt_at)
        ELSE LEAST(social_audio_cleanup_objects.next_attempt_at, EXCLUDED.next_attempt_at) END
    WHERE social_audio_cleanup_objects.deleted_at IS NULL
    RETURNING object_key
  )
  SELECT claimed.id, claimed.storage_key, claimed.previous_storage_key FROM claimed`
const LOCK_CLEANUP_ORDER_ROWS_SQL = `SELECT id FROM orders WHERE draft_id = $1 ORDER BY id FOR UPDATE`
const LOCK_CLEANUP_DRAFT_SQL = `SELECT d.id FROM drafts d JOIN builders b ON b.id = d.builder_id
  WHERE d.id = $1 AND b.slug = 'social-audio' FOR UPDATE OF d`
const LOCK_CLEANUP_STATE_SQL = `SELECT draft_id FROM social_audio_draft_storage
  WHERE draft_id = $1 FOR UPDATE`
const QUEUE_ORDER_SNAPSHOTS_SQL = `INSERT INTO social_audio_cleanup_objects
    (object_key, draft_id, order_id, category, reason, cleanup_operation_id,
     eligible_after, next_attempt_at)
  SELECT 'orders/' || o.id::text || '/snapshot', o.draft_id, o.id, 'snapshot', $2, $3,
    clock_timestamp(), clock_timestamp() FROM orders o WHERE o.id = ANY($1::uuid[])
    AND EXISTS (SELECT 1 FROM social_audio_draft_storage s
      WHERE s.draft_id = o.draft_id AND s.cleanup_operation_id IS NOT DISTINCT FROM $3)
  ON CONFLICT (object_key) DO UPDATE SET
    eligible_after = LEAST(social_audio_cleanup_objects.eligible_after, EXCLUDED.eligible_after),
    next_attempt_at = CASE WHEN social_audio_cleanup_objects.attempt_count > 0
      THEN GREATEST(social_audio_cleanup_objects.next_attempt_at, EXCLUDED.next_attempt_at)
      ELSE LEAST(social_audio_cleanup_objects.next_attempt_at, EXCLUDED.next_attempt_at) END,
    reason = EXCLUDED.reason,
    cleanup_operation_id = COALESCE(EXCLUDED.cleanup_operation_id,
      social_audio_cleanup_objects.cleanup_operation_id)
  WHERE social_audio_cleanup_objects.deleted_at IS NULL
  RETURNING object_key`
const INSERT_TOMBSTONE_IF_READY_SQL = `INSERT INTO social_audio_cleanup_tombstones (draft_id, expires_at)
  SELECT $1, clock_timestamp() + interval '24 hours'
  WHERE EXISTS (
    SELECT 1 FROM social_audio_draft_storage s WHERE s.draft_id = $1
      AND s.cleanup_operation_id = $2 AND s.pending_operation_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = $1)
      AND NOT EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
        WHERE q.draft_id = $1 AND q.category = 'draft' AND q.deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM social_audio_draft_cleanup c WHERE c.draft_id = $1)
      AND NOT EXISTS (SELECT 1 FROM social_audio_draft_read_leases l
        WHERE l.draft_id = $1 AND l.lease_until > clock_timestamp())
  )
  ON CONFLICT (draft_id) DO UPDATE SET expires_at =
    GREATEST(social_audio_cleanup_tombstones.expires_at, EXCLUDED.expires_at)
  RETURNING draft_id`
const FINALIZE_PAID_DRAFT_SQL = `UPDATE social_audio_draft_storage s SET
    cleanup_completed_at = clock_timestamp(), cleanup_operation_id = NULL, cleanup_until = NULL
  WHERE s.draft_id = $1 AND s.cleanup_operation_id = $2
    AND s.pending_operation_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM social_audio_draft_read_leases l
      WHERE l.draft_id = $1 AND l.lease_until > clock_timestamp())
    AND NOT EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
      WHERE q.draft_id = $1 AND q.category = 'draft' AND q.deleted_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM social_audio_cleanup_objects q
      WHERE q.draft_id = $1 AND q.cleanup_operation_id = $2 AND q.category = 'snapshot'
        AND q.reason = 'terminal_order_snapshot' AND q.deleted_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM social_audio_draft_cleanup c WHERE c.draft_id = $1)
  RETURNING s.draft_id`

function emptySummary(dryRun) {
  return {
    dryRun,
    ...(dryRun && { dryRunPlan: { readyToDelete: 0, newlyQueued: 0, blocked: 0 } }),
    checked: { drafts: 0, orders: 0, r2Objects: 0, cleanupRows: 0, leases: 0 },
    stripeLookups: 0,
    staleReservations: 0,
    staleReservationsRecovered: 0,
    scheduled: { paidDraftFiles: 0, expiredDraftFiles: 0, expiredDraftRecords: 0, terminalSnapshots: 0, orphans: 0 },
    deleted: { draftFiles: 0, draftRecords: 0, snapshots: 0 },
    skipped: { active: 0, paymentUnknown: 0, builderUnknown: 0, referenced: 0, integrity: 0 },
    skippedReasons: {},
    failures: { stripe: 0, r2: 0, database: 0 },
    estimatedStorageBytes: 0,
    storageEstimateIncomplete: false,
    moreWorkAvailable: false,
    durationMs: 0,
  }
}

function recordDryRunPlan(summary, objectKey, action) {
  if (!summary.dryRun || !objectKey) return
  if (!summary._dryRunAccounted) {
    Object.defineProperty(summary, '_dryRunAccounted', { value: new Set() })
  }
  if (summary._dryRunAccounted.has(objectKey)) return
  summary._dryRunAccounted.add(objectKey)
  summary.dryRunPlan[action] += 1
}

function skipped(summary, category, reason) {
  summary.skipped[category] += 1
  summary.skippedReasons[reason] = (summary.skippedReasons[reason] ?? 0) + 1
}

function logPaidDraftCleanup(logger, details) {
  try {
    logger.info(JSON.stringify({ event: 'social_audio_paid_draft_cleanup', ...details }))
  } catch {
  }
}

function isDraftObjectKey(key, draftId) {
  return key === `drafts/${draftId}/content`
    || new RegExp(`^drafts/${draftId}/content-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`, 'i').test(key)
}

function isSnapshotKey(key, orderId) {
  return key === `orders/${orderId}/snapshot`
}

export function classifyStripeSession(session, expectedId, expectedLivemode) {
  if (!session || session.id !== expectedId || typeof session.livemode !== 'boolean'
    || typeof expectedLivemode !== 'boolean' || session.livemode !== expectedLivemode) return 'unknown'
  if (session.payment_status === 'paid') return 'paid'
  if (session.status === 'expired' && session.payment_status === 'unpaid') return 'terminal_unpaid'
  return 'unresolved'
}

async function stripeSessionStatus(stripe, order, expectedLivemode, summary, signal, sessionCache, logger) {
  if (!order.stripe_checkout_session_id) {
    return 'unknown'
  }
  const cached = sessionCache?.get(order.stripe_checkout_session_id)
  if (cached) return cached
  if (!stripe || typeof expectedLivemode !== 'boolean') {
    summary.failures.stripe += 1
    if (!stripe) logStripeFailure(logger, { summary, expectedLivemode, kind: 'missing_stripe_client' })
    if (typeof expectedLivemode !== 'boolean') {
      logStripeFailure(logger, { summary, expectedLivemode, kind: 'unknown_key_mode' })
    }
    sessionCache?.set(order.stripe_checkout_session_id, 'unknown')
    return 'unknown'
  }
  if (summary.stripeLookups >= MAX_STRIPE_LOOKUPS_PER_RUN || signal?.aborted) {
    summary.skippedReasons.stripe_lookup_budget = (summary.skippedReasons.stripe_lookup_budget ?? 0) + 1
    summary.moreWorkAvailable = true
    return 'budget_exhausted'
  }
  summary.stripeLookups += 1
  try {
    const session = await stripe.checkout.sessions.retrieve(order.stripe_checkout_session_id, {}, {
      timeout: STRIPE_LOOKUP_TIMEOUT_MS,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(STRIPE_LOOKUP_TIMEOUT_MS)]) : undefined,
      maxNetworkRetries: 0,
    })
    const state = classifyStripeSession(session, order.stripe_checkout_session_id, expectedLivemode)
    if (state === 'unknown') {
      try {
        if (typeof session?.livemode === 'boolean' && session.livemode !== expectedLivemode) {
          logStripeFailure(logger, { summary, expectedLivemode, kind: 'livemode_mismatch' })
        }
      } catch {
      }
    }
    sessionCache?.set(order.stripe_checkout_session_id, state)
    return state
  } catch (error) {
    summary.failures.stripe += 1
    logStripeFailure(logger, { summary, expectedLivemode, error })
    sessionCache?.set(order.stripe_checkout_session_id, 'unknown')
    return 'unknown'
  }
}

function retryDelaySeconds(attemptCount) {
  return Math.min(6 * 60 * 60, 60 * (2 ** Math.min(attemptCount, 8)))
}

async function updateCursor({ sql, token, draftCursor, orderCursor, draftRetentionCursor, orderRetentionCursor }) {
  const [row] = await sql.query(SAVE_JOB_CURSORS_SQL, [
    token, draftCursor, orderCursor, draftRetentionCursor, orderRetentionCursor,
  ], { fetchOptions: { signal: AbortSignal.timeout(CURSOR_SAVE_TIMEOUT_MS) } })
  if (!row) throw new Error('cleanup_lease_lost')
}

function bindSqlDeadline(sql, signal) {
  const options = extra => ({
    ...extra,
    fetchOptions: { ...extra?.fetchOptions, signal },
  })
  return {
    query: (statement, parameters, extra) => sql.query(statement, parameters, options(extra)),
    transaction: callback => sql.transaction(tx => callback({
      query: (statement, parameters) => tx.query(statement, parameters),
    }), { fetchOptions: { signal } }),
  }
}

async function lockJob(sql, token) {
  const [row] = await sql.query(CLAIM_JOB_SQL, [token])
  return row ?? null
}

async function selectJob(sql) {
  const [row] = await sql.query(SELECT_JOB_SQL)
  if (!row) throw new Error('cleanup_job_not_migrated')
  return row
}

async function enqueueObject({ sql, key, draftId, orderId = null, category, reason, operationId = null, eligibleAfter }) {
  await sql.query(INSERT_CLEANUP_OBJECT_SQL, [key, draftId, orderId, category, reason, operationId, eligibleAfter])
}

async function verifySnapshot(storage, order, signal = AbortSignal.timeout(10_000), sql = null) {
  if (!order.id || order.snapshot_key !== `orders/${order.id}/snapshot`
    || !/^[0-9a-f]{64}$/.test(order.snapshot_sha256 ?? '')
    || !Number.isInteger(order.snapshot_size) || order.snapshot_size < 1
    || order.snapshot_content_type !== 'application/json') return false
  const object = await storage.getObject(order.snapshot_key, { signal: AbortSignal.any([
    signal, AbortSignal.timeout(10_000),
  ]) })
  if (!object && sql) {
    const [retained] = await sql.query(EXPECTED_PAID_SNAPSHOT_DELETE_SQL, [order.snapshot_key, order.id])
    return retained?.expected_deleted === true
  }
  if (!object || object.size !== order.snapshot_size) return false
  const digest = createHash('sha256').update(object.body).digest('hex')
  return digest === order.snapshot_sha256
}

async function getOrdersForDraft(sql, draftId) {
  try {
    return await sql.query(SELECT_DRAFT_ORDERS_SQL, [draftId])
  } catch (error) {
    throw tagCleanupError(error, 'draft_order_history_read')
  }
}

async function validateDraftOrderHistory({ sql, orders, storage, stripe, expectedLivemode, summary, signal, sessionCache, logger }) {
  let isPaid = false
  for (const order of orders) {
    if (['paid', 'refunded'].includes(order.status) && order.paid_at) {
      isPaid = true
      let snapshotValid = false
      try {
        snapshotValid = await verifySnapshot(storage, order, signal, sql)
      } catch {
        snapshotValid = false
      }
      if (!snapshotValid) return { state: 'snapshot_invalid' }
      continue
    }

    if (!['pending', 'failed'].includes(order.status)) return { state: 'payment_unknown' }
    const state = await stripeSessionStatus(stripe, order, expectedLivemode, summary, signal, sessionCache, logger)
    if (state === 'budget_exhausted') return { state }
    if (state !== 'terminal_unpaid') return { state: 'payment_unknown' }
  }
  return { state: 'safe', isPaid }
}

async function markDeferred(sql, draftId, seconds = UNKNOWN_CHECK_DELAY_MS / 1000) {
  try {
    await sql.query(DEFER_DRAFT_CHECK_SQL, [draftId, seconds])
  } catch (error) {
    throw tagCleanupError(error, 'draft_defer_check_update')
  }
}

async function claimDraftCleanup({ sql, draft, orders, reason, deleteDraftRow, snapshotReason = null }) {
  try {
    await sql.query(ENSURE_DRAFT_STATE_SQL, [draft.id])
  } catch (error) {
    throw tagCleanupError(error, 'ensure_draft_state')
  }
  const operationId = randomUUID()
  const expectedOrders = orders.map(order => ({
    id: order.id,
    status: order.status,
    session_id: order.stripe_checkout_session_id ?? null,
    created_at: order.created_at,
  }))
  let results
  try {
    results = await sql.transaction(tx => [
      tx.query(LOCK_CLEANUP_ORDER_ROWS_SQL, [draft.id]),
      tx.query(LOCK_CLEANUP_DRAFT_SQL, [draft.id]),
      tx.query(LOCK_CLEANUP_STATE_SQL, [draft.id]),
      tx.query(CLAIM_DRAFT_CLEANUP_SQL, [draft.id, operationId, reason, JSON.stringify(expectedOrders)]),
      ...(snapshotReason ? [tx.query(QUEUE_ORDER_SNAPSHOTS_SQL, [
        orders.filter(order => order.snapshot_key).map(order => order.id), snapshotReason, operationId,
      ])] : []),
    ])
  } catch (error) {
    throw tagCleanupError(error, 'draft_cleanup_claim_transaction')
  }
  const claimed = results[3]?.[0]
  if (!claimed) return null
  return {
    operationId,
    deleteDraftRow,
    draftKeyCount: Number(Boolean(claimed.storage_key)) + Number(Boolean(claimed.previous_storage_key)),
  }
}

async function finishDraftCleanup({ sql, draftId, operationId, deleteDraftRow }) {
  if (deleteDraftRow) {
    const results = await sql.transaction(tx => [
      tx.query(LOCK_CLEANUP_ORDER_ROWS_SQL, [draftId]),
      tx.query(LOCK_CLEANUP_DRAFT_SQL, [draftId]),
      tx.query(LOCK_CLEANUP_STATE_SQL, [draftId]),
      tx.query(INSERT_TOMBSTONE_IF_READY_SQL, [draftId, operationId]),
      tx.query(`DELETE FROM social_audio_cleanup_objects WHERE draft_id = $1 AND category = 'draft'
        AND deleted_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM social_audio_cleanup_tombstones t WHERE t.draft_id = $1)
        AND EXISTS (SELECT 1 FROM social_audio_draft_storage s WHERE s.draft_id = $1
          AND s.cleanup_operation_id = $2 AND s.pending_operation_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = $1)
        AND NOT EXISTS (SELECT 1 FROM social_audio_cleanup_objects q WHERE q.draft_id = $1
          AND q.category = 'draft' AND q.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM social_audio_draft_cleanup c WHERE c.draft_id = $1)
        AND NOT EXISTS (SELECT 1 FROM social_audio_draft_read_leases l WHERE l.draft_id = $1
          AND l.lease_until > clock_timestamp())`, [draftId, operationId]),
      tx.query(`DELETE FROM social_audio_draft_read_leases WHERE draft_id = $1
        AND lease_until <= clock_timestamp()
        AND EXISTS (SELECT 1 FROM social_audio_cleanup_tombstones t WHERE t.draft_id = $1)
        AND EXISTS (SELECT 1 FROM social_audio_draft_storage s WHERE s.draft_id = $1
          AND s.cleanup_operation_id = $2 AND s.pending_operation_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = $1)
        AND NOT EXISTS (SELECT 1 FROM social_audio_draft_cleanup c WHERE c.draft_id = $1)`, [draftId, operationId]),
      tx.query(`DELETE FROM social_audio_draft_storage WHERE draft_id = $1 AND cleanup_operation_id = $2
        AND EXISTS (SELECT 1 FROM social_audio_cleanup_tombstones t WHERE t.draft_id = $1)
        AND pending_operation_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = $1)
        AND NOT EXISTS (SELECT 1 FROM social_audio_cleanup_objects q WHERE q.draft_id = $1
          AND q.category = 'draft' AND q.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM social_audio_draft_cleanup c WHERE c.draft_id = $1)
        AND NOT EXISTS (SELECT 1 FROM social_audio_draft_read_leases l WHERE l.draft_id = $1
          AND l.lease_until > clock_timestamp())`, [draftId, operationId]),
      tx.query(`DELETE FROM drafts d USING builders b
        WHERE d.id = $1 AND b.id = d.builder_id AND b.slug = 'social-audio'
          AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = d.id)
          AND NOT EXISTS (SELECT 1 FROM social_audio_draft_storage s WHERE s.draft_id = d.id)
          AND NOT EXISTS (SELECT 1 FROM social_audio_cleanup_objects q WHERE q.draft_id = d.id
            AND q.category = 'draft' AND q.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM social_audio_draft_cleanup c WHERE c.draft_id = d.id)
          AND EXISTS (SELECT 1 FROM social_audio_cleanup_tombstones t WHERE t.draft_id = d.id)`, [draftId]),
    ])
    return { draftDeleted: Boolean(results[7]?.length) }
  }
  const rows = await sql.query(FINALIZE_PAID_DRAFT_SQL, [draftId, operationId])
  return { draftDeleted: false, draftCleanupCompleted: rows.length > 0 }
}

async function finalizeCompletedDraftPurges(sql, summary) {
  const rows = await sql.query(`SELECT draft_id, cleanup_operation_id FROM social_audio_draft_storage
    WHERE cleanup_operation_id IS NOT NULL AND cleanup_completed_at IS NULL
    ORDER BY cleanup_until LIMIT $1`, [MAX_DRAFTS_PER_RUN])
  for (const row of rows) {
    const [order] = await sql.query(`SELECT EXISTS (SELECT 1 FROM orders WHERE draft_id = $1) AS has_order`, [row.draft_id])
    const result = await finishDraftCleanup({
      sql, draftId: row.draft_id, operationId: row.cleanup_operation_id,
      deleteDraftRow: !order?.has_order,
    })
    if (result?.draftDeleted && summary) summary.deleted.draftRecords += 1
  }
}

async function scheduleDraftRetention({ sql, storage, stripe, expectedLivemode, draft, summary, dryRun, signal, sessionCache, logger }) {
  const orders = await getOrdersForDraft(sql, draft.id)
  summary.checked.orders += orders.length
  if (orders.length > 50) {
    skipped(summary, 'paymentUnknown', 'order_history_batch_limit')
    if (!dryRun) await markDeferred(sql, draft.id)
    return
  }
  if (orders.some(order => order.package_code !== 'social-audio')) {
    skipped(summary, 'builderUnknown', 'draft_has_non_social_audio_order')
    if (!dryRun) await markDeferred(sql, draft.id)
    return
  }
  const validation = await validateDraftOrderHistory({
    sql, orders, storage, stripe, expectedLivemode, summary, signal, sessionCache, logger,
  })
  if (validation.state === 'budget_exhausted') return validation.state
  if (validation.state === 'snapshot_invalid') {
    skipped(summary, 'integrity', 'paid_snapshot_missing_or_corrupt')
    for (const key of [draft.storage_key, draft.previous_storage_key]) recordDryRunPlan(summary, key, 'blocked')
    if (!dryRun) await markDeferred(sql, draft.id)
    return
  }
  if (validation.state !== 'safe') {
    skipped(summary, 'paymentUnknown', 'payment_state_no_longer_terminal')
    for (const key of [draft.storage_key, draft.previous_storage_key]) recordDryRunPlan(summary, key, 'blocked')
    if (!dryRun) await markDeferred(sql, draft.id)
    return
  }
  const { isPaid } = validation

  const reason = isPaid ? 'paid_draft' : 'expired_draft'
  const snapshotReason = isPaid ? null : 'terminal_order_snapshot'
  if (dryRun) {
    const newKeys = [
      !draft.storage_key_queued && draft.storage_key,
      !draft.previous_storage_key_queued && draft.previous_storage_key,
    ].filter(Boolean)
    const count = newKeys.length
    summary.scheduled[isPaid ? 'paidDraftFiles' : 'expiredDraftFiles'] += count
    for (const key of newKeys) recordDryRunPlan(summary, key, 'newlyQueued')
    if (!isPaid && orders.length === 0) summary.scheduled.expiredDraftRecords += 1
    if (count) summary.storageEstimateIncomplete = true
    if (!isPaid) {
      const snapshots = orders.filter(order => order.snapshot_key)
      summary.scheduled.terminalSnapshots += snapshots.length
      for (const order of snapshots) {
        if (Number.isInteger(order.snapshot_size)) summary.estimatedStorageBytes += order.snapshot_size
        else summary.storageEstimateIncomplete = true
      }
    }
    return
  }

  const claimed = await claimDraftCleanup({
    sql, draft, orders, reason, deleteDraftRow: orders.length === 0,
    snapshotReason: orders.length ? snapshotReason : null,
  })
  if (!claimed) {
    skipped(summary, 'active', 'draft_cleanup_claim_conflict')
    await markDeferred(sql, draft.id)
    return
  }
  summary.scheduled[isPaid ? 'paidDraftFiles' : 'expiredDraftFiles'] += claimed.draftKeyCount
  if (!isPaid && orders.length === 0) summary.scheduled.expiredDraftRecords += 1
}

async function inspectDraftForRetention({ sql, storage, stripe, expectedLivemode, draft, summary, dryRun, signal, sessionCache, logger }) {
  summary.checked.drafts += 1
  if (draft.builder_slug !== 'social-audio' || !draft.inactive_24h) {
    skipped(summary, 'active', 'draft_not_inactive_or_owner_unclear')
    return
  }
  if (draft.pending_active) {
    skipped(summary, 'active', 'write_reservation_active')
    for (const key of [draft.storage_key, draft.previous_storage_key]) recordDryRunPlan(summary, key, 'blocked')
    if (!dryRun) await markDeferred(sql, draft.id)
    return
  }
  if (draft.active_draft_read) {
    skipped(summary, 'active', 'draft_read_lease_active')
    for (const key of [draft.storage_key, draft.previous_storage_key]) recordDryRunPlan(summary, key, 'blocked')
    if (!dryRun) await markDeferred(sql, draft.id)
    return
  }
  return scheduleDraftRetention({ sql, storage, stripe, expectedLivemode, draft, summary, dryRun, signal, sessionCache, logger })
}

async function scanDraftObjects({ sql, storage, prefix, cursor, dryRun, summary, signal, logger }) {
  const page = await storage.listObjectPage(prefix, {
    continuationToken: cursor, maxKeys: PAGE_SIZE, signal,
  })
  summary.checked.r2Objects += page.objects.length
  let pageComplete = true
  for (const object of page.objects) {
    if (signal.aborted) {
      pageComplete = false
      break
    }
    let databaseStep = 'draft_object_owner_lookup'
    try {
    const match = /^drafts\/([0-9a-f-]{36})\/(?:content|content-[0-9a-f-]{36})$/i.exec(object.key ?? '')
    if (!match) continue
    const draftId = match[1].toLowerCase()
    const [owner] = await sql.query(SELECT_OBJECT_OWNER_DRAFT_SQL, [draftId, object.key])
    if (owner?.builder_slug !== 'social-audio') {
      databaseStep = 'draft_tombstone_lookup'
      const [tombstone] = await sql.query(SELECT_TOMBSTONE_SQL, [draftId])
      if (!tombstone) {
        skipped(summary, 'builderUnknown', 'draft_tombstone_missing')
        continue
      }
      if (dryRun) {
        summary.scheduled.orphans += 1
        recordDryRunPlan(summary, object.key, 'newlyQueued')
        if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
        else summary.storageEstimateIncomplete = true
        continue
      }
      databaseStep = 'enqueue_tombstone_draft_orphan'
      await sql.query(INSERT_ORPHAN_OBJECT_SQL, [object.key, draftId, null, 'draft'])
      summary.scheduled.orphans += 1
      if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
      else summary.storageEstimateIncomplete = true
      continue
    }
    const referenced = (!owner.cleanup_completed_at && (owner.storage_key === object.key
      || owner.previous_storage_key === object.key || owner.pending_storage_key === object.key))
      || owner.pending_active || owner.leased || owner.in_rotation_queue || owner.in_cleanup_queue
    if (referenced) {
      skipped(summary, 'referenced', 'draft_key_referenced_leased_or_queued')
      recordDryRunPlan(summary, object.key, 'blocked')
      continue
    }
    if (dryRun) {
      summary.scheduled.orphans += 1
      recordDryRunPlan(summary, object.key, 'newlyQueued')
      if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
      else summary.storageEstimateIncomplete = true
      continue
    }
    databaseStep = 'enqueue_draft_orphan'
    await sql.query(INSERT_ORPHAN_OBJECT_SQL, [object.key, draftId, null, 'draft'])
    summary.scheduled.orphans += 1
    if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
    else summary.storageEstimateIncomplete = true
    } catch (error) {
      summary.failures.database += 1
      logDatabaseFailure(logger, databaseStep, error)
      pageComplete = false
      break
    }
  }
  if (!pageComplete || signal.aborted) return { cursor: cursor ?? null, more: true }
  return { cursor: page.isTruncated ? page.continuationToken : null, more: page.isTruncated }
}

async function scanOrderObjects({ sql, storage, stripe, expectedLivemode, prefix, cursor, dryRun, summary, signal, sessionCache, logger }) {
  const page = await storage.listObjectPage(prefix, {
    continuationToken: cursor, maxKeys: PAGE_SIZE, signal,
  })
  summary.checked.r2Objects += page.objects.length
  let pageComplete = true
  for (const object of page.objects) {
    if (signal.aborted) {
      pageComplete = false
      break
    }
    let databaseStep = 'snapshot_order_owner_lookup'
    try {
    const match = /^orders\/([0-9a-f-]{36})\/snapshot$/i.exec(object.key ?? '')
    if (!match) continue
    const orderId = match[1].toLowerCase()
    const [order] = await sql.query(SELECT_ORDER_OWNER_SQL, [orderId, object.key])
    if (order?.builder_slug !== 'social-audio' || order.package_code !== 'social-audio') {
      skipped(summary, 'builderUnknown', 'snapshot_order_owner_not_confirmed')
      recordDryRunPlan(summary, object.key, 'blocked')
      continue
    }
    if (order.in_cleanup_queue) {
      skipped(summary, 'referenced', 'snapshot_reference_present_or_cleanup_queued')
      recordDryRunPlan(summary, object.key, 'blocked')
      continue
    }
    const snapshotWasReferenced = order.snapshot_key === object.key
    if (order.snapshot_key && !snapshotWasReferenced) {
      skipped(summary, 'integrity', 'snapshot_key_mismatch')
      recordDryRunPlan(summary, object.key, 'blocked')
      continue
    }
    if (snapshotWasReferenced && !order.previously_deleted) {
      skipped(summary, 'referenced', 'snapshot_reference_present_or_cleanup_queued')
      recordDryRunPlan(summary, object.key, 'blocked')
      continue
    }
    if (snapshotWasReferenced && order.previously_deleted
      && ['paid', 'refunded'].includes(order.status) && order.paid_at
      && new Date(order.db_now).getTime() >= new Date(order.paid_at).getTime() + DAY_MS) {
      if (dryRun) {
        summary.scheduled.terminalSnapshots += 1
        recordDryRunPlan(summary, object.key, 'newlyQueued')
        if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
        else summary.storageEstimateIncomplete = true
      } else {
        databaseStep = 'enqueue_paid_snapshot_retention'
        await enqueueObject({
          sql, key: object.key, draftId: order.draft_id, orderId,
          category: 'snapshot', reason: 'paid_snapshot_retention',
          eligibleAfter: new Date(order.db_now),
        })
        summary.scheduled.terminalSnapshots += 1
      }
      continue
    }
    if (order.status === 'pending' && !order.stripe_checkout_session_id
      && !order.cleanup_started_at && !order.cleanup_completed_at) {
      skipped(summary, 'active', 'pending_order_without_session_may_be_reused')
      if (dryRun) {
        summary.scheduled.orphans += 1
        recordDryRunPlan(summary, object.key, 'newlyQueued')
        if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
        else summary.storageEstimateIncomplete = true
      } else {
        databaseStep = 'enqueue_unresolved_snapshot_orphan'
        await sql.query(INSERT_ORPHAN_OBJECT_SQL, [object.key, order.draft_id, orderId, 'snapshot'])
        summary.scheduled.orphans += 1
      }
      continue
    }
    const state = await stripeSessionStatus(stripe, order, expectedLivemode, summary, signal, sessionCache, logger)
    if (state !== 'terminal_unpaid') {
      skipped(summary, 'paymentUnknown', state === 'unknown'
        ? 'stripe_session_unavailable_or_mode_mismatch' : 'payment_not_terminal')
      if (dryRun) {
        summary.scheduled.orphans += 1
        recordDryRunPlan(summary, object.key, 'newlyQueued')
        if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
        else summary.storageEstimateIncomplete = true
      } else {
        databaseStep = 'enqueue_unresolved_snapshot_orphan'
        await sql.query(INSERT_ORPHAN_OBJECT_SQL, [object.key, order.draft_id, orderId, 'snapshot'])
        summary.scheduled.orphans += 1
      }
      continue
    }
    if (dryRun) {
      summary.scheduled.orphans += 1
      recordDryRunPlan(summary, object.key, 'newlyQueued')
      if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
      else summary.storageEstimateIncomplete = true
      continue
    }
    databaseStep = 'enqueue_snapshot_orphan'
    await sql.query(INSERT_ORPHAN_OBJECT_SQL, [object.key, order.draft_id, orderId, 'snapshot'])
    summary.scheduled.orphans += 1
    if (Number.isInteger(object.size)) summary.estimatedStorageBytes += object.size
    else summary.storageEstimateIncomplete = true
    } catch (error) {
      summary.failures.database += 1
      logDatabaseFailure(logger, databaseStep, error)
      pageComplete = false
      break
    }
  }
  if (!pageComplete || signal.aborted) return { cursor: cursor ?? null, more: true }
  return { cursor: page.isTruncated ? page.continuationToken : null, more: page.isTruncated }
}

async function getDraftForCleanup(sql, draftId) {
  const [draft] = await sql.query(SELECT_DRAFT_INFO_SQL, [draftId])
  return draft
}

async function cleanupDueObjects({ sql, storage, stripe, expectedLivemode, summary, signal, sessionCache, logger = console, draftId = null, dryRun = false }) {
  const rows = draftId
    ? await sql.query(SELECT_DUE_OBJECTS_FOR_DRAFT_SQL, [draftId, MAX_QUEUE_ATTEMPTS_PER_RUN])
    : await sql.query(SELECT_DUE_OBJECTS_SQL, [MAX_QUEUE_ATTEMPTS_PER_RUN])
  summary.checked.cleanupRows += rows.length
  summary.moreWorkAvailable ||= rows.length === MAX_QUEUE_ATTEMPTS_PER_RUN
  for (const queued of rows) {
    if (signal.aborted) break
    const skipItem = (category, reason) => {
      skipped(summary, category, reason)
      recordDryRunPlan(summary, queued.object_key, 'blocked')
    }
    const [item] = await sql.query(SELECT_OBJECT_STATE_SQL, [queued.object_key])
    if (!item || (item.builder_slug !== 'social-audio' && !item.tombstone_active)) {
      skipItem('builderUnknown', 'cleanup_queue_owner_not_confirmed')
      continue
    }
    if (item.deleted_at) continue

    if (item.category === 'draft') {
      const purgeOwnsReference = item.cleanup_started_at
        && item.cleanup_operation_id === item.active_cleanup_operation_id
      const historicalAfterPurge = Boolean(item.cleanup_completed_at)
      if (!historicalAfterPurge && (item.storage_key === item.object_key
        || item.previous_storage_key === item.object_key || item.pending_storage_key === item.object_key)
        && !purgeOwnsReference) {
        skipItem('referenced', 'draft_reference_changed')
        if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'still_referenced'])
        continue
      }
      if (item.pending_active) {
        skipItem('active', 'save_reservation_active')
        if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'save_active'])
        continue
      }
      if (item.draft_read_active) {
        skipItem('active', 'draft_read_lease_active')
        if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'read_active'])
        continue
      }
      if (item.reason === 'paid_draft') {
        const orders = await getOrdersForDraft(sql, item.draft_id)
        const validation = await validateDraftOrderHistory({
          sql, orders, storage, stripe, expectedLivemode, summary, signal, sessionCache, logger,
        })
        if (validation.state !== 'safe' || !validation.isPaid) {
          const integrityFailure = validation.state === 'snapshot_invalid'
          skipItem(integrityFailure ? 'integrity' : 'paymentUnknown', integrityFailure
            ? 'paid_snapshot_missing_or_corrupt' : 'payment_state_no_longer_terminal')
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000,
            integrityFailure ? 'snapshot_integrity_unknown' : 'payment_state_unknown'])
          continue
        }
      } else if (item.reason === 'expired_draft') {
        const orders = await getOrdersForDraft(sql, item.draft_id)
        let terminal = true
        for (const order of orders) {
          if (['paid', 'refunded'].includes(order.status) && order.paid_at) {
            terminal = false
            break
          }
          if (!['pending', 'failed', 'refunded'].includes(order.status)
            || (order.status !== 'refunded'
              && await stripeSessionStatus(stripe, order, expectedLivemode, summary, signal, sessionCache, logger) !== 'terminal_unpaid')) {
            terminal = false
            break
          }
        }
        if (!terminal) {
          skipItem('paymentUnknown', 'payment_state_no_longer_terminal')
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'payment_not_terminal'])
          continue
        }
      }
    } else {
      if (!isSnapshotKey(item.object_key, item.order_id) || item.package_code !== 'social-audio') {
        skipItem('builderUnknown', 'snapshot_key_or_order_mapping_invalid')
        continue
      }
      if (item.reason === 'terminal_order_snapshot'
        && (!item.cleanup_started_at || item.cleanup_operation_id !== item.active_cleanup_operation_id)) {
        skipItem('active', 'terminal_snapshot_purge_fence_missing')
        if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'purge_fence_missing'])
        continue
      }
      if (item.reason === 'terminal_order_snapshot'
        && !['pending', 'failed', 'refunded'].includes(item.order_status)) {
        skipItem('paymentUnknown', 'terminal_order_state_changed')
        if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'order_state_changed'])
        continue
      }
      if (item.snapshot_key && item.snapshot_key !== item.object_key) {
        skipItem('integrity', 'snapshot_key_mismatch')
        continue
      }
      if (item.snapshot_key === item.object_key && ['paid', 'refunded'].includes(item.order_status)) {
        const age = item.paid_at ? new Date(item.db_now).getTime() - new Date(item.paid_at).getTime() : -1
        if (!['paid', 'refunded'].includes(item.order_status) || age < DAY_MS) {
          skipItem('active', 'snapshot_retention_not_due')
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'retention_not_due'])
          continue
        }
      } else {
        if (item.order_status === 'pending' && !item.stripe_checkout_session_id
          && !item.cleanup_started_at) {
          skipItem('active', 'pending_order_without_session_may_be_reused')
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'order_may_be_reused'])
          continue
        }
        const state = await stripeSessionStatus(stripe, item, expectedLivemode, summary, signal, sessionCache, logger)
        if (state === 'budget_exhausted') break
        if (state !== 'terminal_unpaid') {
          skipItem('paymentUnknown', state === 'unknown'
            ? 'stripe_session_unavailable_or_mode_mismatch' : 'payment_not_terminal')
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000,
            state === 'unknown' ? 'stripe_state_unknown' : 'payment_not_terminal'])
          continue
        }
      }
      if (item.snapshot_read_active) {
        skipItem('active', 'snapshot_read_lease_active')
        if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'snapshot_read_active'])
        continue
      }

      if (item.reason === 'terminal_order_snapshot'
        || item.reason === 'paid_snapshot_retention'
        || (item.snapshot_key === item.object_key && ['paid', 'refunded'].includes(item.order_status))) {
        let snapshot
        try {
          snapshot = await storage.getObject(item.object_key, { signal: AbortSignal.any([
            signal, AbortSignal.timeout(10_000),
          ]) })
        } catch {
          summary.failures.r2 += 1
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'snapshot_read_failed'])
          continue
        }

        if (!snapshot) {
          const expectedQuery = item.reason === 'terminal_order_snapshot'
            ? EXPECTED_TERMINAL_SNAPSHOT_DELETE_SQL : EXPECTED_PAID_SNAPSHOT_DELETE_SQL
          const [alreadyIntended] = await sql.query(expectedQuery, [item.object_key, item.order_id])
          if (alreadyIntended?.expected_deleted === true) {
            if (!dryRun) await sql.query(MARK_OBJECT_DELETED_SQL, [item.object_key])
            summary.deleted.snapshots += dryRun ? 0 : 1
            if (dryRun) summary.scheduled.terminalSnapshots += 1
            continue
          }
          skipItem('integrity', 'snapshot_missing_without_delete_intent')
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'snapshot_missing_unexpected'])
          continue
        }

        const digest = createHash('sha256').update(snapshot.body).digest('hex')
        if (snapshot.contentType !== item.snapshot_content_type
          || snapshot.size !== item.snapshot_size || digest !== item.snapshot_sha256) {
          skipItem('integrity', 'snapshot_integrity_failed')
          if (!dryRun) await sql.query(DEFER_OBJECT_SQL, [item.object_key, UNKNOWN_CHECK_DELAY_MS / 1000, 'snapshot_integrity_failed'])
          continue
        }
      }
    }

    if (dryRun) {
      recordDryRunPlan(summary, item.object_key, 'readyToDelete')
      if (item.category === 'draft') {
        if (item.reason === 'paid_draft') summary.scheduled.paidDraftFiles += 1
        else if (item.reason === 'orphan') summary.scheduled.orphans += 1
        else summary.scheduled.expiredDraftFiles += 1
        summary.storageEstimateIncomplete = true
      } else {
        summary.scheduled.terminalSnapshots += 1
        if (Number.isInteger(item.snapshot_size)) summary.estimatedStorageBytes += item.snapshot_size
        else summary.storageEstimateIncomplete = true
      }
      continue
    }

    const [deleteStarted] = await sql.query(MARK_OBJECT_DELETE_STARTED_SQL, [item.object_key])
    if (!deleteStarted) {
      skipped(summary, 'referenced', 'delete_claim_lost')
      continue
    }

    try {
      await storage.deleteObject(item.object_key, { signal: AbortSignal.any([
        signal, AbortSignal.timeout(OBJECT_DELETE_TIMEOUT_MS),
      ]) })
    } catch {
      summary.failures.r2 += 1
      try {
        await sql.query(MARK_OBJECT_FAILED_SQL, [item.object_key, retryDelaySeconds(item.attempt_count + 1), 'delete_failed'])
      } catch (error) {
        summary.failures.database += 1
        logDatabaseFailure(logger, 'record_delete_failure_backoff', error)
      }
      continue
    }

    try {
      const completed = await sql.query(MARK_OBJECT_DELETED_SQL, [item.object_key])
      if (!completed.length) {
        summary.failures.database += 1
        logDatabaseFailure(logger, 'mark_cleanup_object_deleted', null, {
          kind: 'no_row_returned', possibleConcurrency: true,
        })
        continue
      }
      summary.deleted[item.category === 'draft' ? 'draftFiles' : 'snapshots'] += 1
    } catch (error) {
      summary.failures.database += 1
      logDatabaseFailure(logger, 'mark_cleanup_object_deleted', error)
    }
  }
}

async function processDraftRetention({ sql, storage, stripe, expectedLivemode, summary, dryRun, signal, sessionCache, logger, cursor }) {
  const rows = await sql.query(SELECT_DRAFT_RETENTION_SQL, [MAX_DRAFTS_PER_RUN, cursor])
  let lastProcessed = cursor ?? null
  let budgetDeferred = false
  for (const draft of rows) {
    if (signal.aborted) break
    try {
      const result = await inspectDraftForRetention({
        sql, storage, stripe, expectedLivemode, draft, summary, dryRun, signal, sessionCache, logger,
      })
      if (result === 'budget_exhausted') {
        lastProcessed = draft.id
        budgetDeferred = true
        break
      }
      lastProcessed = draft.id
    } catch (error) {
      summary.failures.database += 1
      logDatabaseFailure(logger, error?.[CLEANUP_ERROR_STEP] ?? 'draft_retention_processing', error)
      if (!dryRun) await markDeferred(sql, draft.id)
      break
    }
  }
  const interrupted = signal.aborted || (rows.length > 0 && lastProcessed !== rows.at(-1).id)
  const more = interrupted || budgetDeferred || rows.length === MAX_DRAFTS_PER_RUN
  summary.moreWorkAvailable ||= more
  return interrupted || more ? lastProcessed : null
}

async function scheduleExpiredPaidSnapshots({ sql, summary, dryRun, signal, cursor }) {
  const rows = await sql.query(SELECT_EXPIRED_PAID_SNAPSHOTS_SQL, [MAX_DRAFTS_PER_RUN, cursor])
  let lastProcessed = cursor ?? null
  for (const order of rows) {
    if (signal.aborted) break
    summary.checked.orders += 1
    if (dryRun) {
      summary.scheduled.terminalSnapshots += 1
      if (Number.isInteger(order.snapshot_size)) summary.estimatedStorageBytes += order.snapshot_size
      else summary.storageEstimateIncomplete = true
      lastProcessed = order.id
      continue
    }
    await enqueueObject({
      sql,
      key: order.snapshot_key,
      draftId: order.draft_id,
      orderId: order.id,
      category: 'snapshot',
      reason: 'paid_snapshot_retention',
      eligibleAfter: new Date(new Date(order.paid_at).getTime() + DAY_MS),
    })
    summary.scheduled.terminalSnapshots += 1
    if (Number.isInteger(order.snapshot_size)) summary.estimatedStorageBytes += order.snapshot_size
    else summary.storageEstimateIncomplete = true
    lastProcessed = order.id
  }
  const interrupted = signal.aborted || (rows.length > 0 && lastProcessed !== rows.at(-1).id)
  const more = interrupted || rows.length === MAX_DRAFTS_PER_RUN
  summary.moreWorkAvailable ||= more
  return interrupted || more ? lastProcessed : null
}

async function processExistingDraftQueue({ sql, storage, summary, signal, dryRun = false }) {
  const rows = await sql.query(SELECT_DUE_DRAFT_CLEANUP_SQL, [MAX_QUEUE_ATTEMPTS_PER_RUN])
  summary.checked.cleanupRows += rows.length
  summary.moreWorkAvailable ||= rows.length === MAX_QUEUE_ATTEMPTS_PER_RUN
  for (const row of rows) {
    if (signal.aborted) break
    const [current] = await sql.query(SELECT_OBJECT_OWNER_DRAFT_SQL, [row.draft_id, row.storage_key])
    const purged = Boolean(current?.cleanup_completed_at)
    if (current?.builder_slug !== 'social-audio' || (!purged && (current.storage_key === row.storage_key
      || current.previous_storage_key === row.storage_key || current.pending_storage_key === row.storage_key))
      || current.pending_active
      || current.leased) {
      skipped(summary, 'referenced', 'rotation_queue_key_referenced_or_leased')
      recordDryRunPlan(summary, row.storage_key, 'blocked')
      if (!dryRun) await sql.query(MARK_DRAFT_CLEANUP_FAILED_SQL, [
        row.draft_id, row.storage_key, retryDelaySeconds(row.attempt_count + 1), 'still_referenced',
      ])
      continue
    }
    if (dryRun) {
      summary.scheduled.expiredDraftFiles += 1
      recordDryRunPlan(summary, row.storage_key, 'readyToDelete')
      summary.storageEstimateIncomplete = true
      continue
    }
    try {
      await storage.deleteObject(row.storage_key, { signal: AbortSignal.any([
        signal, AbortSignal.timeout(OBJECT_DELETE_TIMEOUT_MS),
      ]) })
      await sql.query(DELETE_DRAFT_CLEANUP_ROW_SQL, [row.draft_id, row.storage_key])
      summary.deleted.draftFiles += 1
    } catch {
      summary.failures.r2 += 1
      await sql.query(MARK_DRAFT_CLEANUP_FAILED_SQL, [
        row.draft_id, row.storage_key, retryDelaySeconds(row.attempt_count + 1), 'delete_failed',
      ])
    }
  }
}

async function scanTombstones({ sql, storage, summary, dryRun, signal }) {
  const rows = await sql.query(`SELECT draft_id, last_list_cursor FROM social_audio_cleanup_tombstones
    WHERE expires_at <= clock_timestamp()
    ORDER BY last_scanned_at NULLS FIRST, expires_at LIMIT $1`, [MAX_DRAFTS_PER_RUN])
  summary.moreWorkAvailable ||= rows.length === MAX_DRAFTS_PER_RUN
  summary.checked.drafts += rows.length
  for (const { draft_id: draftId, last_list_cursor: cursor } of rows) {
    if (signal.aborted) break
    try {
      const prefix = `drafts/${draftId}/`
      const page = await storage.listObjectPage(prefix, {
        continuationToken: cursor, maxKeys: PAGE_SIZE, signal,
      })
      summary.moreWorkAvailable ||= page.isTruncated
      let unknownKey = false
      let pageComplete = true
      if (page.objects.length) {
        for (const object of page.objects) {
          if (signal.aborted) {
            pageComplete = false
            break
          }
          if (!isDraftObjectKey(object.key, draftId)) {
            unknownKey = true
            skipped(summary, 'builderUnknown', 'tombstone_contains_unrecognized_key')
            recordDryRunPlan(summary, object.key, 'blocked')
            continue
          }
          if (dryRun) {
            const [queued] = await sql.query(`SELECT EXISTS (SELECT 1 FROM social_audio_cleanup_objects
              WHERE object_key = $1 AND deleted_at IS NULL) AS queued`, [object.key])
            if (queued?.queued) {
              recordDryRunPlan(summary, object.key, 'blocked')
              continue
            }
            summary.scheduled.orphans += 1
            recordDryRunPlan(summary, object.key, 'newlyQueued')
          } else {
            await sql.query(INSERT_ORPHAN_OBJECT_SQL, [object.key, draftId, null, 'draft'])
          }
        }
      }

      if (!pageComplete || signal.aborted) {
        summary.moreWorkAvailable = true
        continue
      }
      if (!dryRun && page.isTruncated) {
        await sql.query(`UPDATE social_audio_cleanup_tombstones
          SET last_scanned_at = clock_timestamp(), last_list_cursor = $2 WHERE draft_id = $1`,
        [draftId, page.continuationToken])
      } else if (!dryRun && unknownKey) {
        await sql.query(`UPDATE social_audio_cleanup_tombstones
          SET last_scanned_at = clock_timestamp(), last_list_cursor = NULL WHERE draft_id = $1`, [draftId])
      } else if (!dryRun && page.objects.length) {
        await sql.query(`UPDATE social_audio_cleanup_tombstones
          SET last_scanned_at = clock_timestamp(), last_list_cursor = NULL WHERE draft_id = $1`, [draftId])
      } else if (!dryRun) {
        const [deleted] = await sql.query(`DELETE FROM social_audio_cleanup_tombstones t
          WHERE t.draft_id = $1 AND NOT EXISTS (
            SELECT 1 FROM social_audio_cleanup_objects q
            WHERE q.draft_id = t.draft_id AND q.category = 'draft' AND q.deleted_at IS NULL
          ) RETURNING t.draft_id`, [draftId])
        if (!deleted) {
          summary.moreWorkAvailable = true
          await sql.query(`UPDATE social_audio_cleanup_tombstones
            SET last_scanned_at = clock_timestamp(), last_list_cursor = NULL WHERE draft_id = $1`, [draftId])
        }
      }
    } catch {
      summary.failures.r2 += 1
      if (!dryRun) {
        await sql.query(`UPDATE social_audio_cleanup_tombstones
          SET last_scanned_at = clock_timestamp() WHERE draft_id = $1`, [draftId])
      }
    }
  }
}

export async function runSocialAudioCleanup({
  sql,
  storage = { getObject, deleteObject, listObjectPage },
  stripe,
  env = process.env,
  dryRun = false,
  logger = console,
  signal: injectedSignal,
} = {}) {
  if (!sql) throw new Error('cleanup_database_unavailable')
  const started = Date.now()
  const summary = emptySummary(dryRun)
  const signal = injectedSignal ?? AbortSignal.timeout(WORK_TIMEOUT_MS)
  const boundedSql = bindSqlDeadline(sql, signal)
  const sessionCache = new Map()
  const livemode = getConfiguredStripeLivemode(env)
  const leaseToken = dryRun ? null : randomUUID()
  const cursors = dryRun ? await selectJob(boundedSql) : await lockJob(boundedSql, leaseToken)

  if (!cursors) {
    skipped(summary, 'active', 'cleanup_job_lease_held')
    summary.durationMs = Date.now() - started
    return summary
  }
  try {
    let draftCursor = cursors.draft_cursor ?? null
    let orderCursor = cursors.order_cursor ?? null
    let draftRetentionCursor = cursors.draft_retention_cursor ?? null
    let orderRetentionCursor = cursors.order_retention_cursor ?? null
    const [staleReservations] = await boundedSql.query(COUNT_STALE_SAVE_RESERVATIONS_SQL)
    summary.staleReservations = Number(staleReservations?.count ?? 0)
    const [expiredDraftLeaseCount] = await boundedSql.query(COUNT_EXPIRED_DRAFT_LEASES_SQL)
    const [expiredSnapshotLeaseCount] = await boundedSql.query(COUNT_EXPIRED_SNAPSHOT_LEASES_SQL)
    summary.checked.leases = Number(expiredDraftLeaseCount?.count ?? 0)
      + Number(expiredSnapshotLeaseCount?.count ?? 0)
    if (!dryRun) {
      const expiredDraftLeases = await boundedSql.query(DELETE_EXPIRED_LEASES_SQL, [MAX_DRAFTS_PER_RUN])
      const expiredSnapshotLeases = await boundedSql.query(DELETE_EXPIRED_SNAPSHOT_LEASES_SQL, [MAX_DRAFTS_PER_RUN])
      summary.moreWorkAvailable ||= expiredDraftLeases.length === MAX_DRAFTS_PER_RUN
        || expiredSnapshotLeases.length === MAX_DRAFTS_PER_RUN
      summary.staleReservationsRecovered = await recoverStaleSocialAudioDraftSaves({
        sql: boundedSql, limit: MAX_DRAFTS_PER_RUN,
      })
    }

    draftRetentionCursor = await processDraftRetention({
      sql: boundedSql, storage, stripe, expectedLivemode: livemode, summary, dryRun, signal,
      sessionCache, logger, cursor: draftRetentionCursor,
    })
    if (!dryRun) await updateCursor({
      sql, token: leaseToken, draftCursor, orderCursor, draftRetentionCursor, orderRetentionCursor,
    })
    orderRetentionCursor = await scheduleExpiredPaidSnapshots({
      sql: boundedSql, summary, dryRun, signal, cursor: orderRetentionCursor,
    })
    if (!dryRun) await updateCursor({
      sql, token: leaseToken, draftCursor, orderCursor, draftRetentionCursor, orderRetentionCursor,
    })
    if (!dryRun) {
      await processExistingDraftQueue({ sql: boundedSql, storage, summary, signal })
      await cleanupDueObjects({ sql: boundedSql, storage, stripe, expectedLivemode: livemode, summary, signal, sessionCache, logger })
    } else {
      await processExistingDraftQueue({ sql: boundedSql, storage, summary, signal, dryRun: true })
      await cleanupDueObjects({ sql: boundedSql, storage, stripe, expectedLivemode: livemode, summary, signal, sessionCache, logger, dryRun: true })
    }

    for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_PREFIX && !signal.aborted; pageIndex += 1) {
      const page = await scanDraftObjects({
        sql, storage, prefix: 'drafts/', cursor: draftCursor, dryRun, summary, signal, logger,
      })
      draftCursor = page.cursor
      summary.moreWorkAvailable ||= page.more
      if (!dryRun) await updateCursor({
        sql, token: leaseToken, draftCursor, orderCursor,
        draftRetentionCursor, orderRetentionCursor,
      })
      if (!page.more) break
    }
    for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_PREFIX && !signal.aborted; pageIndex += 1) {
      const page = await scanOrderObjects({
        sql, storage, stripe, expectedLivemode: livemode, prefix: 'orders/',
        cursor: orderCursor, dryRun, summary, signal, sessionCache, logger,
      })
      orderCursor = page.cursor
      summary.moreWorkAvailable ||= page.more
      if (!dryRun) await updateCursor({
        sql, token: leaseToken, draftCursor, orderCursor,
        draftRetentionCursor, orderRetentionCursor,
      })
      if (!page.more) break
    }

    await scanTombstones({ sql: boundedSql, storage, summary, dryRun, signal })
    if (!dryRun) {
      await finalizeCompletedDraftPurges(boundedSql, summary)
      await updateCursor({
        sql, token: leaseToken, draftCursor, orderCursor,
        draftRetentionCursor, orderRetentionCursor,
      })
    } else {
      summary.moreWorkAvailable ||= Boolean(draftCursor || orderCursor)
    }
  } finally {
    if (!dryRun && leaseToken) {
      try {
        await sql.query(RELEASE_JOB_SQL, [leaseToken], {
          fetchOptions: { signal: AbortSignal.timeout(3_000) },
        })
      } catch {
        logger.error(JSON.stringify({ event: 'social_audio_cleanup', error: 'job_lease_release_failed' }))
      }
    }
    summary.durationMs = Date.now() - started
  }

  return summary
}

export async function enqueuePaidSocialAudioDraftCleanup({ sql, storage, orderId, stripe, env = process.env, logger = console }) {
  const signal = AbortSignal.timeout(8_000)
  const boundedSql = bindSqlDeadline(sql, signal)
  const [order] = await boundedSql.query(`SELECT o.id, o.draft_id, o.status, o.package_code, o.paid_at,
      o.snapshot_key, o.snapshot_sha256, o.snapshot_size, o.snapshot_content_type,
      d.status AS draft_status,
      d.storage_key, d.updated_at, b.slug AS builder_slug, s.previous_storage_key,
      s.pending_storage_key, s.pending_operation_id, s.pending_until,
      s.cleanup_operation_id, s.cleanup_until, s.cleanup_started_at, s.cleanup_completed_at,
      s.cleanup_check_after
    FROM orders o JOIN drafts d ON d.id = o.draft_id JOIN builders b ON b.id = d.builder_id
      LEFT JOIN social_audio_draft_storage s ON s.draft_id = d.id
    WHERE o.id = $1`, [orderId])
  if (!order || order.builder_slug !== 'social-audio' || order.package_code !== 'social-audio'
    || order.status !== 'paid') {
    logPaidDraftCleanup(logger, { status: 'skipped', reason: 'order_not_eligible', claimed: false })
    return false
  }
  const orders = await getOrdersForDraft(boundedSql, order.draft_id)
  const stripeClient = typeof stripe === 'function' ? stripe() : stripe
  const expectedLivemode = getConfiguredStripeLivemode(env)
  const summary = emptySummary(false)
  const sessionCache = new Map()
  const validation = await validateDraftOrderHistory({
    sql: boundedSql, orders, storage, stripe: stripeClient,
    expectedLivemode, summary, signal, sessionCache, logger,
  })
  if (validation.state !== 'safe' || !validation.isPaid) {
    logPaidDraftCleanup(logger, { status: 'skipped',
      reason: validation.state === 'safe' ? 'no_paid_order' : validation.state, claimed: false })
    return false
  }
  const draft = await getDraftForCleanup(boundedSql, order.draft_id)
  const claimed = await claimDraftCleanup({
    sql: boundedSql, draft, orders, reason: 'paid_draft', deleteDraftRow: false,
    snapshotReason: null,
  })
  if (!claimed) {
    logPaidDraftCleanup(logger, { status: 'skipped', reason: 'claim_unavailable', claimed: false })
    return false
  }
  try {
    await cleanupDueObjects({
      sql: boundedSql, storage, stripe: stripeClient, expectedLivemode,
      summary, signal, sessionCache: new Map(), logger, draftId: order.draft_id,
    })
    const result = await finishDraftCleanup({
      sql: boundedSql, draftId: order.draft_id,
      operationId: claimed.operationId, deleteDraftRow: false,
    })
    const failed = Object.values(summary.failures).some(Boolean)
    const reasons = Object.keys(summary.skippedReasons)
    logPaidDraftCleanup(logger, {
      status: result.draftCleanupCompleted ? 'completed' : failed ? 'failed' : 'deferred',
      claimed: true, completed: result.draftCleanupCompleted,
      claimedDraftFiles: claimed.draftKeyCount, deletedDraftFiles: summary.deleted.draftFiles,
      ...(reasons.length ? { reasons } : {}),
      ...(failed ? { failures: summary.failures } : {}),
      ...(failed && !result.draftCleanupCompleted ? { retry: 'pending' } : {}),
    })
  } catch {
    logPaidDraftCleanup(logger, { status: 'failed', reason: 'processing_exception', claimed: true,
      completed: false, claimedDraftFiles: claimed.draftKeyCount, deletedDraftFiles: summary.deleted.draftFiles })
  }
  return true
}
