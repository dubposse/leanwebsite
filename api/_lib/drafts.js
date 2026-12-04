import { randomUUID } from 'node:crypto'
import { BUILDER_SLUGS, defaultGenerators, renderWebsite, validateBuilderData } from './generators.js'
import { HttpError } from './http.js'
import { deleteObject, draftObjectKey, getObject, MAX_OBJECT_SIZE_BYTES, putObject } from './storage.js'
import { generateAccessToken, isWellFormedToken, verifyToken } from './tokens.js'

// Server-side interface for drafts. The working copy of a draft is ONE object in the private bucket: the
// builder data after server-side validation (JSON). The website HTML is always generated from it on the server.

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export const DRAFT_CONTENT_FILE = 'content'
export const DRAFT_CONTENT_TYPES = Object.freeze(['application/zip', 'application/json'])
const CLEANUP_BATCH_SIZE = 3
const CLEANUP_DELETE_TIMEOUT_MS = 2_000
const CLEANUP_TOTAL_TIMEOUT_MS = 8_000

const SELECT_DRAFT_SQL = `SELECT d.id, d.status, d.storage_key, d.updated_at, d.access_token_hash,
    b.slug AS builder_slug, b.name AS builder_name, b.active AS builder_active
  FROM drafts d JOIN builders b ON b.id = d.builder_id
  WHERE d.id = $1`

const CREATE_DRAFT_SQL = `INSERT INTO drafts (builder_id, access_token_hash)
  SELECT id, $2 FROM builders WHERE slug = $1 AND active RETURNING id`

const SAVE_CONTENT_SQL = `UPDATE drafts SET storage_key = $2 WHERE id = $1 AND status = 'draft' RETURNING id`

const INIT_SOCIAL_AUDIO_STORAGE_SQL = `/* social-audio-draft-state-init */
  INSERT INTO social_audio_draft_storage (draft_id)
  SELECT d.id FROM drafts d JOIN builders b ON b.id = d.builder_id
  WHERE d.id = $1 AND b.slug = 'social-audio' AND d.status = 'draft'
  ON CONFLICT (draft_id) DO NOTHING RETURNING draft_id`

const ENSURE_SOCIAL_AUDIO_STORAGE_SQL = `/* social-audio-draft-state-ensure */
  INSERT INTO social_audio_draft_storage (draft_id)
  SELECT d.id FROM drafts d JOIN builders b ON b.id = d.builder_id
  WHERE d.id = $1 AND b.slug = 'social-audio'
  ON CONFLICT (draft_id) DO NOTHING RETURNING draft_id`

// Every operation needing both rows materializes draft_guard before state_guard.
const RECOVER_STALE_SOCIAL_AUDIO_SAVE_SQL = `/* social-audio-draft-recover-stale */
  WITH draft_guard AS MATERIALIZED (
    SELECT d.id FROM drafts d JOIN builders b ON b.id = d.builder_id
    WHERE d.id = $1 AND b.slug = 'social-audio'
    FOR UPDATE OF d
  ), state_guard AS MATERIALIZED (
    SELECT s.draft_id, s.pending_storage_key, s.pending_operation_id
    FROM social_audio_draft_storage s JOIN draft_guard d ON d.id = s.draft_id
    WHERE s.pending_until <= clock_timestamp()
    FOR UPDATE OF s
  ), cleared AS (
    UPDATE social_audio_draft_storage s SET pending_storage_key = NULL,
      pending_expected_storage_key = NULL, pending_operation_id = NULL, pending_until = NULL
    FROM state_guard g WHERE s.draft_id = g.draft_id
      AND s.pending_operation_id = g.pending_operation_id
    RETURNING s.draft_id, g.pending_storage_key
  )
  -- Grace period mitigates late PUTs; it cannot prove that R2 stopped server-side work.
  INSERT INTO social_audio_draft_cleanup (draft_id, storage_key, eligible_after)
    SELECT draft_id, pending_storage_key, clock_timestamp() + interval '24 hours' FROM cleared
  ON CONFLICT (draft_id, storage_key) DO UPDATE
    SET eligible_after = GREATEST(social_audio_draft_cleanup.eligible_after, EXCLUDED.eligible_after)
  RETURNING storage_key`

