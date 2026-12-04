import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { CURRENCY, getPackage } from '../shared/packages.js'
import { normalizeSocialAudioConfig } from '../shared/social-audio.js'
import { BUILDER_SLUGS, defaultGenerators, renderWebsite, validateBuilderData } from '../api/_lib/generators.js'
import { resolveOrderCompleteContext } from '../src/order-complete.js'

const validConfig = {
  rhythm: 'bounce',
  kit: 'lofi',
  melodyMode: 'original',
  melodySound: 'BabyDoctor.wav',
  melodySeed: 1,
  chordMode: 0,
  cleanUp: false,
  repeatRate: 0,
  repeatStep: 0,
  repeatCount: 0,
  kitPitch: 0,
  vibrato: 0,
  pitchTarget: 'kit',
  energy: 0.65,
  bass: 0,
  space: 0,
  melody: 0.55,
  saturation: 0,
  release: 1,
}

async function listFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map(entry => {
    const fullPath = path.join(directory, entry.name)
    return entry.isDirectory() ? listFiles(fullPath) : [fullPath]
  }))
  return nested.flat()
}

test('Social Audio has one server-priced EUR product at 990 cents', () => {
  assert.equal(CURRENCY, 'EUR')
  assert.deepEqual(getPackage('social-audio'), {
    code: 'social-audio',
    builderSlug: 'social-audio',
    name: 'Social Audio',
    amountCents: 990,
  })

  test('Social Audio order completion resolves its dedicated draft reference', () => {
    const context = resolveOrderCompleteContext('?builder=social-audio')
    assert.equal(context.builder, 'social-audio')
    assert.equal(context.context.storageKey, 'leanwebsite-social-audio-order-v1')
    assert.equal(context.context.legacyStorageKey, 'leanwebsite-social-audio-draft-v1')
    assert.equal(context.context.path, '/builder/social-audio')
  })
})

test('valid loop settings round-trip without changing random parameters', () => {
  assert.deepEqual(normalizeSocialAudioConfig(validConfig), validConfig)
  const randomConfig = { ...validConfig, melodyMode: 'random', melodySeed: 124 }
  assert.deepEqual(normalizeSocialAudioConfig(randomConfig), randomConfig)
})

test('Social Audio drafts use server validation and can be safely snapshotted', () => {
  assert.ok(BUILDER_SLUGS.includes('social-audio'))
  const { data, json } = validateBuilderData(defaultGenerators, 'social-audio', validConfig)
  assert.deepEqual(data, validConfig)
  assert.deepEqual(JSON.parse(json.toString('utf8')), validConfig)
  assert.match(renderWebsite(defaultGenerators, 'social-audio', json, 2026).toString('utf8'), /^<!doctype html>/i)
  assert.throws(
    () => validateBuilderData(defaultGenerators, 'social-audio', { ...validConfig, melodySeed: 0 }),
    error => error.statusCode === 422,
  )
})

test('loop settings reject unknown fields, invalid variants, and unsupported bass', () => {
  assert.throws(() => normalizeSocialAudioConfig({ ...validConfig, price: 990 }), /fehlende oder unbekannte Felder/)
  assert.throws(() => normalizeSocialAudioConfig({ ...validConfig, rhythm: '../kick' }), /Rhythmus/)
  assert.throws(() => normalizeSocialAudioConfig({ ...validConfig, kit: 'lofi', bass: 0.5 }), /Bass/)
  assert.throws(() => normalizeSocialAudioConfig({ ...validConfig, melodySeed: 0 }), /melodySeed/)
})

test('production audio library contains only the 102 categorized WAV samples', async () => {
  const productionRoot = fileURLToPath(new URL('../public/social-audio/drum-supply/', import.meta.url))
  const referenceRoot = fileURLToPath(new URL('../_reference/social-audio/drum-supply/', import.meta.url))
  const files = await listFiles(productionRoot)
  const nonWav = files.filter(file => path.extname(file).toLowerCase() !== '.wav')
  assert.equal(files.length, 102)
  assert.deepEqual(nonWav, [])
  const referenceFiles = (await listFiles(referenceRoot))
    .filter(file => path.extname(file).toLowerCase() === '.wav')
  assert.equal(referenceFiles.length, 102)

  for (const file of files) {
    const relativePath = path.relative(productionRoot, file)
    const [productionBytes, referenceBytes] = await Promise.all([
      readFile(file),
      readFile(path.join(referenceRoot, relativePath)),
    ])
    assert.equal(
      createHash('sha256').update(productionBytes).digest('hex'),
      createHash('sha256').update(referenceBytes).digest('hex'),
      `Sample differs from the reference: ${relativePath}`,
    )
  }

  const app = await readFile(new URL('../public/social-audio/app.js', import.meta.url), 'utf8')
  assert.match(app, /Promise\.all\(\[/)
  assert.match(app, /bufferCache = new Map\(\)/)
  assert.match(app, /OfflineAudioContext/)
})
