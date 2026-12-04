import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createCheckoutSession } from '../api/_lib/checkout.js'
import { getDraftContentObject, saveDraftContent } from '../api/_lib/drafts.js'
import { defaultGenerators } from '../api/_lib/generators.js'
import { generateAccessToken } from '../api/_lib/tokens.js'
import { createCheckoutHandler } from '../api/checkout.js'
import { createDraftHandler } from '../api/drafts/[id].js'
import { SOCIAL_AUDIO_LICENSE_VERSION } from '../shared/music-license-version.js'
import { buildRequest, buildResponse, createFakeDb, createFakeStorage, createFakeStripe } from './helpers/fakes.js'

const draftId = '11111111-1111-4111-8111-111111111111'

const audioConfig = seed => ({
  rhythm: 'bounce', kit: 'lofi', melodyMode: 'original', melodySound: 'BabyDoctor.wav',
  melodySeed: seed, chordMode: 0, cleanUp: false, repeatRate: 0, repeatStep: 0,
  repeatCount: 0, kitPitch: 0, vibrato: 0, pitchTarget: 'kit', energy: 0.65,
  bass: 0, space: 0, melody: 0.55, saturation: 0, release: 1,
})

function harness() {
  const db = createFakeDb()
  const storage = createFakeStorage()
  const access = generateAccessToken()
  db.builders.push({ id: 'b3', slug: 'social-audio', name: 'Social Audio', active: true })
  db.drafts.push({
    id: draftId, builder_id: 'b3', status: 'draft', access_token_hash: access.hash,
    storage_key: null,
  })
  let now = new Date('2026-12-01T12:00:00Z')
  db.now = () => new Date(now)
  const save = value => saveDraftContent({
    sql: db,
    put: storage.putObject,
    remove: storage.deleteObject,
    draftId,
    draftToken: access.token,
    body: Buffer.from(JSON.stringify({ value })),
    contentType: 'application/json',
  })
  const stripe = createFakeStripe()
  const checkout = () => createCheckoutSession({
    sql: db,
    stripe,
    siteUrl: 'https://leanwebsite.example',
    request: {
      builderSlug: 'social-audio', packageCode: 'social-audio', draftId, draftToken: access.token,
      licenseConsent: true, licenseVersion: SOCIAL_AUDIO_LICENSE_VERSION,
    },
    storage,
    generators: defaultGenerators,
  })
  return {
    db, storage, save, checkout, stripe, draftToken: access.token,
    advance: ms => { now = new Date(now.getTime() + ms) },
  }
}

async function callDraftGet({ db, storage, draftToken }) {
  const handler = createDraftHandler({ getDb: () => db, storage })
  const request = buildRequest('', {
    method: 'GET',
    headers: { authorization: `Bearer ${draftToken}` },
  })
  request.query = { id: draftId }
  const response = buildResponse()
  await handler(request, response)
  return response
}

async function callCheckout({ db, storage, stripe, draftToken }) {
  const handler = createCheckoutHandler({
    getDb: () => db,
    getStripeClient: () => stripe,
    resolveSiteUrl: () => 'https://leanwebsite.example',
    storage,
    generators: defaultGenerators,
  })
  const request = buildRequest({
    builder: 'social-audio',
    package: 'social-audio',
    draftId,
    draftToken,
    licenseConsent: true,
    licenseVersion: SOCIAL_AUDIO_LICENSE_VERSION,
  }, { headers: { 'content-type': 'application/json' } })
  const response = buildResponse()
  await handler(request, response)
  return response
}