const RESERVE_SOCIAL_AUDIO_SAVE_SQL = `/* social-audio-draft-save-reserve */
  WITH draft_guard AS MATERIALIZED (
    SELECT d.id, d.storage_key FROM drafts d JOIN builders b ON b.id = d.builder_id
    WHERE d.id = $1 AND d.status = 'draft' AND b.slug = 'social-audio'
    FOR UPDATE OF d
  ), state_guard AS MATERIALIZED (
    SELECT s.draft_id, s.pending_operation_id FROM social_audio_draft_storage s
    JOIN draft_guard d ON d.id = s.draft_id
    FOR UPDATE OF s
  )
  UPDATE social_audio_draft_storage s SET pending_storage_key = $2,
      pending_expected_storage_key = d.storage_key,
      pending_operation_id = $3, pending_until = clock_timestamp() + interval '2 minutes'
  FROM draft_guard d JOIN state_guard g ON g.draft_id = d.id
  WHERE s.draft_id = d.id AND g.pending_operation_id IS NULL
    AND s.cleanup_started_at IS NULL AND s.cleanup_completed_at IS NULL
    AND d.storage_key IS NOT DISTINCT FROM $4
  RETURNING s.draft_id`

const COMMIT_SOCIAL_AUDIO_SAVE_SQL = `/* social-audio-draft-save-commit */
  WITH draft_guard AS MATERIALIZED (
    SELECT d.id, d.storage_key AS old_current FROM drafts d
    JOIN builders b ON b.id = d.builder_id
    WHERE d.id = $1 AND b.slug = 'social-audio' AND d.status = 'draft'
    FOR UPDATE OF d
  ), state_guard AS MATERIALIZED (
    SELECT s.draft_id, s.previous_storage_key, s.pending_expected_storage_key
    FROM social_audio_draft_storage s JOIN draft_guard d ON d.id = s.draft_id
    WHERE s.pending_storage_key = $2 AND s.pending_operation_id = $3
      AND s.pending_until > clock_timestamp()
      AND s.cleanup_started_at IS NULL AND s.cleanup_completed_at IS NULL
      AND s.pending_expected_storage_key IS NOT DISTINCT FROM d.old_current
    FOR UPDATE OF s
  ), moved AS (
    UPDATE drafts d SET storage_key = $2
    FROM draft_guard g JOIN state_guard s ON s.draft_id = g.id
    WHERE d.id = g.id AND d.status = 'draft'
      AND d.storage_key IS NOT DISTINCT FROM s.pending_expected_storage_key
    RETURNING d.id, g.old_current, s.previous_storage_key AS old_previous
  ), rotated AS (
    UPDATE social_audio_draft_storage s SET previous_storage_key = e.old_current,
      pending_storage_key = NULL, pending_expected_storage_key = NULL,
      pending_operation_id = NULL, pending_until = NULL
    FROM moved e WHERE s.draft_id = e.id
    RETURNING s.draft_id, e.old_previous
  ), queued AS (
    INSERT INTO social_audio_draft_cleanup (draft_id, storage_key, eligible_after)
    SELECT draft_id, old_previous, clock_timestamp() FROM rotated
    WHERE old_previous IS NOT NULL AND old_previous IS DISTINCT FROM $2
    ON CONFLICT (draft_id, storage_key) DO UPDATE
      SET eligible_after = LEAST(social_audio_draft_cleanup.eligible_after, EXCLUDED.eligible_after)
    RETURNING draft_id
  )
  SELECT id FROM moved`

