import assert from 'node:assert/strict'
import test from 'node:test'
import { downloadPaidSocialAudio } from '../src/social-audio-builder.js'

const firstId = '11111111-1111-4111-8111-111111111111'
const secondId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

test('paid WAV downloads use the verified order UUID consistently', async () => {
  const originalFetch = globalThis.fetch
  const originalDocument = globalThis.document
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL
  const originalSetTimeout = globalThis.setTimeout
  const downloads = []
  const revoked = []
  const settings = { melodySeed: 93 }
  const credentials = { draftId: 'draft', draftToken: 'token' }
  const wav = new Blob(['wav'], { type: 'audio/wav' })
  let orderId = firstId
  let settingsCalls = 0
  let renderCalls = 0
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, '/api/orders/social-audio-download')
      assert.deepEqual(JSON.parse(options.body), credentials)
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ data: settings, orderId }),
      }
    }
    globalThis.document = {
      createElement(tag) {
        assert.equal(tag, 'a')
        return { click() { downloads.push({ href: this.href, filename: this.download }) } }
      },
    }
    URL.createObjectURL = value => {
      assert.equal(value, wav)
      return 'blob:audio'
    }
    URL.revokeObjectURL = value => revoked.push(value)
    globalThis.setTimeout = (callback, delay) => {
      assert.equal(delay, 10000)
      callback()
    }
    const audio = {
      setSettings(value) { assert.deepEqual(value, settings); settingsCalls += 1 },
      async getWav() { renderCalls += 1; return wav },
    }

    await downloadPaidSocialAudio(credentials, audio)
    await downloadPaidSocialAudio(credentials, audio)
    orderId = secondId.toUpperCase()
    await downloadPaidSocialAudio(credentials, audio)
    assert.deepEqual(downloads.map(item => item.filename), [
      `social-audio-${firstId}.wav`,
      `social-audio-${firstId}.wav`,
      `social-audio-${secondId}.wav`,
    ])
    assert.deepEqual(downloads.map(item => item.href), ['blob:audio', 'blob:audio', 'blob:audio'])
    assert.deepEqual(revoked, ['blob:audio', 'blob:audio', 'blob:audio'])
    assert.equal(settingsCalls, 3)
    assert.equal(renderCalls, 3)

    for (const invalid of [undefined, null, '', 'not-a-uuid', firstId.replace('-4', '-1'), '../' + firstId]) {
      orderId = invalid
      await assert.rejects(downloadPaidSocialAudio(credentials, audio), /Bestell-ID fehlt oder ist ungültig/)
    }
    assert.equal(settingsCalls, 3)
    assert.equal(renderCalls, 3)
    assert.equal(downloads.length, 3)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.document = originalDocument
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    globalThis.setTimeout = originalSetTimeout
  }
})

test('expired download redirects without rendering and other errors remain visible', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const redirects = []
  let code = 'download_expired'
  try {
    globalThis.window = { location: { assign: path => redirects.push(path) } }
    globalThis.fetch = async () => ({
      ok: false, status: 410, headers: { get: () => 'application/json' },
      json: async () => ({ code, error: 'Download nicht verfügbar' }),
    })
    const audio = { setSettings() { assert.fail('must not render') }, getWav() { assert.fail('must not render') } }
    await downloadPaidSocialAudio({}, audio)
    assert.deepEqual(redirects, ['/'])
    code = 'snapshot_corrupt'
    await assert.rejects(downloadPaidSocialAudio({}, audio), /Download nicht verfügbar/)
    assert.deepEqual(redirects, ['/'])
  } finally {
    globalThis.fetch = originalFetch
    globalThis.window = originalWindow
  }
})
