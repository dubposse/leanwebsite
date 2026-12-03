import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { reverseSocialAudioOrder } from '../api/_lib/social-audio-reversal.js'

const ORDER_ID = '11111111-1111-4111-8111-111111111111'

describe('manual Social Audio reversal', () => {
  it('updates only paid orders belonging to the Social Audio builder and package', async () => {
    const sql = {
      async query(statement, parameters) {
        assert.match(statement, /UPDATE orders o SET status = 'refunded'/)
        assert.match(statement, /b\.slug = 'social-audio'/)
        assert.match(statement, /o\.package_code = 'social-audio'/)
        assert.match(statement, /o\.status = 'paid'/)
        assert.match(statement, /current_database\(\) = \$2/)
        assert.deepEqual(parameters, [ORDER_ID, 'leanwebsite'])
        return [{ id: ORDER_ID }]
      },
    }
    assert.equal(await reverseSocialAudioOrder({ sql, orderId: ORDER_ID }), ORDER_ID)
  })

  it('refuses invalid IDs before querying and fails if no eligible order was changed', async () => {
    let queries = 0
    const sql = { async query() { queries += 1; return [] } }
    await assert.rejects(reverseSocialAudioOrder({ sql, orderId: 'invalid' }), /Ungültige Bestell-ID/)
    assert.equal(queries, 0)
    await assert.rejects(reverseSocialAudioOrder({ sql, orderId: ORDER_ID }), /Keine bezahlte Social-Audio-Bestellung/)
    assert.equal(queries, 1)
  })

  it('refuses to run without explicit enablement or an interactive terminal', () => {
    const script = new URL('../scripts/reverse-social-audio.js', import.meta.url)
    for (const enabled of ['false', 'true']) {
      const result = spawnSync(process.execPath, [fileURLToPath(script)], {
        env: { SOCIAL_AUDIO_REVERSAL_ENABLED: enabled },
        encoding: 'utf8',
      })
      assert.equal(result.status, 1)
      assert.match(result.stderr, enabled === 'true' ? /interaktive Bestätigung/ : /nicht freigeschaltet/)
    }
  })
})
