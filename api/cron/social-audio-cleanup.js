import { timingSafeEqual } from 'node:crypto'
import { getSql } from '../_lib/db.js'
import { sendJson } from '../_lib/json.js'
import { getStripe } from '../_lib/stripe.js'
import { runSocialAudioCleanup } from '../_lib/social-audio-cleanup.js'

export const config = { maxDuration: 60 }

function authorized(req, secret) {
  const match = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))
  if (!match || !secret) return false
  const supplied = Buffer.from(match[1])
  const expected = Buffer.from(secret)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

export function createSocialAudioCleanupHandler({
  env = process.env,
  getDb = getSql,
  getStripeClient = getStripe,
  run = runSocialAudioCleanup,
} = {}) {
  return async function socialAudioCleanup(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      return sendJson(res, 405, { error: 'Method not allowed' })
    }

    const dryRunValue = req.query?.dryRun
    if (dryRunValue !== undefined && dryRunValue !== 'true' && dryRunValue !== 'false') {
      return sendJson(res, 400, { error: 'Invalid dry-run mode' })
    }
    const dryRun = dryRunValue === 'true'
    const secret = env.CRON_SECRET?.trim()
    if (!secret) return sendJson(res, 503, { error: 'Cleanup authentication is not configured' })
    if (!authorized(req, secret)) return sendJson(res, 401, { error: 'Unauthorized' })
    if (!dryRun && env.SOCIAL_AUDIO_CLEANUP_ENABLED !== 'true') {
      return sendJson(res, 200, { status: 'disabled', dryRun: false })
    }

    try {
      const sql = getDb()
      let stripe = null
      try {
        stripe = getStripeClient()
      } catch {
        // Missing Stripe configuration makes unpaid-session decisions inconclusive; those orders are skipped.
      }
      const summary = await run({ sql, stripe, env, dryRun })
      console.info(JSON.stringify({ event: 'social_audio_cleanup', ...summary }))
      return sendJson(res, 200, { status: 'completed', ...summary })
    } catch {
      console.error(JSON.stringify({ event: 'social_audio_cleanup', error: 'run_failed' }))
      return sendJson(res, 500, { error: 'Cleanup failed' })
    }
  }
}

export default createSocialAudioCleanupHandler()
