import { createHash, randomUUID } from 'node:crypto'
import { getObject, putObject, socialAudioLicenseKey } from './storage.js'
import { createSocialAudioLicenseCandidate } from './social-audio-license-issue.js'
import { SocialAudioLicensePdfError } from './social-audio-license-pdf.js'
import { describeLicenseFailure, withLicenseStep } from './social-audio-license-diagnostics.js'

const CLAIM = `UPDATE social_audio_licenses l SET status = 'processing',
    processing_id = $2, processing_until = clock_timestamp() + interval '2 minutes',
    attempt_count = attempt_count + 1, last_attempt_at = clock_timestamp(), error_code = NULL
  FROM orders o
  WHERE l.order_id = $1 AND o.id = l.order_id AND o.status = 'paid'
    AND o.package_code = 'social-audio' AND clock_timestamp() < o.paid_at + interval '24 hours'
    AND l.attempt_count < 10
    AND (l.status IN ('pending', 'retryable_error')
      OR (l.status = 'processing' AND l.processing_until <= clock_timestamp()))
    AND (l.last_attempt_at IS NULL OR l.last_attempt_at <= clock_timestamp() - interval '30 seconds')
  RETURNING l.*, o.status AS order_status, o.package_code, o.paid_at,
    o.stripe_checkout_session_id, o.amount_cents, o.currency`
const RESERVE = `UPDATE social_audio_licenses SET pdf_sha256 = $3, pdf_size = $4
  WHERE order_id = $1 AND status = 'processing' AND processing_id = $2
    AND (pdf_sha256 IS NULL OR (pdf_sha256 = $3 AND pdf_size = $4))
  RETURNING order_id`
const COMPLETE = `UPDATE social_audio_licenses l SET status = 'ready', generated_at = clock_timestamp(),
    processing_id = NULL, processing_until = NULL
  FROM orders o WHERE l.order_id = $1 AND l.status = 'processing' AND l.processing_id = $2
    AND o.id = l.order_id AND o.status = 'paid' AND o.package_code = 'social-audio'
    AND l.pdf_sha256 = $3 AND l.pdf_size = $4
  RETURNING l.order_id`
const FAIL = `UPDATE social_audio_licenses SET status = $3, error_code = $4,
    processing_id = NULL, processing_until = NULL
  WHERE order_id = $1 AND status = 'processing' AND processing_id = $2 RETURNING order_id`
const EXHAUSTED = `UPDATE social_audio_licenses l SET status = 'needs_review',
    error_code = 'attempt_limit_reached', processing_id = NULL, processing_until = NULL
  FROM orders o WHERE l.order_id = $1 AND o.id = l.order_id AND o.status = 'paid'
    AND o.package_code = 'social-audio' AND clock_timestamp() < o.paid_at + interval '24 hours'
    AND l.attempt_count >= 10
    AND l.status = 'processing' AND l.processing_until <= clock_timestamp()
  RETURNING l.order_id`
const SELECT_STATUS = `SELECT CASE
    WHEN status IN ('pending', 'retryable_error') AND attempt_count >= 10 THEN 'needs_review'
    ELSE status END AS status, error_code
  FROM social_audio_licenses WHERE order_id = $1`

function describePdf(object) {
  if (!object || object.contentType !== 'application/pdf' || !object.body) return null
  const body = Buffer.from(object.body)
  if (body.length === 0 || body.length > 52428800 || body.subarray(0, 5).toString('ascii') !== '%PDF-') return null
  return { body, size: body.length, sha256: createHash('sha256').update(body).digest('hex') }
}

/**
 * Claims one persisted lease. The caller must pass an authorized order ID or a verified webhook order ID.
 * The expected hash is persisted before writing R2, so a crash after a successful write is recoverable.
 */
export async function issueSocialAudioLicense({
  sql, stripe, orderId, storage = { getObject, putObject }, createCandidate = createSocialAudioLicenseCandidate,
  signal = AbortSignal.timeout(20000),
}) {
  const query = (statement, args, querySignal = signal) =>
    sql.query(statement, args, { fetchOptions: { signal: querySignal } })
  signal.throwIfAborted()
  const processingId = randomUUID()
  const [claimed] = await query(CLAIM, [orderId, processingId])
  if (!claimed) {
    await query(EXHAUSTED, [orderId])
    const [existing] = await query(SELECT_STATUS, [orderId])
    return { status: existing?.status ?? 'not_available' }
  }
  const license = claimed
  const order = {
    id: claimed.order_id, status: claimed.order_status, package_code: claimed.package_code,
    paid_at: claimed.paid_at, stripe_checkout_session_id: claimed.stripe_checkout_session_id,
    amount_cents: claimed.amount_cents, currency: claimed.currency,
  }
  const key = socialAudioLicenseKey(orderId)
  try {
    signal.throwIfAborted()
    let existing = await withLicenseStep('r2_read', () => storage.getObject(key, { signal }))
    signal.throwIfAborted()
    if (existing) {
      const actual = describePdf(existing)
      if (!actual || !license.pdf_sha256 || actual.sha256 !== license.pdf_sha256 || actual.size !== license.pdf_size) {
        throw new SocialAudioLicensePdfError('stored_pdf_unverified')
      }
    } else {
      const candidate = describePdf({
        body: await createCandidate({ stripe: typeof stripe === 'function' ? stripe() : stripe, order, license }),
        contentType: 'application/pdf',
      })
      signal.throwIfAborted()
      if (!candidate) throw new SocialAudioLicensePdfError('pdf_invalid')
      const reserved = await withLicenseStep('db_reserve', () =>
        query(RESERVE, [orderId, processingId, candidate.sha256, candidate.size]))
      if (!reserved.length) throw new SocialAudioLicensePdfError('pdf_reservation_failed')
      try {
        await withLicenseStep('r2_write', () =>
          storage.putObject(key, candidate.body, { contentType: 'application/pdf', overwrite: false, signal }))
      } catch (error) {
        if (error?.code !== 'OBJECT_EXISTS') throw error
      }
      signal.throwIfAborted()
      existing = await withLicenseStep('r2_verify', () => storage.getObject(key, { signal }))
      signal.throwIfAborted()
      const actual = describePdf(existing)
      if (!actual || actual.sha256 !== candidate.sha256 || actual.size !== candidate.size) {
        throw new SocialAudioLicensePdfError('stored_pdf_unverified')
      }
      license.pdf_sha256 = candidate.sha256
      license.pdf_size = candidate.size
    }

    signal.throwIfAborted()
    const completed = await withLicenseStep('db_complete', () =>
      query(COMPLETE, [orderId, processingId, license.pdf_sha256, license.pdf_size]))
    return { status: completed.length ? 'ready' : 'processing' }
  } catch (error) {
    const permanent = error instanceof SocialAudioLicensePdfError || claimed.attempt_count >= 10
    const code = error instanceof SocialAudioLicensePdfError ? error.code
      : permanent ? 'attempt_limit_reached' : 'temporary_failure'
    const state = permanent ? 'needs_review' : 'retryable_error'
    const updated = await query(FAIL, [orderId, processingId, state, code], AbortSignal.timeout(5000))
    if (!updated.length) return { status: 'processing' }
    console.error(`social audio license: ${code}`)
    console.error(describeLicenseFailure(error))
    return { status: state }
  }
}