const ABANDON_SOCIAL_AUDIO_SAVE_SQL = `/* social-audio-draft-save-abandon */
  WITH draft_guard AS MATERIALIZED (
    SELECT d.id, d.storage_key FROM drafts d JOIN builders b ON b.id = d.builder_id
    WHERE d.id = $1 AND b.slug = 'social-audio'
    FOR UPDATE OF d
  ), state_guard AS MATERIALIZED (
    SELECT s.draft_id, s.pending_storage_key, s.pending_operation_id
    FROM social_audio_draft_storage s JOIN draft_guard d ON d.id = s.draft_id
    FOR UPDATE OF s
  ),
  abandoned AS MATERIALIZED (
    UPDATE social_audio_draft_storage SET pending_storage_key = NULL,
      pending_expected_storage_key = NULL, pending_operation_id = NULL, pending_until = NULL
    FROM state_guard g WHERE social_audio_draft_storage.draft_id = g.draft_id
      AND g.pending_storage_key = $2 AND g.pending_operation_id = $3
    RETURNING social_audio_draft_storage.draft_id
  ), candidate AS MATERIALIZED (
    SELECT d.id AS draft_id, $2::text AS storage_key,
        clock_timestamp() + interval '24 hours' AS eligible_after
    FROM draft_guard d JOIN state_guard s ON s.draft_id = d.id
    WHERE d.storage_key IS DISTINCT FROM $2
      AND NOT EXISTS (
        SELECT 1 FROM social_audio_draft_storage s
        WHERE s.draft_id = d.id AND s.previous_storage_key = $2
      )
      AND NOT EXISTS (
        SELECT 1 FROM social_audio_draft_storage other
        WHERE other.draft_id = d.id AND other.pending_storage_key = $2
          AND other.pending_operation_id IS DISTINCT FROM $3
      )
  )
  INSERT INTO social_audio_draft_cleanup (draft_id, storage_key, eligible_after)
  SELECT draft_id, storage_key, eligible_after FROM candidate
  ON CONFLICT (draft_id, storage_key) DO UPDATE
    SET eligible_after = GREATEST(social_audio_draft_cleanup.eligible_after, EXCLUDED.eligible_after)
  RETURNING storage_key`

const SELECT_SOCIAL_AUDIO_CLEANUP_SQL = `/* social-audio-draft-cleanup-select */
  SELECT c.storage_key FROM social_audio_draft_cleanup c
    JOIN drafts d ON d.id = c.draft_id
    JOIN social_audio_draft_storage s ON s.draft_id = c.draft_id
  WHERE c.draft_id = $1 AND c.storage_key IS DISTINCT FROM d.storage_key
    AND c.storage_key IS DISTINCT FROM s.previous_storage_key
    AND c.storage_key IS DISTINCT FROM s.pending_storage_key
    AND c.eligible_after <= clock_timestamp()
    AND NOT EXISTS (
      SELECT 1 FROM social_audio_draft_read_leases l
      WHERE l.draft_id = c.draft_id AND l.storage_key = c.storage_key
        AND l.lease_until > clock_timestamp()
    )
  ORDER BY c.created_at LIMIT $2`

const DELETE_SOCIAL_AUDIO_CLEANUP_SQL = `/* social-audio-draft-cleanup-delete */
  DELETE FROM social_audio_draft_cleanup c
  USING drafts d, social_audio_draft_storage s
  WHERE c.draft_id = $1 AND c.storage_key = $2 AND d.id = c.draft_id
    AND s.draft_id = c.draft_id AND c.storage_key IS DISTINCT FROM d.storage_key
    AND c.storage_key IS DISTINCT FROM s.previous_storage_key
  AND c.storage_key IS DISTINCT FROM s.pending_storage_key
  AND c.eligible_after <= clock_timestamp()
    AND NOT EXISTS (
      SELECT 1 FROM social_audio_draft_read_leases l
      WHERE l.draft_id = c.draft_id AND l.storage_key = c.storage_key
        AND l.lease_until > clock_timestamp()
    )
  RETURNING c.storage_key`

const CLAIM_SOCIAL_AUDIO_READ_SQL = `/* social-audio-draft-read-claim */
  WITH draft_guard AS MATERIALIZED (
    SELECT d.id, d.storage_key FROM drafts d JOIN builders b ON b.id = d.builder_id
    WHERE d.id = $1 AND b.slug = 'social-audio'
    FOR UPDATE OF d
  ), state_guard AS MATERIALIZED (
    SELECT s.draft_id, s.pending_operation_id, s.cleanup_started_at, s.cleanup_completed_at
    FROM social_audio_draft_storage s
    JOIN draft_guard d ON d.id = s.draft_id
    FOR UPDATE OF s
  ), claimed AS (
    INSERT INTO social_audio_draft_read_leases (lease_id, draft_id, storage_key, lease_until)
    SELECT $2, d.id, d.storage_key, clock_timestamp() + interval '2 minutes'
    FROM draft_guard d JOIN state_guard s ON s.draft_id = d.id
    WHERE s.pending_operation_id IS NULL AND s.cleanup_started_at IS NULL
      AND s.cleanup_completed_at IS NULL AND d.storage_key IS NOT NULL
    RETURNING storage_key
  )
  SELECT CASE
      WHEN s.cleanup_completed_at IS NOT NULL THEN 'cleaned'
      WHEN s.cleanup_started_at IS NOT NULL THEN 'cleaning'
      WHEN s.pending_operation_id IS NOT NULL THEN 'saving'
      WHEN d.storage_key IS NULL THEN 'empty'
      WHEN c.storage_key IS NOT NULL THEN 'leased'
      ELSE 'unavailable'
    END AS read_state,
    c.storage_key
  FROM draft_guard d JOIN state_guard s ON s.draft_id = d.id
  LEFT JOIN claimed c ON true`

