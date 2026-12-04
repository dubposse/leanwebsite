import { createHash, randomUUID } from 'node:crypto'
import { draftContentKeyOf, loadAuthorizedDraft, UUID_PATTERN } from './drafts.js'
import { HttpError } from './http.js'
import { getPackage } from './packages.js'
import { getSql } from './db.js'
import { assertValidKey, getObject, orderSnapshotKey } from './storage.js'
import { BUSINESS_FULFILLMENT_PACKAGE_CODE, FULFILLMENT_PACKAGE_CODE } from './fulfillment.js'
import { createOrderConfirmationPdf } from './order-confirmation-pdf.js'
import { getStripe } from './stripe.js'

// The paid order of a draft is found via orders.draft_id after the draft credentials were verified.
// A paid order wins over older failed or pending ones; the status comes only from the webhook-written column.
const SELECT_DOWNLOAD_ORDER_SQL = `SELECT o.id, o.status, o.package_code, o.amount_cents, o.currency,
    o.created_at, o.paid_at, o.snapshot_key, o.snapshot_sha256, o.snapshot_size, o.snapshot_content_type,
    o.stripe_checkout_session_id, o.customer_email,
    o.paid_at + interval '24 hours' AS download_expires_at,
    clock_timestamp() AS server_time,
    clock_timestamp() >= o.paid_at + interval '24 hours' AS download_expired
  FROM orders o WHERE o.draft_id = $1
  ORDER BY (o.status = 'paid') DESC, o.created_at DESC
  LIMIT 1`

const SELECT_PAID_FULFILLMENT_SQL = `SELECT first_name, last_name, billing_street, billing_postal_code,
    billing_city, billing_country_code, communication_email, desired_domain, alternative_domain,
    domain_holder_differs, domain_holder_first_name, domain_holder_last_name, domain_holder_street,
    domain_holder_postal_code, domain_holder_city, domain_holder_country_code, domain_holder_email,
    hostinger_consent_version, hostinger_consented_at, customer_type, company_name,
    domain_holder_type, domain_holder_organization_name
  FROM order_fulfillment WHERE order_id = $1`

const CLAIM_SOCIAL_AUDIO_SNAPSHOT_READ_SQL = `WITH eligible AS MATERIALIZED (
    SELECT id, draft_id FROM orders
    WHERE id = $1 AND status = 'paid' AND package_code = 'social-audio'
      AND paid_at + interval '24 hours' > clock_timestamp()
    FOR UPDATE
  )
  INSERT INTO social_audio_snapshot_read_leases (lease_id, order_id, draft_id, lease_until)
  SELECT $2, id, draft_id, clock_timestamp() + interval '2 minutes' FROM eligible
  RETURNING lease_id`
const RELEASE_SOCIAL_AUDIO_SNAPSHOT_READ_SQL = `DELETE FROM social_audio_snapshot_read_leases
  WHERE lease_id = $1 RETURNING lease_id`

export const DOWNLOAD_FILE_NAME = 'website.html'

// Services that cannot be fulfilled by the file alone must not be presented as completed by the download.
const MANAGED_NOTICE =
  'Der Download enthält deine HTML-Website. Hosting und Betreuung aus „Rundum sorglos“ sind damit noch nicht eingerichtet; wir melden uns dazu separat.'
const DOWNLOAD_NOTICE = 'Dein Paket umfasst die HTML-Website als Download.'
const SOCIAL_AUDIO_NOTICE = 'Dein Kauf umfasst deinen individuell gestalteten Musik-Loop als WAV-Datei.'

export class DownloadError extends HttpError {
  constructor(statusCode, message, code) {
    super(statusCode, message)
    this.code = code
  }
}

function parseCredentials(body) {
  const draftId = typeof body?.draftId === 'string' ? body.draftId.toLowerCase() : ''
  const draftToken = body?.draftToken

  if (!UUID_PATTERN.test(draftId) || typeof draftToken !== 'string') {
    throw new HttpError(404, 'Order not found')
  }

  return { draftId, draftToken }
}

function describePackage(code) {
  const item = getPackage(code)

  if (!item) return null

  const managed = item.code.endsWith('-rundum-sorglos')
  const notice = item.code === 'social-audio' ? SOCIAL_AUDIO_NOTICE : managed ? MANAGED_NOTICE : DOWNLOAD_NOTICE
  return { code: item.code, name: item.name, notice }
}

async function loadOrder(sql, body) {
  const { draftId, draftToken } = parseCredentials(body)
  const draft = await loadAuthorizedDraft(sql, { draftId, draftToken })
  const [order] = await sql.query(SELECT_DOWNLOAD_ORDER_SQL, [draft.id])

  return { order: order ?? null, draft }
}

