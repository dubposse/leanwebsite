import { SOCIAL_AUDIO_LICENSE_SHA256, SOCIAL_AUDIO_LICENSE_VERSION } from '../../shared/music-license-version.js'
import { HttpError } from './http.js'
import { readArchivedSocialAudioLicense } from './social-audio-license-pdf.js'

const SELECT_CONSENT = `SELECT license_version, license_text_sha256, accepted_at
  FROM social_audio_licenses WHERE order_id = $1`
const INSERT_CONSENT = `INSERT INTO social_audio_licenses (order_id, license_version, license_text_sha256)
  SELECT id, $2, $3 FROM orders WHERE id = $1 RETURNING order_id`

export async function validateSocialAudioConsent({ accepted, version }) {
  if (accepted !== true || version !== SOCIAL_AUDIO_LICENSE_VERSION) {
    throw new HttpError(400, 'Bitte akzeptiere die aktuelle Fassung der Musiknutzungsrechte.')
  }
  await readArchivedSocialAudioLicense(SOCIAL_AUDIO_LICENSE_VERSION, SOCIAL_AUDIO_LICENSE_SHA256)
  return { version: SOCIAL_AUDIO_LICENSE_VERSION, sha256: SOCIAL_AUDIO_LICENSE_SHA256 }
}

export async function findSocialAudioConsent(sql, orderId) {
  const [record] = await sql.query(SELECT_CONSENT, [orderId])
  return record ?? null
}

export function consentMatches(record, expected) {
  return Boolean(record?.accepted_at && record.license_version === expected.version
    && record.license_text_sha256 === expected.sha256)
}

// Only a newly-created order is eligible; callers must never use this to backfill existing orders.
export function newSocialAudioConsentQuery(sql, orderId, consent) {
  return sql.query(INSERT_CONSENT, [orderId, consent.version, consent.sha256])
}

export async function saveNewSocialAudioConsent(sql, orderId, consent) {
  const inserted = await newSocialAudioConsentQuery(sql, orderId, consent)
  if (!inserted.length) throw new HttpError(409, 'Die Lizenzzustimmung konnte nicht gespeichert werden.')
}
