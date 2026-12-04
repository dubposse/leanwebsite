import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSocialAudioBuilderSession, startFreshSocialAudioDraft } from '../src/social-audio-builder.js'
import { readOrderCredentials, resolveOrderCompleteContext } from '../src/order-complete.js'

const draftKey = 'leanwebsite-social-audio-draft-v1'
const settingsKey = 'leanwebsite-social-audio-settings'
const orderKey = 'leanwebsite-social-audio-order-v1'
const oldReference = {
  draftId: '11111111-1111-4111-8111-111111111111',
  draftToken: 'A'.repeat(43),
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  }
}

test('builder refresh clears previous settings and draft reference but preserves order credentials', () => {
  const storage = memoryStorage({
    [draftKey]: JSON.stringify(oldReference),
    [settingsKey]: JSON.stringify({ rhythm: 'trap' }),
  })

  prepareSocialAudioBuilderSession(storage)

  assert.equal(storage.getItem(settingsKey), null)
  assert.equal(storage.getItem(draftKey), null)
  assert.deepEqual(JSON.parse(storage.getItem(orderKey)), oldReference)
  const context = resolveOrderCompleteContext('?checkout=success&builder=social-audio').context
  assert.deepEqual(readOrderCredentials(storage, context), oldReference)
})

test('normal builder startup creates a fresh draft after clearing prior design state', async () => {
  const storage = memoryStorage({
    [draftKey]: JSON.stringify(oldReference),
    [settingsKey]: JSON.stringify({ rhythm: 'trap' }),
  })
  const newReference = {
    draftId: '33333333-3333-4333-8333-333333333333',
    draftToken: 'C'.repeat(43),
  }
  const created = await startFreshSocialAudioDraft(storage, async suppliedStorage => {
    assert.equal(suppliedStorage, storage)
    suppliedStorage.setItem(draftKey, JSON.stringify(newReference))
    return newReference
  })

  assert.deepEqual(created, newReference)
  assert.equal(storage.getItem(settingsKey), null)
  assert.deepEqual(JSON.parse(storage.getItem(draftKey)), newReference)
  assert.deepEqual(JSON.parse(storage.getItem(orderKey)), oldReference)
})

test('builder refresh does not replace dedicated credentials for a paid order', () => {
  const paidReference = {
    draftId: '22222222-2222-4222-8222-222222222222',
    draftToken: 'B'.repeat(43),
  }
  const storage = memoryStorage({
    [draftKey]: JSON.stringify(oldReference),
    [orderKey]: JSON.stringify(paidReference),
    [settingsKey]: JSON.stringify({ rhythm: 'house' }),
  })

  prepareSocialAudioBuilderSession(storage)

  assert.deepEqual(JSON.parse(storage.getItem(orderKey)), paidReference)
  assert.deepEqual(readOrderCredentials(storage, resolveOrderCompleteContext('?builder=social-audio').context), paidReference)
})

test('legacy Social Audio order credentials still authorize Order Complete', () => {
  const storage = memoryStorage({ [draftKey]: JSON.stringify(oldReference) })
  const context = resolveOrderCompleteContext('?checkout=success&builder=social-audio').context

  assert.deepEqual(readOrderCredentials(storage, context), oldReference)
})