function socialAudioWindow(order) {
  const expiresAt = new Date(order.download_expires_at)
  const serverTime = new Date(order.server_time)
  if (!order.paid_at || !order.download_expires_at || !order.server_time
    || !Number.isFinite(expiresAt.getTime()) || !Number.isFinite(serverTime.getTime())
    || typeof order.download_expired !== 'boolean') {
    throw new DownloadError(409, 'Download-Zeitraum ist nicht verfügbar', 'download_window_unavailable')
  }
  return {
    downloadExpiresAt: expiresAt.toISOString(),
    serverTime: serverTime.toISOString(),
    downloadExpired: order.download_expired,
  }
}

function assertSocialAudioAvailable(order) {
  if (socialAudioWindow(order).downloadExpired) {
    throw new DownloadError(410, 'Die Downloadfrist ist abgelaufen.', 'download_expired')
  }
}

/** Authorizes the current Social Audio order without exposing its metadata to the browser. */
export async function loadPaidSocialAudioOrder({ sql = getSql(), body }) {
  const { order, draft } = await loadOrder(sql, body)
  if (!order || draft.builder_slug !== 'social-audio' || order.package_code !== 'social-audio') {
    throw new DownloadError(404, 'Order not found', 'order_not_found')
  }
  if (order.status !== 'paid' || !order.snapshot_key) {
    throw new DownloadError(402, 'Payment is not confirmed', 'not_paid')
  }
  assertSocialAudioAvailable(order)
  return order
}

/** Order status for the completion page. Reveals neither storage keys nor checksums. */
export async function getOrderStatus({ sql = getSql(), body }) {
  const { order } = await loadOrder(sql, body)

  if (!order) return { status: 'none', downloadAvailable: false }

  const paid = order.status === 'paid' && Boolean(order.snapshot_key)
  const window = order.status === 'paid' && order.package_code === 'social-audio'
    ? socialAudioWindow(order)
    : null

  return {
    status: order.status,
    downloadAvailable: paid && !window?.downloadExpired,
    package: describePackage(order.package_code),
    ...(paid && order.paid_at && { paidAt: new Date(order.paid_at).toISOString() }),
    ...(paid && order.package_code === 'social-audio' && { orderId: order.id }),
    ...(window && window),
  }
}

/** Returns the verified snapshot and its order ID or throws. */
export async function loadPaidSnapshot({
  sql = getSql(),
  storage = { getObject },
  body,
  allowSocialAudio = false,
  expectedPackage,
}) {
  const { order } = await loadOrder(sql, body)

  if (!order) throw new DownloadError(404, 'Order not found', 'order_not_found')
  if (order.status !== 'paid') throw new DownloadError(402, 'Payment is not confirmed', 'not_paid')
  if (expectedPackage && order.package_code !== expectedPackage) {
    throw new DownloadError(404, 'Order not found', 'order_not_found')
  }
  if (order.package_code === 'social-audio' && !allowSocialAudio) {
    throw new DownloadError(409, 'Social Audio must be rendered through its protected WAV download', 'wrong_product')
  }
  if (order.package_code === 'social-audio') assertSocialAudioAvailable(order)

  // The key is never taken from the client and must be exactly the one derived from this order's id.
  let key

  try {
    key = assertValidKey(order.snapshot_key)
    if (key !== orderSnapshotKey(order.id)) throw new Error('foreign key')
  } catch {
    throw new DownloadError(409, 'Snapshot is not available', 'snapshot_unavailable')
  }

  if (!/^[0-9a-f]{64}$/.test(order.snapshot_sha256 ?? '') || !Number.isInteger(order.snapshot_size)) {
    throw new DownloadError(409, 'Snapshot is not available', 'snapshot_unavailable')
  }

  let object
  let snapshotLeaseId = null
  if (order.package_code === 'social-audio') {
    snapshotLeaseId = randomUUID()
    const [lease] = await sql.query(CLAIM_SOCIAL_AUDIO_SNAPSHOT_READ_SQL, [order.id, snapshotLeaseId])
    if (!lease) throw new DownloadError(410, 'Die Downloadfrist ist abgelaufen.', 'download_expired')
  }

  try {
    object = order.package_code === 'social-audio'
      ? await storage.getObject(key, { signal: AbortSignal.timeout(30000) })
      : await storage.getObject(key)
  } finally {
    if (snapshotLeaseId) {
      try {
        await sql.query(RELEASE_SOCIAL_AUDIO_SNAPSHOT_READ_SQL, [snapshotLeaseId])
      } catch {
        console.error('social audio snapshot read lease release failed')
      }
    }
  }

  if (!object) throw new DownloadError(409, 'Snapshot is not available', 'snapshot_unavailable')

  const content = Buffer.from(object.body)
  const sha256 = createHash('sha256').update(content).digest('hex')

  if (content.byteLength !== order.snapshot_size || sha256 !== order.snapshot_sha256) {
    throw new DownloadError(409, 'Snapshot failed the integrity check', 'snapshot_corrupt')
  }

  if (order.package_code === 'social-audio') {
    const { order: current } = await loadOrder(sql, body)
    if (!current || current.id !== order.id || current.status !== 'paid' || current.package_code !== 'social-audio') {
      throw new DownloadError(409, 'Bestellung ist nicht verfügbar', 'order_unavailable')
    }
    assertSocialAudioAvailable(current)
  }

  return { body: content, fileName: DOWNLOAD_FILE_NAME, size: content.byteLength, sha256, orderId: order.id }
}

