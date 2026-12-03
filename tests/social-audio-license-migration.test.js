import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('Social Audio license migration is additive and protects order-bound consent and issued PDFs', async () => {
  const sql = await readFile(new URL('../db/migrations/0008_social_audio_licenses.sql', import.meta.url), 'utf8')
  assert.match(sql, /order_id uuid PRIMARY KEY REFERENCES orders \(id\) ON DELETE RESTRICT/i)
  assert.match(sql, /o\.package_code = 'social-audio' AND b\.slug = 'social-audio'/i)
  assert.match(sql, /o\.status = 'pending' AND o\.stripe_checkout_session_id IS NULL/i)
  assert.match(sql, /NEW\.accepted_at := clock_timestamp\(\)/i)
  for (const field of ['order_id', 'license_version', 'license_text_sha256', 'accepted_at']) {
    assert.match(sql, new RegExp(`NEW\\.${field} IS DISTINCT FROM OLD\\.${field}`, 'i'))
  }
  assert.match(sql, /OLD\.status = 'ready' AND NEW IS DISTINCT FROM OLD/i)
  assert.match(sql, /invalid Social Audio license transition/i)
  assert.match(sql, /order_status IS DISTINCT FROM 'paid'/i)
  assert.doesNotMatch(sql, /\b(?:DROP|TRUNCATE)\b/i)
  assert.doesNotMatch(sql, /INSERT INTO social_audio_licenses/i)
})
