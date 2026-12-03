import { normalizeSocialAudioConfig } from '../../shared/social-audio.js'
import { getSql } from '../_lib/db.js'
import { loadPaidSnapshot } from '../_lib/downloads.js'
import { HttpError, readJsonBody, sendError } from '../_lib/http.js'
import { sendJson } from '../_lib/json.js'
import { getObject } from '../_lib/storage.js'

export const config = { api: { bodyParser: false } }

export function createSocialAudioDownloadHandler({
  getDb = getSql,
  storage = { getObject },
  loadSnapshot = loadPaidSnapshot,
} = {}) {
  return async function socialAudioDownload(req, res) {
    res.setHeader('Cache-Control', 'no-store')

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return sendJson(res, 405, { error: 'Method not allowed' })
    }

    try {
      const body = await readJsonBody(req, 4 * 1024)
      const sql = getDb()
      const snapshot = await loadSnapshot({
        sql,
        storage,
        body,
        allowSocialAudio: true,
        expectedPackage: 'social-audio',
      })
      let data
      try {
        data = normalizeSocialAudioConfig(JSON.parse(snapshot.body.toString('utf8')))
      } catch {
        throw new HttpError(409, 'The saved Social Audio configuration is invalid')
      }
      return sendJson(res, 200, { data, orderId: snapshot.orderId })
    } catch (error) {
      if (error instanceof HttpError && error.code) {
        return sendJson(res, error.statusCode, {
          error: error.message,
          code: error.code,
        })
      }
      if (error instanceof HttpError) {
        return sendJson(res, error.statusCode, { error: error.message })
      }
      return sendError(res, error, 'social audio download', sendJson)
    }
  }
}

export default createSocialAudioDownloadHandler()
