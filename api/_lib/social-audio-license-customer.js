import { withLicenseStep } from './social-audio-license-diagnostics.js'
import { SocialAudioLicensePdfError } from './social-audio-license-pdf.js'

/**
 * Retrieve identity only from the Checkout Session bound to the paid order.
 * The Stripe SDK error is deliberately left to the caller's retry handling.
 */
export async function getSocialAudioLicenseCustomer({ stripe, order }) {
  if (!order || order.status !== 'paid' || order.package_code !== 'social-audio'
    || !order.stripe_checkout_session_id || !order.id || order.amount_cents !== 990
    || typeof order.currency !== 'string' || order.currency.trim() !== 'EUR') {
    throw new SocialAudioLicensePdfError('order_inconsistent')
  }

  // Request options are the third argument; the second one is sent to Stripe as query parameters.
  const session = await withLicenseStep('stripe_session_retrieve', () =>
    stripe.checkout.sessions.retrieve(order.stripe_checkout_session_id, {}, { timeout: 10000, maxNetworkRetries: 0 }))
  if (!session || session.id !== order.stripe_checkout_session_id
    || session.client_reference_id !== order.id || session.payment_status !== 'paid'
    || session.amount_total !== order.amount_cents
    || typeof session.currency !== 'string' || session.currency.toUpperCase() !== 'EUR') {
    throw new SocialAudioLicensePdfError('stripe_session_mismatch')
  }
  const details = session.customer_details
  if (!details || typeof details.individual_name !== 'string' || !details.individual_name.trim()) {
    throw new SocialAudioLicensePdfError('customer_name_missing')
  }
  if (details.business_name != null && typeof details.business_name !== 'string') {
    throw new SocialAudioLicensePdfError('customer_name_invalid')
  }
  return {
    individualName: details.individual_name,
    businessName: details.business_name?.trim() || null,
  }
}
