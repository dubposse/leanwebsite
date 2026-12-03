import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const migrations = new URL('../db/migrations/', import.meta.url)
const readMigration = (name) => readFileSync(new URL(name, migrations), 'utf8')
const migrationName = '0007_social_audio_builder.sql'

test('Social Audio registration follows the existing builders schema and seed', () => {
  const files = readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()
  const schema = readMigration('0001_init.sql')

  assert.ok(files.indexOf(migrationName) > files.indexOf('0006_withdrawals.sql'))
  assert.match(schema, /CREATE TABLE builders\s*\([\s\S]*?\bslug text NOT NULL UNIQUE\b/i)
  assert.match(schema, /\bactive boolean NOT NULL DEFAULT true\b/i)
  assert.match(schema, /INSERT INTO builders\s*\(slug, name, description\)[\s\S]*?'artist-band'[\s\S]*?'business'/i)
})

test('Social Audio migration only inserts an active builder and leaves conflicts unchanged', () => {
  const sql = readMigration(migrationName)
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim()

  assert.match(
    sql,
    /^INSERT INTO builders \(slug, name, description, active\) VALUES \('social-audio', 'Social Audio', 'Builder für individuelle Musik-Loops', true\) ON CONFLICT \(slug\) DO NOTHING;$/i,
  )
})
