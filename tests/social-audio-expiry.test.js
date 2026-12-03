import assert from 'node:assert/strict'
import test from 'node:test'
import { formatSocialAudioExpiry, startSocialAudioExpiryMonitor } from '../src/social-audio-expiry.js'

const expiry = '2026-03-29T12:34:56.000Z'
const status = (time, expired = false) => ({
  status: 'paid',
  package: { code: 'social-audio' },
  downloadAvailable: !expired,
  downloadExpired: expired,
  downloadExpiresAt: expiry,
  serverTime: time,
})
const flush = () => new Promise(resolve => setImmediate(resolve))

function harness(initial, getStatus) {
  const timers = new Map()
  let nextTimer = 0
  let listener
  let redirects = 0
  const errors = []
  const visibilityTarget = {
    visibilityState: 'visible',
    addEventListener(type, fn) { assert.equal(type, 'visibilitychange'); listener = fn },
    removeEventListener(type, fn) { assert.equal(type, 'visibilitychange'); if (listener === fn) listener = null },
  }
  const stop = startSocialAudioExpiryMonitor(initial, {
    getStatus,
    onExpired: () => { redirects++ },
    onError: error => errors.push(error.message),
    setTimer: (fn, delay) => { const id = ++nextTimer; timers.set(id, { fn, delay }); return id },
    clearTimer: id => timers.delete(id),
    visibilityTarget,
  })
  return {
    stop, errors, timers, visibilityTarget,
    get redirects() { return redirects },
    visible() { listener?.() },
    tick() {
      assert.equal(timers.size, 1)
      const [id, timer] = timers.entries().next().value
      timers.delete(id)
      timer.fn()
      return timer.delay
    },
  }
}

test('expiry is formatted in German using the browser local time zone', () => {
  const input = status('2026-03-28T12:34:56.000Z')
  const expected = new Intl.DateTimeFormat('de-DE', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit',
    minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  }).format(new Date(expiry))
  assert.equal(formatSocialAudioExpiry(input), expected)
  assert.throws(() => formatSocialAudioExpiry({ ...input, downloadExpiresAt: null }), /Downloadfrist/)
})

test('open page checks server immediately, at the deadline, and redirects only on confirmed expiry', async () => {
  let current = status('2026-03-29T12:34:55.999Z')
  let checks = 0
  const monitor = harness(status('2026-03-28T12:34:56.000Z'), async () => { checks++; return current })
  await flush()
  assert.equal(checks, 1)
  assert.equal(monitor.redirects, 0)
  current = status(expiry, true)
  assert.equal(monitor.tick(), 100)
  await flush()
  assert.equal(checks, 2)
  assert.equal(monitor.redirects, 1)
  assert.equal(monitor.timers.size, 0)
  monitor.visible()
  await flush()
  assert.equal(checks, 2)
})

test('visibility change rechecks the server and errors are reported and retried', async () => {
  let current = status('2026-03-28T12:34:56.000Z')
  let fail = true
  const monitor = harness(current, async () => {
    if (fail) throw new Error('offline')
    return current
  })
  await flush()
  assert.deepEqual(monitor.errors, ['offline'])
  assert.equal(monitor.redirects, 0)
  fail = false
  assert.equal(monitor.tick(), 30000)
  await flush()
  assert.equal(monitor.redirects, 0)
  current = status(expiry, true)
  monitor.visible()
  await flush()
  assert.equal(monitor.redirects, 1)
  assert.equal(monitor.timers.size, 0)
})
