import { createHash } from 'node:crypto'
import { DownloadError, loadPaidSocialAudioOrder } from './downloads.js'
import { getObject, socialAudioLicenseKey } from './storage.js'

const SELECT_LICENSE = `SELECT status, pdf_sha256, pdf_size FROM social_audio_licenses WHERE order_id = $1`

export async function loadSocialAudioLicenseDownload({ sql, body, storage = { getObject } }) {
  const order = await loadPaidSocialAudioOrder({ sql, body })
  const [license] = await sql.query(SELECT_LICENSE, [order.id])
  if (!license || license.status !== 'ready') {
    throw new DownloadError(409, 'Der Lizenznachweis ist noch nicht verfügbar.', 'license_unavailable')
  }
  if (!/^[0-9a-f]{64}$/.test(license.pdf_sha256 ?? '')
    || !Number.isInteger(license.pdf_size) || license.pdf_size < 1 || license.pdf_size > 52428800) {
    throw new DownloadError(409, 'Der Lizenznachweis konnte nicht geprüft werden.', 'license_corrupt')
  }
  const key = socialAudioLicenseKey(order.id)
  const object = await storage.getObject(key)
  if (!object || object.contentType !== 'application/pdf' || !object.body) {
    throw new DownloadError(409, 'Der Lizenznachweis ist nicht verfügbar.', 'license_corrupt')
  }
  const bytes = Buffer.from(object.body)
  if (bytes.length !== license.pdf_size || createHash('sha256').update(bytes).digest('hex') !== license.pdf_sha256) {
    throw new DownloadError(409, 'Der Lizenznachweis konnte nicht geprüft werden.', 'license_corrupt')
  }
  const current = await loadPaidSocialAudioOrder({ sql, body })
  if (current.id !== order.id) {
    throw new DownloadError(409, 'Bestellung ist nicht verfügbar.', 'order_unavailable')
  }
  return {
    body: bytes,
    fileName: `social-audio-${order.id.toLowerCase()}-license.pdf`,
    size: bytes.length,
  }
}
