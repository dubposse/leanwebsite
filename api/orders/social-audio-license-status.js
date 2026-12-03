import { getSql } from '../_lib/db.js'
import { loadPaidSocialAudioOrder } from '../_lib/downloads.js'
import { HttpError, readJsonBody, sendError } from '../_lib/http.js'
import { sendJson } from '../_lib/json.js'
import { getStripe } from '../_lib/stripe.js'
import { issueSocialAudioLicense } from '../_lib/social-audio-license-store.js'

export const config = { api: { bodyParser: false } }

export function createSocialAudioLicenseStatusHandler({ getDb = getSql, getStripeClient = getStripe, issue = issueSocialAudioLicense } = {}) {
  return async function licenseStatus(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return sendJson(res, 405, { error: 'Method not allowed' })
    }
    try {
      const body = await readJsonBody(req, 4096)
      const sql = getDb()
      const order = await loadPaidSocialAudioOrder({ sql, body })
      const result = await issue({ sql, stripe: getStripeClient, orderId: order.id })
      await loadPaidSocialAudioOrder({ sql, body })
      return sendJson(res, 200, { status: result.status, orderId: order.id })
    } catch (error) {
      if (error instanceof HttpError && error.code) return sendJson(res, error.statusCode, { error: error.message, code: error.code })
      return sendError(res, error, 'social audio license status', sendJson)
    }
  }
}

export default createSocialAudioLicenseStatusHandler()
