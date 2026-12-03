import { getSql } from '../_lib/db.js'
import { HttpError, readJsonBody, sendError } from '../_lib/http.js'
import { sendJson } from '../_lib/json.js'
import { loadSocialAudioLicenseDownload } from '../_lib/social-audio-license-download.js'

export const config = { api: { bodyParser: false } }

export function createSocialAudioLicenseHandler({ getDb = getSql, storage, loadLicense = loadSocialAudioLicenseDownload } = {}) {
  return async function socialAudioLicense(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return sendJson(res, 405, { error: 'Method not allowed' })
    }

    try {
      const body = await readJsonBody(req, 4 * 1024)
      const file = await loadLicense({ sql: getDb(), body, ...(storage && { storage }) })
      res.setHeader('Content-Type', 'application/pdf')
      res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`)
      res.setHeader('Content-Length', String(file.size))
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
      return res.status(200).send(file.body)
    } catch (error) {
      if (error instanceof HttpError && error.code) {
        return sendJson(res, error.statusCode, { error: error.message, code: error.code })
      }
      return sendError(res, error, 'social audio license download', sendJson)
    }
  }
}

export default createSocialAudioLicenseHandler()
