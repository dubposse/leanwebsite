import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('archived Social Audio license 1.0 remains byte-for-byte unchanged', async () => {
  const bytes = await readFile(new URL('../shared/music-licenses/1.0.md', import.meta.url))
  assert.equal(bytes.at(-1), 0x0a)
  assert.equal(bytes.includes(0x0d), false)
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    'bfe398bf5e45c41e7e79502fff52fc8452d0f19c23df65e74bc455d17ba4f787')
})
