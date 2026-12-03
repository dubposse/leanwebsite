import { UUID_PATTERN } from './drafts.js'
import { EXPECTED_DATABASE_NAME } from './db.js'

const REVERSE_SOCIAL_AUDIO_ORDER_SQL = `UPDATE orders o SET status = 'refunded'
  FROM drafts d JOIN builders b ON b.id = d.builder_id
  WHERE o.id = $1 AND o.draft_id = d.id AND b.slug = 'social-audio'
    AND o.package_code = 'social-audio' AND o.status = 'paid' AND current_database() = $2
  RETURNING o.id`

export async function reverseSocialAudioOrder({ sql, orderId }) {
  if (typeof orderId !== 'string' || !UUID_PATTERN.test(orderId)) {
    throw new Error('Ungültige Bestell-ID.')
  }

  const rows = await sql.query(REVERSE_SOCIAL_AUDIO_ORDER_SQL, [orderId.toLowerCase(), EXPECTED_DATABASE_NAME])
  if (rows.length !== 1) {
    throw new Error('Keine bezahlte Social-Audio-Bestellung mit dieser ID gefunden.')
  }
  return rows[0].id
}