function setReservation({ db }, { key = `drafts/${draftId}/content-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, expired }) {
  const state = db.socialAudioDraftStorage.get(draftId)
  state.pending_storage_key = key
  state.pending_expected_storage_key = db.drafts[0].storage_key ?? null
  state.pending_operation_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  state.pending_until = new Date(db.now().getTime() + (expired ? -1 : 120_000))
  return { ...state }
}

test('Social Audio keeps only the current and immediately previous saved states', async () => {
  const { db, storage, save } = harness()
  const first = await save('A')
  assert.equal(db.drafts[0].storage_key, first.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, null)

  const second = await save('B')
  assert.equal(db.drafts[0].storage_key, second.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)
  assert.ok(storage.objects.has(first.key))
  assert.ok(storage.objects.has(second.key))

  const third = await save('C')
  assert.equal(db.drafts[0].storage_key, third.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, second.key)
  assert.equal(storage.objects.has(first.key), false)
  assert.ok(storage.objects.has(second.key))
  assert.ok(storage.objects.has(third.key))

  const fourth = await save('D')
  assert.equal(db.drafts[0].storage_key, fourth.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, third.key)
  assert.deepEqual(new Set(storage.objects.keys()), new Set([third.key, fourth.key]))
})

test('failed R2 writes leave the two published references untouched', async () => {
  const { db, storage, save } = harness()
  const first = await save('A')
  const second = await save('B')
  storage.failPut = true

  await assert.rejects(save('failed'))
  assert.equal(db.drafts[0].storage_key, second.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)
  assert.ok(storage.objects.has(first.key))
  assert.ok(storage.objects.has(second.key))
  assert.equal(db.socialAudioDraftStorage.get(draftId).pending_storage_key, null)
})

test('an ambiguous failed R2 write is queued and not deleted until its save window expires', async () => {
  const { db, storage, save, advance } = harness()
  const first = await save('A')
  const second = await save('B')
  const put = storage.putObject
  let candidate
  storage.putObject = async (key, ...args) => {
    candidate = key
    await put(key, ...args)
    throw new Error('write response lost after object was stored')
  }

  await assert.rejects(save('ambiguous'))
  assert.equal(db.drafts[0].storage_key, second.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)
  assert.ok(storage.objects.has(candidate))
  const queued = db.socialAudioDraftCleanup.get(`${draftId}:${candidate}`)
  assert.ok(queued)
  assert.ok(queued.eligible_after > db.now())

  storage.putObject = put
  await save('before deadline')
  assert.ok(storage.objects.has(candidate))
  advance(24 * 60 * 60 * 1000 + 1)
  await save('after deadline')
  assert.equal(storage.objects.has(candidate), false)
})

test('an interrupted database commit is durably recoverable without losing published states', async () => {
  const { db, storage, save, advance } = harness()
  const first = await save('A')
  const second = await save('B')
  db.failNextSocialAudioCommit = true

  await assert.rejects(save('interrupted'), /commit failure/)
  const pending = db.socialAudioDraftStorage.get(draftId).pending_storage_key
  assert.ok(storage.objects.has(pending))
  assert.equal(db.drafts[0].storage_key, second.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)

  advance(2 * 60 * 1000 + 1)
  const third = await save('C')
  assert.equal(storage.objects.has(pending), true)
  const staleCleanup = db.socialAudioDraftCleanup.get(`${draftId}:${pending}`)
  assert.ok(staleCleanup)
  assert.ok(staleCleanup.eligible_after > db.now())
  assert.equal(db.drafts[0].storage_key, third.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, second.key)

  advance(24 * 60 * 60 * 1000 + 1)
  await save('D')
  assert.equal(storage.objects.has(pending), false)
})

test('failed R2 deletes are durable and do not invalidate a successful save', async () => {
  const { db, storage, save } = harness()
  const first = await save('A')
  const second = await save('B')
  storage.failDelete = true

  const third = await save('C')
  assert.equal(db.drafts[0].storage_key, third.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, second.key)
  assert.ok(storage.objects.has(first.key))
  assert.ok(storage.deleteSignals.at(-1) instanceof AbortSignal)
  assert.ok([...db.socialAudioDraftCleanup.values()].some(item => item.storage_key === first.key))

  storage.failDelete = false
  const fourth = await save('D')
  assert.equal(db.drafts[0].storage_key, fourth.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, third.key)
  assert.deepEqual(new Set(storage.objects.keys()), new Set([third.key, fourth.key]))
  assert.equal(db.socialAudioDraftCleanup.size, 0)
})

test('an aborted cleanup delete keeps its durable queue row for retry', async () => {
  const { db, storage, save } = harness()
  const first = await save('A')
  await save('B')
  const originalDelete = storage.deleteObject
  let receivedSignal
  storage.deleteObject = async (key, options) => {
    receivedSignal = options.signal
    const error = new Error('simulated delete abort')
    error.name = 'AbortError'
    throw error
  }

  await save('C')
  assert.ok(receivedSignal instanceof AbortSignal)
  assert.ok(storage.objects.has(first.key))
  assert.ok([...db.socialAudioDraftCleanup.values()].some(item => item.storage_key === first.key))

  storage.deleteObject = originalDelete
  await save('D')
  assert.equal(storage.objects.has(first.key), false)
})

test('a locked Social Audio draft cannot rotate or delete its saved states', async () => {
  const { db, storage, save } = harness()
  const first = await save('A')
  const second = await save('B')
  db.drafts[0].status = 'locked'

  await assert.rejects(save('C'), error => error.statusCode === 409)
  assert.equal(db.drafts[0].storage_key, second.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)
  assert.ok(storage.objects.has(first.key))
  assert.ok(storage.objects.has(second.key))
})

test('read leases defer deletion until the current R2 read completes', async () => {
  const { db, storage, save } = harness()
  await save('A')
  const second = await save('B')
  const draft = { ...db.drafts[0], builder_slug: 'social-audio' }
  let releaseRead
  let readStarted
  const readBarrier = new Promise(resolve => { releaseRead = resolve })
  const started = new Promise(resolve => { readStarted = resolve })
  const get = async (key, options) => {
    readStarted()
    await readBarrier
    return storage.getObject(key, options)
  }
  const pendingRead = getDraftContentObject({
    sql: db, get, remove: storage.deleteObject, draft,
  })
  await started

  await save('C')
  await save('D')
  assert.ok(storage.objects.has(second.key))
  assert.ok([...db.socialAudioDraftCleanup.values()].some(item => item.storage_key === second.key))

  releaseRead()
  const object = await pendingRead
  assert.equal(JSON.parse(object.body.toString()).value, 'B')
  assert.equal(storage.objects.has(second.key), false)
  assert.equal(db.socialAudioDraftCleanup.size, 0)
})

test('pre-migration Social Audio drafts lazily acquire state without losing their current object', async () => {
  const { db, storage, save } = harness()
  const current = await save('legacy current')
  db.socialAudioDraftStorage.delete(draftId)

  const object = await getDraftContentObject({
    sql: db,
    get: storage.getObject,
    remove: storage.deleteObject,
    draft: { ...db.drafts[0], builder_slug: 'social-audio' },
  })

  assert.equal(JSON.parse(object.body.toString()).value, 'legacy current')
  assert.equal(db.drafts[0].storage_key, current.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, null)
})

test('Draft GET recovers an expired reservation and returns the last published configuration', async () => {
  const context = harness()
  const current = await context.save('published')
  const reservation = setReservation(context, { expired: true })

  const response = await callDraftGet(context)
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.body.data, { value: 'published' })
  assert.equal(context.db.socialAudioDraftStorage.get(draftId).pending_operation_id, null)
  assert.ok([...context.db.socialAudioDraftCleanup.values()].some(item => item.storage_key === reservation.pending_storage_key
    && item.eligible_after > context.db.now()))
  assert.notEqual(reservation.pending_storage_key, current.key)
  assert.equal(context.storage.deleteCalls, 0)
})

test('Checkout recovers an expired reservation and snapshots the published configuration', async () => {
  const context = harness()
  const config = audioConfig(1)
  await saveDraftContent({
    sql: context.db, put: context.storage.putObject, remove: context.storage.deleteObject,
    draftId, draftToken: context.draftToken, body: Buffer.from(JSON.stringify(config)),
    contentType: 'application/json',
  })
  setReservation(context, { expired: true })

  const result = await context.checkout()
  assert.ok(result.url.startsWith('https://checkout.stripe.com/'))
  assert.equal(context.db.socialAudioDraftStorage.get(draftId).pending_operation_id, null)
  assert.ok([...context.db.socialAudioDraftCleanup.values()].some(item => item.eligible_after > context.db.now()))
  assert.deepEqual(JSON.parse(context.storage.objects.get(context.db.orders[0].snapshot_key).body), config)
})

test('Checkout returns conflict while a Social Audio save is active and creates no order', async () => {
  const context = harness()
  await saveDraftContent({
    sql: context.db, put: context.storage.putObject, remove: context.storage.deleteObject,
    draftId, draftToken: context.draftToken, body: Buffer.from(JSON.stringify(audioConfig(1))),
    contentType: 'application/json',
  })
  setReservation(context, { expired: false })

  const response = await callCheckout(context)
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.error, 'A draft save is in progress')
  assert.equal(context.db.orders.length, 0)
  assert.equal(context.stripe.createCalls, 0)
})

test('an unexpectedly missing R2 object is an internal storage error, not an empty draft', async () => {
  const context = harness()
  const current = await context.save('saved')
  context.storage.objects.delete(current.key)

  const response = await callDraftGet(context)
  assert.equal(response.statusCode, 500)
  assert.equal(response.body.error, 'Saved draft content is unavailable')
  const checkout = await callCheckout(context)
  assert.equal(checkout.statusCode, 500)
  assert.equal(checkout.body.error, 'Saved draft content is unavailable')
})

test('a failed read-lease release is logged without failing the successful GET', async () => {
  const context = harness()
  await context.save('readable')
  context.db.failNextSocialAudioRelease = true
  const previousError = console.error
  const logged = []
  console.error = message => logged.push(message)
  try {
    const response = await callDraftGet(context)
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.body.data, { value: 'readable' })
  } finally {
    console.error = previousError
  }
  assert.deepEqual(logged, ['social audio draft read lease release failed'])
  assert.equal(context.db.socialAudioDraftReads.size, 1)
})

test('parallel saves cannot publish over an active save or delete a valid state', async () => {
  const { db, storage, save } = harness()
  const first = await save('A')
  const second = await save('B')
  const originalPut = storage.putObject
  let releaseWrite
  let writeStarted
  const writeBarrier = new Promise(resolve => { releaseWrite = resolve })
  const started = new Promise(resolve => { writeStarted = resolve })
  storage.putObject = async (...args) => {
    writeStarted()
    await writeBarrier
    return originalPut(...args)
  }

  const firstSave = save('C')
  await started
  await assert.rejects(save('D'), error => error.statusCode === 409)
  assert.equal(db.drafts[0].storage_key, second.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)
  assert.ok(storage.objects.has(first.key))
  assert.ok(storage.objects.has(second.key))

  releaseWrite()
  await firstSave
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, second.key)
  assert.ok(storage.objects.has(second.key))
})

test('a checkout read is refused while a newer Social Audio save is in flight', async () => {
  const { db, storage, save } = harness()
  await save('A')
  const originalPut = storage.putObject
  let releaseWrite
  let writeStarted
  const writeBarrier = new Promise(resolve => { releaseWrite = resolve })
  const started = new Promise(resolve => { writeStarted = resolve })
  storage.putObject = async (...args) => {
    writeStarted()
    await writeBarrier
    return originalPut(...args)
  }
  const pendingSave = save('B')
  await started

  await assert.rejects(getDraftContentObject({
    sql: db,
    get: storage.getObject,
    remove: storage.deleteObject,
    draft: { ...db.drafts[0], builder_slug: 'social-audio' },
  }), error => error.statusCode === 409)
  assert.equal(db.socialAudioDraftReads.size, 0)

  releaseWrite()
  await pendingSave
  const current = await getDraftContentObject({
    sql: db,
    get: storage.getObject,
    remove: storage.deleteObject,
    draft: { ...db.drafts[0], builder_slug: 'social-audio' },
  })
  assert.equal(JSON.parse(current.body.toString()).value, 'B')
})

test('a delayed save cannot overwrite a newer state loaded after its request began', async () => {
  const { db, storage, save } = harness()
  const first = await save('A')
  const originalQuery = db.query
  let releaseLoad
  let loadedDraft
  const loadBarrier = new Promise(resolve => { releaseLoad = resolve })
  const loaded = new Promise(resolve => { loadedDraft = resolve })
  let delayed = false
  db.query = async (statement, args) => {
    const result = await originalQuery(statement, args)
    if (!delayed && statement.includes('SELECT d.id, d.status, d.storage_key')) {
      delayed = true
      loadedDraft()
      await loadBarrier
    }
    return result
  }
  const staleSave = save('stale')
  await loaded
  db.query = originalQuery
  const newer = await save('newer')
  releaseLoad()

  await assert.rejects(staleSave, error => error.statusCode === 409)
  assert.equal(db.drafts[0].storage_key, newer.key)
  assert.equal(db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)
  assert.deepEqual(new Set(storage.objects.keys()), new Set([first.key, newer.key]))
})

test('a late save re-queues only its unused key after stale recovery', async () => {
  const context = harness()
  const first = await context.save('A')
  const put = context.storage.putObject
  let releasePut
  let putStarted
  const putBarrier = new Promise(resolve => { releasePut = resolve })
  const started = new Promise(resolve => { putStarted = resolve })
  let lateKey
  context.storage.putObject = async (key, body, options) => {
    if (JSON.parse(body.toString()).value === 'late-return') {
      lateKey = key
      putStarted()
      await putBarrier
    }
    return put(key, body, options)
  }

  const lateSave = context.save('late-return')
  await started
  context.advance(2 * 60 * 1000 + 1)
  context.storage.putObject = put
  const newer = await context.save('newer')
  assert.equal(context.storage.objects.has(lateKey), false)
  assert.ok(context.db.socialAudioDraftCleanup.get(`${draftId}:${lateKey}`).eligible_after > context.db.now())

  releasePut()
  await assert.rejects(lateSave, error => error.statusCode === 409)
  assert.ok(context.storage.objects.has(lateKey))
  assert.equal(context.db.drafts[0].storage_key, newer.key)
  assert.equal(context.db.socialAudioDraftStorage.get(draftId).previous_storage_key, first.key)
  const lateCleanup = context.db.socialAudioDraftCleanup.get(`${draftId}:${lateKey}`)
  assert.ok(lateCleanup)
  assert.ok(lateCleanup.eligible_after > context.db.now())

  context.advance(24 * 60 * 60 * 1000 + 1)
  await context.save('after-late')
  assert.equal(context.storage.objects.has(lateKey), false)
  assert.notEqual(context.db.drafts[0].storage_key, lateKey)
  assert.notEqual(context.db.socialAudioDraftStorage.get(draftId).previous_storage_key, lateKey)
})

test('an abandon attempt never queues a key still referenced as current or previous', async () => {
  const context = harness()
  const previous = await context.save('previous')
  const current = await context.save('current')
  for (const key of [current.key, previous.key]) {
    await context.db.query('/* social-audio-draft-save-abandon */', [
      draftId, key, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    ])
  }

  assert.equal(context.db.socialAudioDraftCleanup.has(`${draftId}:${current.key}`), false)
  assert.equal(context.db.socialAudioDraftCleanup.has(`${draftId}:${previous.key}`), false)
  assert.equal(context.db.drafts[0].storage_key, current.key)
  assert.equal(context.db.socialAudioDraftStorage.get(draftId).previous_storage_key, previous.key)
})

test('checkout snapshots the leased final configuration while later saves rotate draft files', async () => {
  const { db, storage, draftToken } = harness()
  const config = seed => ({
    rhythm: 'bounce', kit: 'lofi', melodyMode: 'original', melodySound: 'BabyDoctor.wav',
    melodySeed: seed, chordMode: 0, cleanUp: false, repeatRate: 0, repeatStep: 0,
    repeatCount: 0, kitPitch: 0, vibrato: 0, pitchTarget: 'kit', energy: 0.65,
    bass: 0, space: 0, melody: 0.55, saturation: 0, release: 1,
  })
  const saveConfig = value => saveDraftContent({
    sql: db, put: storage.putObject, remove: storage.deleteObject,
    draftId, draftToken, body: Buffer.from(JSON.stringify(value)), contentType: 'application/json',
  })
  await saveConfig(config(1))
  const selected = config(2)
  const selectedBytes = Buffer.from(JSON.stringify(selected))
  const second = await saveConfig(selected)

  let releaseRead
  let readStarted
  const readBarrier = new Promise(resolve => { releaseRead = resolve })
  const started = new Promise(resolve => { readStarted = resolve })
  const getObject = async (key, options) => {
    readStarted()
    await readBarrier
    return storage.getObject(key, options)
  }
  const stripe = createFakeStripe()
  const checkout = createCheckoutSession({
    sql: db,
    stripe,
    siteUrl: 'https://leanwebsite.example',
    request: {
      builderSlug: 'social-audio', packageCode: 'social-audio', draftId, draftToken,
      licenseConsent: true, licenseVersion: SOCIAL_AUDIO_LICENSE_VERSION,
    },
    storage: { ...storage, getObject },
  })
  await started

  await saveConfig(config(3))
  await saveConfig(config(4))
  assert.ok(storage.objects.has(second.key))
  assert.ok([...db.socialAudioDraftCleanup.values()].some(item => item.storage_key === second.key))

  releaseRead()
  const result = await checkout
  assert.ok(result.url.startsWith('https://checkout.stripe.com/'))
  const order = db.orders[0]
  assert.equal(order.snapshot_sha256, createHash('sha256').update(selectedBytes).digest('hex'))
  assert.deepEqual(storage.objects.get(order.snapshot_key).body, selectedBytes)
  assert.equal(storage.objects.has(second.key), false)
})

test('the migration adds Social Audio-only state, cleanup, and read-lease tables', async () => {
  const sql = await readFile(new URL('../db/migrations/0009_social_audio_draft_history.sql', import.meta.url), 'utf8')
  assert.match(sql, /CREATE TABLE social_audio_draft_storage/)
  assert.match(sql, /previous_storage_key text/)
  assert.match(sql, /pending_storage_key text/)
  assert.match(sql, /pending_expected_storage_key text/)
  assert.match(sql, /CREATE TABLE social_audio_draft_cleanup/)
  assert.match(sql, /eligible_after timestamptz NOT NULL DEFAULT now\(\)/)
  assert.match(sql, /CREATE TABLE social_audio_draft_read_leases/)
  assert.match(sql, /ON DELETE RESTRICT/i)
  assert.match(sql, /linked_builder_slug IS DISTINCT FROM 'social-audio'/)
  assert.match(sql, /CREATE FUNCTION social_audio_draft_key_write_guard/)
  assert.match(sql, /pending_expected_storage_key IS NOT DISTINCT FROM OLD\.storage_key/)
  assert.doesNotMatch(sql, /\b(?:DROP|TRUNCATE|DELETE FROM drafts)\b/i)
})

test('multi-row Social Audio SQL materializes draft locks before state-row locks', async () => {
  const source = await readFile(new URL('../api/_lib/drafts.js', import.meta.url), 'utf8')
  for (const name of [
    'RECOVER_STALE_SOCIAL_AUDIO_SAVE_SQL',
    'RESERVE_SOCIAL_AUDIO_SAVE_SQL',
    'COMMIT_SOCIAL_AUDIO_SAVE_SQL',
    'ABANDON_SOCIAL_AUDIO_SAVE_SQL',
    'CLAIM_SOCIAL_AUDIO_READ_SQL',
  ]) {
    const start = source.indexOf(`const ${name} =`)
    const firstTick = source.indexOf('`', start)
    const end = source.indexOf('`', firstTick + 1)
    const statement = source.slice(firstTick + 1, end)
    const draftLock = statement.indexOf('FOR UPDATE OF d')
    const stateGuard = statement.indexOf('state_guard AS MATERIALIZED')
    const stateLock = statement.indexOf('FOR UPDATE OF s')

    assert.ok(draftLock >= 0, `${name} locks the draft first`)
    assert.ok(stateGuard > draftLock, `${name} depends on draft_guard before state_guard`)
    assert.ok(stateLock > stateGuard, `${name} locks the state row second`)
  }

  assert.match(source, /pending_expected_storage_key IS NOT DISTINCT FROM d\.old_current/)
  assert.match(source, /d\.storage_key IS NOT DISTINCT FROM s\.pending_expected_storage_key/)
  assert.match(source, /CLEANUP_BATCH_SIZE = 3/)
  assert.match(source, /CLEANUP_DELETE_TIMEOUT_MS = 2_000/)
  assert.match(source, /CLEANUP_TOTAL_TIMEOUT_MS = 8_000/)
  assert.match(source, /AbortSignal\.any\(/)

  const storage = await readFile(new URL('../api/_lib/storage.js', import.meta.url), 'utf8')
  assert.match(storage, /export async function deleteObject\(key, \{ signal \} = \{\}\)/)
  assert.match(storage, /DeleteObjectCommand\(\{ Bucket: bucket, Key: key \}\), \{ abortSignal: signal \}/)
})