const RELEASE_SOCIAL_AUDIO_READ_SQL = `/* social-audio-draft-read-release */
  DELETE FROM social_audio_draft_read_leases WHERE lease_id = $1 RETURNING draft_id`

// Unknown draft and wrong token are indistinguishable to the caller.
export async function loadAuthorizedDraft(sql, { draftId, draftToken }) {
  const [draft] = await sql.query(SELECT_DRAFT_SQL, [draftId])

  if (!draft || !verifyToken(draftToken, draft.access_token_hash)) {
    throw new HttpError(404, 'Draft not found')
  }

  return draft
}

// The stored key must be this draft's own content key; a manipulated row can never point at foreign objects.
export function draftContentKeyOf(draft) {
  const legacyKey = draftObjectKey(draft.id, DRAFT_CONTENT_FILE)
  const versionedKey = new RegExp(
    `^${legacyKey}-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
    'i',
  )

  return draft.storage_key === legacyKey || versionedKey.test(draft.storage_key ?? '') ? draft.storage_key : null
}

async function flushSocialAudioDraftCleanup({ sql, remove, draftId }) {
  const deadline = Date.now() + CLEANUP_TOTAL_TIMEOUT_MS
  const totalSignal = AbortSignal.timeout(CLEANUP_TOTAL_TIMEOUT_MS)
  let candidates
  try {
    candidates = await sql.query(SELECT_SOCIAL_AUDIO_CLEANUP_SQL, [draftId, CLEANUP_BATCH_SIZE], {
      fetchOptions: { signal: totalSignal },
    })
  } catch {
    return
  }

  for (const { storage_key: key } of candidates.slice(0, CLEANUP_BATCH_SIZE)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0 || totalSignal.aborted) break

    const deleteSignal = AbortSignal.any([
      totalSignal,
      AbortSignal.timeout(Math.min(CLEANUP_DELETE_TIMEOUT_MS, remaining)),
    ])
    try {
      await remove(key, { signal: deleteSignal })
      await sql.query(DELETE_SOCIAL_AUDIO_CLEANUP_SQL, [draftId, key], {
        fetchOptions: { signal: totalSignal },
      })
    } catch {
      // The durable cleanup row is retried by a later Social Audio save or read.
      if (totalSignal.aborted) break
    }
  }
}

async function abandonSocialAudioSave({ sql, remove, draftId, key, operationId }) {
  try {
    await sql.query(ABANDON_SOCIAL_AUDIO_SAVE_SQL, [draftId, key, operationId])
  } catch {
    return
  }
  await flushSocialAudioDraftCleanup({ sql, remove, draftId })
}

async function saveSocialAudioDraftContent({ sql, put, remove, draft, body, contentType }) {
  await sql.query(INIT_SOCIAL_AUDIO_STORAGE_SQL, [draft.id])
  await sql.query(RECOVER_STALE_SOCIAL_AUDIO_SAVE_SQL, [draft.id])

  const key = draftObjectKey(draft.id, `${DRAFT_CONTENT_FILE}-${randomUUID()}`)
  const operationId = randomUUID()
  const [reserved] = await sql.query(RESERVE_SOCIAL_AUDIO_SAVE_SQL, [
    draft.id, key, operationId, draft.storage_key ?? null,
  ])

  if (!reserved) throw new HttpError(409, 'Another Social Audio save is already in progress')

  try {
    await put(key, body, { contentType, overwrite: false, signal: AbortSignal.timeout(30000) })
  } catch (error) {
    await abandonSocialAudioSave({ sql, remove, draftId: draft.id, key, operationId })
    throw error
  }

  let committed
  try {
    committed = await sql.query(COMMIT_SOCIAL_AUDIO_SAVE_SQL, [draft.id, key, operationId])
  } catch (error) {
    // Keep the reservation: a later save can safely queue this candidate after its lease expires.
    throw error
  }

  if (committed.length === 0) {
    await abandonSocialAudioSave({ sql, remove, draftId: draft.id, key, operationId })
    throw new HttpError(409, 'This draft is locked')
  }

  await flushSocialAudioDraftCleanup({ sql, remove, draftId: draft.id })
  return { key }
}

const SELECT_STALE_SOCIAL_AUDIO_DRAFTS_SQL = `/* social-audio-draft-stale-list */
  SELECT s.draft_id FROM social_audio_draft_storage s
  JOIN drafts d ON d.id = s.draft_id JOIN builders b ON b.id = d.builder_id
  WHERE b.slug = 'social-audio' AND s.pending_until <= clock_timestamp()
  ORDER BY s.pending_until LIMIT $1`

export async function recoverStaleSocialAudioDraftSaves({ sql, limit = 100 }) {
  const rows = await sql.query(SELECT_STALE_SOCIAL_AUDIO_DRAFTS_SQL, [limit])
  for (const { draft_id: draftId } of rows) {
    await sql.query(RECOVER_STALE_SOCIAL_AUDIO_SAVE_SQL, [draftId])
  }
  return rows.length
}

/** Reads the current Social Audio object under a short lease so rotation cannot delete it mid-read. */
export async function getDraftContentObject({ sql, get = getObject, remove = deleteObject, draft }) {
  const key = draftContentKeyOf(draft)
  if (draft.builder_slug !== 'social-audio') return key ? get(key) : null
  if (draft.storage_key && !key) throw new HttpError(500, 'Saved draft content is unavailable')

  await sql.query(ENSURE_SOCIAL_AUDIO_STORAGE_SQL, [draft.id])
  await sql.query(RECOVER_STALE_SOCIAL_AUDIO_SAVE_SQL, [draft.id])

  const leaseId = randomUUID()
  const [lease] = await sql.query(CLAIM_SOCIAL_AUDIO_READ_SQL, [draft.id, leaseId])
  if (!lease) throw new HttpError(500, 'Social Audio draft state is unavailable')
  if (lease.read_state === 'saving') throw new HttpError(409, 'A draft save is in progress')
  if (lease.read_state === 'cleaning') throw new HttpError(409, 'This draft is being cleaned up')
  if (lease.read_state === 'cleaned') throw new HttpError(410, 'Draft content has been cleaned up')
  if (lease.read_state === 'empty') return null
  if (lease.read_state !== 'leased' || !lease.storage_key) {
    throw new HttpError(500, 'Social Audio draft state is unavailable')
  }

  try {
    const leasedKey = draftContentKeyOf({ id: draft.id, storage_key: lease.storage_key })
    if (!leasedKey) throw new HttpError(500, 'Saved draft content is unavailable')
    const object = await get(leasedKey, { signal: AbortSignal.timeout(30000) })
    if (!object) throw new HttpError(500, 'Saved draft content is unavailable')
    return object
  } finally {
    try {
      await sql.query(RELEASE_SOCIAL_AUDIO_READ_SQL, [leaseId])
    } catch {
      console.error('social audio draft read lease release failed')
    } finally {
      await flushSocialAudioDraftCleanup({ sql, remove, draftId: draft.id })
    }
  }
}

/**
 * Stores the working copy of a draft. A draft that is locked (paid) can no longer be changed.
 * The key is generated here from the draft id; no client-supplied path is used.
 */
export async function saveDraftContent({ sql, put = putObject, remove = deleteObject, draftId, draftToken, body, contentType }) {
  if (typeof draftId !== 'string' || !UUID_PATTERN.test(draftId)) throw new HttpError(400, 'Invalid draft reference')
  if (!isWellFormedToken(draftToken)) throw new HttpError(400, 'Invalid draft token')
  if (!DRAFT_CONTENT_TYPES.includes(contentType)) throw new HttpError(415, 'Unsupported content type')
  if (!Buffer.isBuffer(body) || body.byteLength === 0) throw new HttpError(400, 'Draft content must not be empty')
  if (body.byteLength > MAX_OBJECT_SIZE_BYTES) throw new HttpError(413, 'Draft content is too large')

  const draft = await loadAuthorizedDraft(sql, { draftId: draftId.toLowerCase(), draftToken })

  if (draft.status !== 'draft') throw new HttpError(409, 'This draft is locked')

  if (draft.builder_slug === 'social-audio') {
    return saveSocialAudioDraftContent({ sql, put, remove, draft, body, contentType })
  }

  const key = draftObjectKey(draft.id, `${DRAFT_CONTENT_FILE}-${randomUUID()}`)
  await put(key, body, { contentType, overwrite: false })

  // The immutable object is published by one conditional database update. A lock and a save therefore
  // serialize on the draft row; whichever wins defines the visible state without changing old snapshots.
  const saved = await sql.query(SAVE_CONTENT_SQL, [draft.id, key])

  if (saved.length === 0) throw new HttpError(409, 'This draft is locked')

  return { key }
}

/** Creates an empty draft. The token is returned once; only its hash is stored. */
export async function createDraft({ sql, builderSlug }) {
  if (typeof builderSlug !== 'string' || !BUILDER_SLUGS.includes(builderSlug)) throw new HttpError(400, 'Invalid builder')

  const { token, hash } = generateAccessToken()
  const [created] = await sql.query(CREATE_DRAFT_SQL, [builderSlug, hash])

  if (!created) throw new HttpError(404, 'Builder not found')

  return { draftId: created.id, draftToken: token }
}

/**
 * Validates the builder data with the builder's own validator, proves that a complete website can be generated
 * from it, and only then stores the normalized data. Nothing the browser sends is stored unvalidated.
 */
export async function saveDraft({
  sql,
  put = putObject,
  remove = deleteObject,
  generators = defaultGenerators,
  draftId,
  draftToken,
  builderSlug,
  data,
}) {
  if (typeof draftId !== 'string' || !UUID_PATTERN.test(draftId)) throw new HttpError(400, 'Invalid draft reference')
  if (!isWellFormedToken(draftToken)) throw new HttpError(400, 'Invalid draft token')

  const draft = await loadAuthorizedDraft(sql, { draftId: draftId.toLowerCase(), draftToken })

  if (draft.status !== 'draft') throw new HttpError(409, 'This draft is locked')
  if (!draft.builder_active) throw new HttpError(409, 'This builder is currently not available')
  if (draft.builder_slug !== builderSlug) throw new HttpError(400, 'Builder does not match the draft')

  const { json } = validateBuilderData(generators, draft.builder_slug, data)

  // Generation must succeed before anything is stored, so a saved draft is always purchasable content.
  renderWebsite(generators, draft.builder_slug, json, 2000)

  await saveDraftContent({ sql, put, remove, draftId: draft.id, draftToken, body: json, contentType: 'application/json' })

  return { updatedAt: new Date().toISOString() }
}

/** Returns the stored builder data for the owner. No storage keys or internal columns leave this function. */
export async function loadDraft({ sql, get = getObject, remove = deleteObject, draftId, draftToken }) {
  if (typeof draftId !== 'string' || !UUID_PATTERN.test(draftId)) throw new HttpError(400, 'Invalid draft reference')
  if (!isWellFormedToken(draftToken)) throw new HttpError(400, 'Invalid draft token')

  const draft = await loadAuthorizedDraft(sql, { draftId: draftId.toLowerCase(), draftToken })
  const key = draftContentKeyOf(draft)
  if (draft.builder_slug === 'social-audio' && draft.storage_key && !key) {
    throw new HttpError(500, 'Saved draft content is unavailable')
  }
  const object = await getDraftContentObject({ sql, get, remove, draft })

  if (object && object.contentType !== 'application/json') {
    throw new HttpError(500, 'Saved draft content is unavailable')
  }

  return {
    draftId: draft.id,
    builder: draft.builder_slug,
    status: draft.status,
    updatedAt: draft.updated_at ? new Date(draft.updated_at).toISOString() : null,
    data: object ? JSON.parse(object.body.toString('utf8')) : null,
  }
}
