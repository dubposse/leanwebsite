import { getSocialAudioLicenseCustomer } from './social-audio-license-customer.js'
import { createSocialAudioLicensePdf, SocialAudioLicensePdfError } from './social-audio-license-pdf.js'

/**
 * Generate a candidate for an already verified, paid order and its immutable consent.
 * The caller remains responsible for authorization, processing locks and immutable storage.
 */
export async function createSocialAudioLicenseCandidate({ stripe, order, license }) {
  const acceptedAt = new Date(license?.accepted_at)
  const paidAt = new Date(order?.paid_at)
  if (!license || license.order_id !== order?.id || !license.accepted_at
    || !order?.paid_at || !Number.isFinite(acceptedAt.getTime()) || !Number.isFinite(paidAt.getTime())
    || acceptedAt > paidAt) {
    throw new SocialAudioLicensePdfError('license_consent_missing')
  }
  const customer = await getSocialAudioLicenseCustomer({ stripe, order })
  return createSocialAudioLicensePdf({
    orderId: order.id,
    paidAt: order.paid_at,
    licenseVersion: license.license_version,
    licenseTextSha256: license.license_text_sha256,
    ...customer,
  })
}
