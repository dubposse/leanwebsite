import assert from 'node:assert/strict'
import test from 'node:test'
import { getConfiguredStripeLivemode } from '../api/_lib/stripe.js'

test('Stripe livemode is determined only from recognized configured credentials', () => {
  assert.equal(getConfiguredStripeLivemode({ STRIPE_SECRET_KEY: 'sk_live_placeholder' }), true)
  assert.equal(getConfiguredStripeLivemode({ STRIPE_SECRET_KEY: 'rk_live_placeholder' }), true)
  assert.equal(getConfiguredStripeLivemode({ STRIPE_SECRET_KEY: 'sk_test_placeholder' }), false)
  assert.equal(getConfiguredStripeLivemode({ STRIPE_SECRET_KEY: 'rk_test_placeholder' }), false)
  assert.equal(getConfiguredStripeLivemode({ STRIPE_SECRET_KEY: 'unknown' }), null)
  assert.equal(getConfiguredStripeLivemode({}), null)
})