/** Loads and renders confirmation data only after draft authorization and payment verification. */
export async function loadPaidOrderConfirmation({
  sql = getSql(),
  storage = { getObject },
  stripe = getStripe(),
  siteUrl = process.env.SITE_URL,
  body,
}) {
  const { order, draft } = await loadOrder(sql, body)

  if (!order) throw new DownloadError(404, 'Order not found', 'order_not_found')
  if (order.status !== 'paid') throw new DownloadError(402, 'Payment is not confirmed', 'not_paid')
  if (order.package_code === 'social-audio') {
    throw new DownloadError(409, 'Website contract confirmation is not available for Social Audio', 'wrong_product')
  }
  const managed = [FULFILLMENT_PACKAGE_CODE, BUSINESS_FULFILLMENT_PACKAGE_CODE].includes(order.package_code)
  if (!getPackage(order.package_code)) {
    throw new DownloadError(404, 'Order not found', 'order_not_found')
  }

  let fulfillment = null
  if (managed) {
    ;[fulfillment] = await sql.query(SELECT_PAID_FULFILLMENT_SQL, [order.id])
    if (!fulfillment) throw new DownloadError(409, 'Order confirmation is not available', 'confirmation_unavailable')
  }

  if (!order.stripe_checkout_session_id) {
    throw new DownloadError(409, 'Order confirmation is not available', 'confirmation_unavailable')
  }
  const session = await stripe.checkout.sessions.retrieve(order.stripe_checkout_session_id)
  if (session?.id !== order.stripe_checkout_session_id || session.payment_status !== 'paid') {
    throw new DownloadError(409, 'Order confirmation is not available', 'confirmation_unavailable')
  }

  let artistName = null
  const contentKey = draftContentKeyOf(draft)

  if (contentKey && getPackage(order.package_code).builderSlug === 'artist-band') {
    const object = await storage.getObject(contentKey)
    if (object?.contentType === 'application/json') {
      try {
        const content = JSON.parse(object.body.toString('utf8'))
        if (typeof content?.name === 'string' && content.name.trim()) {
          artistName = content.name.trim()
        }
      } catch {
        artistName = null
      }
    }
  }

  const amountCents = Number(order.amount_cents)
  if (!Number.isSafeInteger(amountCents) || amountCents < 0
    || typeof order.currency !== 'string' || !/^[A-Z]{3}$/.test(order.currency)
    || !order.created_at || (managed && !fulfillment.hostinger_consented_at)) {
    throw new DownloadError(409, 'Order confirmation is not available', 'confirmation_unavailable')
  }

  const pdf = await createOrderConfirmationPdf({
    order,
    fulfillment,
    amountCents,
    artistName,
    stripeCustomer: session.customer_details,
    withdrawalUrl: siteUrl ? new URL('/widerruf', siteUrl).href : '/widerruf',
  })

  const fileNameMap = {
    'artist-band-code-and-go': 'vertragsbestaetigung-artist-code-and-go.pdf',
    'artist-band-rundum-sorglos': 'vertragsbestaetigung-artist-rundum-sorglos.pdf',
    'business-pure-code': 'vertragsbestaetigung-business-pure-code.pdf',
    'business-rundum-sorglos': 'vertragsbestaetigung-business-rundum-sorglos.pdf',
  }

  return {
    body: Buffer.from(pdf),
    fileName: fileNameMap[order.package_code] || 'vertragsbestaetigung.pdf',
    size: pdf.byteLength,
  }
}
