import { Readable } from 'node:stream'
import { BuilderValidationError, escapeHtml } from '../../api/_lib/generators.js'

// In-memory stand-ins for the Neon client and the Stripe SDK. The fake DB recognises the application's
// statements by distinctive fragments and mirrors the constraints the migrations add.
export const BUILDER = { id: 'b1', slug: 'artist-band', name: 'Artist & Band', active: true }

export function createFakeDb() {
  const db = {
    builders: [{ ...BUILDER }],
    drafts: [],
    orders: [],
    fulfillments: new Map(),
    licenses: new Map(),
    events: new Map(),
    socialAudioDraftStorage: new Map(),
    socialAudioDraftCleanup: new Map(),
    socialAudioDraftReads: new Map(),
    socialAudioSnapshotReads: new Map(),
    failNextWrite: false,
    failNextSocialAudioCommit: false,
    failNextSocialAudioRelease: false,
    failNextConsentWrite: false,
    failTransactionCommit: false,
    failFulfillmentWrite: false,
    queries: [],
    now: () => new Date(),
  }

  const failIfRequested = () => {
    if (db.failNextWrite) {
      db.failNextWrite = false
      throw new Error('simulated database failure')
    }
  }

  db.query = async (text, params = []) => {
    db.queries.push(text)

    if (text.includes('/* social-audio-order-insert */')) {
      failIfRequested()
      const [id, draftId, packageCode, amountCents, currency] = params
      const draft = db.drafts.find(item => item.id === draftId && item.status === 'draft')
      const state = db.socialAudioDraftStorage.get(draftId)
      if (!draft || state?.cleanup_started_at || state?.cleanup_completed_at || state?.cleanup_operation_id) return []
      if (db.orders.some(order => order.draft_id === draftId && order.status === 'pending')) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
      }
      db.orders.push({
        id, draft_id: draftId, package_code: packageCode, amount_cents: amountCents, currency,
        status: 'pending', stripe_checkout_session_id: null, snapshot_key: null,
        snapshot_sha256: null, snapshot_size: null, snapshot_content_type: null,
        stripe_payment_intent_id: null, customer_email: null, paid_at: null,
      })
      return [{ id }]
    }

    if (text.includes('INSERT INTO social_audio_snapshot_read_leases')) {
      const order = db.orders.find(item => item.id === params[0] && item.status === 'paid'
        && item.package_code === 'social-audio' && item.paid_at
        && db.now() < new Date(item.paid_at).getTime() + 24 * 60 * 60 * 1000)
      if (!order) return []
      db.socialAudioSnapshotReads.set(params[1], { order_id: order.id, lease_until: new Date(db.now().getTime() + 120000) })
      return [{ lease_id: params[1] }]
    }

    if (text.includes('DELETE FROM social_audio_snapshot_read_leases') && text.includes('WHERE lease_id = $1')) {
      db.socialAudioSnapshotReads.delete(params[0])
      return [{ lease_id: params[0] }]
    }

    if (text.includes('DELETE FROM social_audio_snapshot_read_leases')) {
      const expired = [...db.socialAudioSnapshotReads.entries()].filter(([, lease]) => lease.lease_until <= db.now())
      expired.forEach(([id]) => db.socialAudioSnapshotReads.delete(id))
      return expired.map(([lease_id]) => ({ lease_id }))
    }

    if (text.includes('/* social-audio-draft-state-init */')) {
      const draft = db.drafts.find(item => item.id === params[0] && item.status === 'draft')
      const builder = draft && db.builders.find(item => item.id === draft.builder_id)
      if (!draft || builder?.slug !== 'social-audio') return []
      if (!db.socialAudioDraftStorage.has(draft.id)) {
        db.socialAudioDraftStorage.set(draft.id, {
          previous_storage_key: null, pending_storage_key: null,
          pending_expected_storage_key: null,
          pending_operation_id: null, pending_until: null,
        })
      }
      return [{ draft_id: draft.id }]
    }

    if (text.includes('/* social-audio-draft-state-ensure */')) {
      const draft = db.drafts.find(item => item.id === params[0])
      const builder = draft && db.builders.find(item => item.id === draft.builder_id)
      if (!draft || builder?.slug !== 'social-audio') return []
      if (!db.socialAudioDraftStorage.has(draft.id)) {
        db.socialAudioDraftStorage.set(draft.id, {
          previous_storage_key: null, pending_storage_key: null,
          pending_expected_storage_key: null,
          pending_operation_id: null, pending_until: null,
        })
      }
      return [{ draft_id: draft.id }]
    }

    if (text.includes('/* social-audio-draft-recover-stale */')) {
      const state = db.socialAudioDraftStorage.get(params[0])
      if (state?.pending_storage_key && state.pending_until <= db.now()) {
        db.socialAudioDraftCleanup.set(`${params[0]}:${state.pending_storage_key}`, {
          draft_id: params[0], storage_key: state.pending_storage_key,
          created_at: db.now(), eligible_after: new Date(db.now().getTime() + 24 * 60 * 60 * 1000),
        })
        Object.assign(state, {
          pending_storage_key: null, pending_expected_storage_key: null,
          pending_operation_id: null, pending_until: null,
        })
      }
      return []
    }

    if (text.includes('/* social-audio-draft-save-reserve */')) {
      const draft = db.drafts.find(item => item.id === params[0] && item.status === 'draft')
      const builder = draft && db.builders.find(item => item.id === draft.builder_id)
      const state = db.socialAudioDraftStorage.get(params[0])
      if (!draft || (draft.storage_key ?? null) !== params[3] || !state
        || builder?.slug !== 'social-audio' || state.pending_operation_id) return []
      Object.assign(state, {
        pending_storage_key: params[1], pending_expected_storage_key: params[3],
        pending_operation_id: params[2],
        pending_until: new Date(db.now().getTime() + 2 * 60 * 1000),
      })
      return [{ draft_id: params[0] }]
    }

    if (text.includes('/* social-audio-draft-save-commit */')) {
      if (db.failNextSocialAudioCommit) {
        db.failNextSocialAudioCommit = false
        throw new Error('simulated Social Audio commit failure')
      }
      const draft = db.drafts.find(item => item.id === params[0] && item.status === 'draft')
      const state = db.socialAudioDraftStorage.get(params[0])
      if (!draft || !state || state.pending_storage_key !== params[1]
        || state.pending_operation_id !== params[2]
        || (draft.storage_key ?? null) !== (state.pending_expected_storage_key ?? null)
        || state.pending_until <= db.now()) return []
      const oldest = state.previous_storage_key
      state.previous_storage_key = draft.storage_key ?? null
      draft.storage_key = params[1]
      Object.assign(state, {
        pending_storage_key: null, pending_expected_storage_key: null,
        pending_operation_id: null, pending_until: null,
      })
      if (oldest && oldest !== params[1]) {
        db.socialAudioDraftCleanup.set(`${params[0]}:${oldest}`, {
          draft_id: params[0], storage_key: oldest, created_at: db.now(), eligible_after: db.now(),
        })
      }
      return [{ id: draft.id }]
    }

    if (text.includes('/* social-audio-draft-save-abandon */')) {
      const draft = db.drafts.find(item => item.id === params[0])
      const state = db.socialAudioDraftStorage.get(params[0])
      if (!draft || !state || draft.storage_key === params[1]
        || state.previous_storage_key === params[1]
        || (state.pending_storage_key === params[1] && state.pending_operation_id !== params[2])) return []
      if (state.pending_storage_key === params[1] && state.pending_operation_id === params[2]) {
        Object.assign(state, {
          pending_storage_key: null, pending_expected_storage_key: null,
          pending_operation_id: null, pending_until: null,
        })
      }
      const cleanupKey = `${params[0]}:${params[1]}`
      const queued = db.socialAudioDraftCleanup.get(cleanupKey)
      const eligibleAfter = new Date(db.now().getTime() + 24 * 60 * 60 * 1000)
      db.socialAudioDraftCleanup.set(cleanupKey, {
        ...(queued ?? {}),
        draft_id: params[0], storage_key: params[1], created_at: db.now(),
        eligible_after: queued?.eligible_after > eligibleAfter ? queued.eligible_after : eligibleAfter,
      })
      return [{ storage_key: params[1] }]
    }

    if (text.includes('/* social-audio-draft-cleanup-select */')) {
      const draft = db.drafts.find(item => item.id === params[0])
      const state = db.socialAudioDraftStorage.get(params[0])
      if (!draft || !state) return []
      return [...db.socialAudioDraftCleanup.values()]
        .filter(item => item.draft_id === params[0]
          && item.storage_key !== draft.storage_key
          && item.storage_key !== state.previous_storage_key
          && item.storage_key !== state.pending_storage_key
          && item.eligible_after <= db.now()
          && ![...db.socialAudioDraftReads.values()].some(lease =>
            lease.draft_id === params[0] && lease.storage_key === item.storage_key && lease.lease_until > db.now()))
        .slice(0, params[1])
        .map(item => ({ storage_key: item.storage_key }))
    }

    if (text.includes('/* social-audio-draft-cleanup-delete */')) {
      const draft = db.drafts.find(item => item.id === params[0])
      const state = db.socialAudioDraftStorage.get(params[0])
      const key = `${params[0]}:${params[1]}`
      const leased = [...db.socialAudioDraftReads.values()].some(lease =>
        lease.draft_id === params[0] && lease.storage_key === params[1] && lease.lease_until > db.now())
      if (draft && state && draft.storage_key !== params[1]
        && state.previous_storage_key !== params[1] && state.pending_storage_key !== params[1]
        && !leased && db.socialAudioDraftCleanup.get(key)?.eligible_after <= db.now()
        && db.socialAudioDraftCleanup.delete(key)) {
        return [{ storage_key: params[1] }]
      }
      return []
    }

    if (text.includes('/* social-audio-draft-read-claim */')) {
      const draft = db.drafts.find(item => item.id === params[0])
      const builder = draft && db.builders.find(item => item.id === draft.builder_id)
      const state = db.socialAudioDraftStorage.get(params[0])
      if (!draft || builder?.slug !== 'social-audio' || !state) return []
      if (state.pending_operation_id) return [{ read_state: 'saving', storage_key: null }]
      if (!draft.storage_key) return [{ read_state: 'empty', storage_key: null }]
      db.socialAudioDraftReads.set(params[1], {
        draft_id: draft.id, storage_key: draft.storage_key,
        lease_until: new Date(db.now().getTime() + 2 * 60 * 1000),
      })
      return [{ read_state: 'leased', storage_key: draft.storage_key }]
    }

    if (text.includes('/* social-audio-draft-read-release */')) {
      if (db.failNextSocialAudioRelease) {
        db.failNextSocialAudioRelease = false
        throw new Error('simulated lease release failure')
      }
      db.socialAudioDraftReads.delete(params[0])
      return [{ draft_id: params[0] }]
    }

    if (text.includes('SELECT license_version, license_text_sha256, accepted_at')) {
      const license = db.licenses.get(params[0])
      return license ? [{ ...license }] : []
    }
    if (text.includes('INSERT INTO social_audio_licenses')) {
      if (db.failNextConsentWrite) {
        db.failNextConsentWrite = false
        throw new Error('simulated consent failure')
      }
      const [id, version, sha256] = params
      const order = db.orders.find(o => o.id === id && o.status === 'pending' && !o.stripe_checkout_session_id)
      if (!order) return []
      if (db.licenses.has(id)) throw Object.assign(new Error('duplicate license'), { code: '23505' })
      db.licenses.set(id, { license_version: version, license_text_sha256: sha256, accepted_at: db.now(),
        status: 'pending', attempt_count: 0, pdf_sha256: null, pdf_size: null })
      return [{ order_id: id }]
    }
    if (text.includes('WITH paid AS')) {
      failIfRequested()
      const [id, amount, currency, intent, email, eventId, eventType] = params
      const order = db.orders.find(
        (o) =>
          o.id === id && (o.status === 'pending' || (o.status === 'failed' && o.package_code === 'social-audio'))
            && o.amount_cents === amount && o.currency === currency && o.snapshot_key,
      )

      if (order) {
        order.status = 'paid'
        order.paid_at = db.now()
        order.stripe_payment_intent_id ??= intent
        order.customer_email ??= email
        const draft = db.drafts.find((d) => d.id === order.draft_id)
        if (draft?.status === 'draft') draft.status = 'locked'
      }

      if (db.events.has(eventId)) return []

      const outcome = order ? 'paid' : 'unchanged'
      db.events.set(eventId, {
        type: eventType,
        order_id: id,
        outcome,
        review_reason: order ? null : 'order_changed_concurrently',
        processed_at: new Date(),
      })
      return [{ outcome }]
    }

    if (text.includes('INSERT INTO stripe_events')) {
      failIfRequested()
      const [id, type, orderId, outcome, reviewReason] = params

      if (!db.events.has(id)) {
        db.events.set(id, { type, order_id: orderId, outcome, review_reason: reviewReason, processed_at: new Date() })
      }

      return []
    }

    if (text.includes('FROM stripe_events e LEFT JOIN orders')) {
      const event = db.events.get(params[0])
      const order = event && db.orders.find(item => item.id === event.order_id)
      return event ? [{ ...event, package_code: order?.package_code ?? null }] : []
    }

    if (text.includes('FROM orders WHERE stripe_checkout_session_id')) {
      return db.orders.filter((o) => o.stripe_checkout_session_id === params[0]).map((o) => ({ ...o }))
    }

    if (text.includes('WITH editable_order AS MATERIALIZED')) {
      if (db.failFulfillmentWrite) {
        db.failFulfillmentWrite = false
        throw new Error('simulated fulfillment failure')
      }

      const [draftId, packageCode, orderId] = params
      const order = db.orders.find(
        (o) =>
          o.draft_id === draftId &&
          o.package_code === packageCode &&
          o.status === 'pending' &&
          !o.stripe_checkout_session_id &&
          (!orderId || o.id === orderId),
      )
      if (!order) return []

      const fulfillment = {}
      const columns = [
        'first_name',
        'last_name',
        'billing_street',
        'billing_postal_code',
        'billing_city',
        'billing_country_code',
        'communication_email',
        'desired_domain',
        'alternative_domain',
        'domain_holder_differs',
        'domain_holder_first_name',
        'domain_holder_last_name',
        'domain_holder_street',
        'domain_holder_postal_code',
        'domain_holder_city',
        'domain_holder_country_code',
        'domain_holder_email',
        'customer_type',
        'company_name',
        'domain_holder_type',
        'domain_holder_organization_name',
        'hostinger_consent_version',
        'hostinger_consented_at',
      ]
      columns.forEach((column, index) => {
        fulfillment[column] = params[index + 3]
      })
      fulfillment.fulfillment_status = db.fulfillments.get(order.id)?.fulfillment_status ?? 'pending'
      db.fulfillments.set(order.id, fulfillment)
      return [{ order_id: order.id }]
    }

    if (text.includes('LEFT JOIN order_fulfillment')) {
      const explicitOrder = text.includes('WHERE o.id = $1')
      const [first, second, packageCode] = params
      const order = explicitOrder
        ? db.orders.find(
            (o) =>
              o.id === first &&
              o.draft_id === second &&
              o.package_code === packageCode &&
              o.status === 'pending',
          )
        : db.orders
            .filter((o) => o.draft_id === first && o.package_code === second && o.status === 'pending')
            .sort((a, b) => b.created_at - a.created_at)[0]
      if (!order) return []

      return [{ order_id: order.id, ...(db.fulfillments.get(order.id) ?? {}) }]
    }

    if (text.includes('FROM order_fulfillment WHERE order_id')) {
      const fulfillment = db.fulfillments.get(params[0])
      return fulfillment ? [{ ...fulfillment }] : []
    }

    if (text.includes('FROM drafts d JOIN builders')) {
      const draft = db.drafts.find((d) => d.id === params[0])
      const builder = draft && db.builders.find((b) => b.id === draft.builder_id)

      return draft
        ? [
            {
              id: draft.id,
              status: draft.status,
              storage_key: draft.storage_key ?? null,
              updated_at: draft.updated_at ?? new Date('2026-01-01T00:00:00Z'),
              access_token_hash: draft.access_token_hash,
              builder_slug: builder.slug,
              builder_name: builder.name,
              builder_active: builder.active,
            },
          ]
        : []
    }

    if (text.includes('FROM orders o WHERE o.draft_id')) {
      const own = db.orders.filter((o) => o.draft_id === params[0])
      const ranked = [...own.filter((o) => o.status === 'paid'), ...own.filter((o) => o.status !== 'paid').reverse()]

      return ranked.slice(0, 1).map((o) => {
        const now = db.now()
        const expires = o.paid_at ? new Date(new Date(o.paid_at).getTime() + 24 * 60 * 60 * 1000) : null
        return {
          ...o,
          server_time: now,
          download_expires_at: expires,
          download_expired: expires ? now >= expires : null,
        }
      })
    }

    if (text.includes('FROM orders WHERE draft_id')) {
      return db.orders.filter((o) => o.draft_id === params[0] && ['pending', 'paid'].includes(o.status)).map((o) => ({ ...o }))
    }

    if (text.includes('INSERT INTO orders')) {
      failIfRequested()
      const [id, draftId, packageCode, amountCents, currency] = params
      const draft = db.drafts.find((item) => item.id === draftId && item.status === 'draft')

      if (!draft) return []
      if (db.orders.some((o) => o.draft_id === draftId && o.status === 'pending')) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
      }

      db.orders.push({
        id,
        draft_id: draftId,
        package_code: packageCode,
        amount_cents: amountCents,
        currency,
        status: 'pending',
        stripe_checkout_session_id: null,
        snapshot_key: null,
        snapshot_sha256: null,
        snapshot_size: null,
        snapshot_content_type: null,
        stripe_payment_intent_id: null,
        customer_email: null,
        paid_at: null,
      })
      return [{ id }]
    }

    if (text.includes('INSERT INTO drafts')) {
      failIfRequested()
      const builder = db.builders.find((b) => b.slug === params[0] && b.active)

      if (!builder) return []

      const id = `00000000-0000-4000-8000-${String(db.drafts.length + 1).padStart(12, '0')}`
      db.drafts.push({ id, builder_id: builder.id, status: 'draft', access_token_hash: params[1], storage_key: null })
      return [{ id }]
    }

    if (text.includes('UPDATE drafts SET storage_key')) {
      const draft = db.drafts.find((d) => d.id === params[0] && d.status === 'draft')

      if (!draft) return []

      draft.storage_key = params[1]
      return [{ id: draft.id }]
    }

    if (text.includes('SET snapshot_key')) {
      failIfRequested()
      const order = db.orders.find(
        (o) => o.id === params[0] && o.status === 'pending' && !o.snapshot_key && !o.stripe_checkout_session_id,
      )

      if (!order) return []

      ;[, order.snapshot_key, order.snapshot_sha256, order.snapshot_size, order.snapshot_content_type] = params
      return [{ id: order.id }]
    }

    if (text.includes('SET stripe_checkout_session_id')) {
      const order = db.orders.find((o) => o.id === params[0] && o.status === 'pending' && !o.stripe_checkout_session_id)
      const draft = order && db.drafts.find((d) => d.id === order.draft_id && d.status === 'draft')

      if (!order || !draft) return []

      // Mirrors orders_session_requires_snapshot.
      if (!order.snapshot_key) throw new Error('violates check constraint orders_session_requires_snapshot')
      failIfRequested()

      order.stripe_checkout_session_id = params[1]
      return [{ id: order.id }]
    }

    if (text.includes("SET status = 'failed'")) {
      const order = db.orders.find((o) => o.id === params[0] && o.status === 'pending')

      if (!order) return []
      if (text.includes("package_code = 'social-audio'")
        && (order.package_code !== 'social-audio'
          || (order.stripe_checkout_session_id ?? null) !== params[1]
          || (order.snapshot_key ?? null) !== params[2]
          || (order.snapshot_sha256 ?? null) !== params[3])) return []

      order.status = 'failed'
      return [{ id: order.id }]
    }

    if (text.includes('SELECT status, stripe_checkout_session_id')) {
      const order = db.orders.find((o) => o.id === params[0])
      return order ? [{ ...order }] : []
    }

    throw new Error(`unexpected statement: ${text.slice(0, 60)}`)
  }

  db.transaction = async callback => {
    const statements = callback({ query: (text, params) => ({ text, params }) })
    const staged = createFakeDb()
    staged.builders = structuredClone(db.builders)
    staged.drafts = structuredClone(db.drafts)
    staged.orders = structuredClone(db.orders)
    staged.licenses = structuredClone(db.licenses)
    staged.socialAudioDraftStorage = structuredClone(db.socialAudioDraftStorage)
    staged.socialAudioDraftCleanup = structuredClone(db.socialAudioDraftCleanup)
    staged.socialAudioDraftReads = structuredClone(db.socialAudioDraftReads)
    staged.now = db.now
    staged.failNextWrite = db.failNextWrite
    staged.failNextConsentWrite = db.failNextConsentWrite
    db.failNextWrite = false
    db.failNextConsentWrite = false
    const results = []
    for (const statement of statements) results.push(await staged.query(statement.text, statement.params))
    if (db.failTransactionCommit) {
      db.failTransactionCommit = false
      throw new Error('simulated transaction commit failure')
    }
    const inserted = results[0]?.[0]
    if (inserted) {
      const newOrder = staged.orders.find(order => order.id === inserted.id)
      if (db.orders.some(order => order.draft_id === newOrder.draft_id && order.status === 'pending')) {
        throw Object.assign(new Error('duplicate pending order'), { code: '23505' })
      }
      db.orders.push(newOrder)
      db.licenses.set(newOrder.id, staged.licenses.get(newOrder.id))
    }
    return results
  }

  return db
}

export function createFakeStripe() {
  const sessions = new Map()
  const byIdempotencyKey = new Map()
  const stripe = {
    sessions,
    createCalls: 0,
    failCreate: false,
    failExpire: false,
    checkout: {
      sessions: {
        async create(params, options) {
          stripe.createCalls += 1

          if (stripe.failCreate) throw Object.assign(new Error('stripe down'), { type: 'StripeConnectionError' })

          const existing = byIdempotencyKey.get(options.idempotencyKey)

          if (existing) {
            if (JSON.stringify(existing.params) !== JSON.stringify(params)) throw new Error('idempotency mismatch')
            return existing.session
          }

          const id = `cs_test_${sessions.size + 1}`
          const session = { id, url: `https://checkout.stripe.com/c/pay/${id}`, status: 'open', params, options }
          sessions.set(id, session)
          byIdempotencyKey.set(options.idempotencyKey, { params, session })
          return session
        },
        async retrieve(id) {
          return sessions.get(id)
        },
        async expire(id) {
          if (stripe.failExpire) throw new Error('cannot expire')
          sessions.get(id).status = 'expired'
          return sessions.get(id)
          return sessions.get(id)
        },
      },
    },
  }

  return stripe
}

export function buildRequest(body, { method = 'POST', headers = {} } = {}) {
  const raw = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  return Object.assign(Readable.from([Buffer.from(raw)]), { method, headers })
}

export function buildResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value
    },
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    },
    send(payload) {
      this.body = payload
      return this
    },
  }
}

// In-memory R2 stand-in. Honours the conditional write (overwrite: false) like the real bucket.
export function createFakeStorage() {
  const objects = new Map()
  const storage = {
    objects,
    putCalls: 0,
    deleteCalls: 0,
    deleteSignals: [],
    listCalls: [],
    failPut: false,
    failGet: false,
    failDelete: false,
    async putObject(key, body, { contentType = 'application/octet-stream', overwrite = true } = {}) {
      storage.putCalls += 1

      if (storage.failPut) throw new Error('simulated storage failure')

      if (!overwrite && objects.has(key)) throw Object.assign(new Error('Object already exists'), { code: 'OBJECT_EXISTS' })

      objects.set(key, { body: Buffer.from(body), contentType })
      return { key }
    },
    async getObject(key) {
      if (storage.failGet) throw new Error('simulated storage failure')

      const object = objects.get(key)
      return object ? { key, body: Buffer.from(object.body), contentType: object.contentType } : null
    },
    async deleteObject(key, { signal } = {}) {
      storage.deleteCalls += 1
      storage.deleteSignals.push(signal ?? null)
      if (storage.failDelete) throw new Error('simulated storage delete failure')
      if (signal?.aborted) throw signal.reason ?? new Error('simulated aborted delete')
      objects.delete(key)
    },
    async listObjectPage(prefix, { continuationToken, maxKeys = 100, signal } = {}) {
      storage.listCalls.push({ prefix, continuationToken, maxKeys, signal })
      if (signal?.aborted) throw signal.reason ?? new Error('simulated list abort')
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix)).sort()
      const offset = continuationToken ? Number(continuationToken) : 0
      const contents = keys.slice(offset, offset + maxKeys).map(key => ({ key, lastModified: dbNow(), size: objects.get(key).body.byteLength }))
      const next = offset + contents.length
      return {
        objects: contents,
        isTruncated: next < keys.length,
        continuationToken: next < keys.length ? String(next) : null,
      }
    },
  }

  function dbNow() {
    return new Date()
  }

  return storage
}

// Deterministic test builder; real builders are integrated separately.
export function createTestGenerators() {
  const generator = {
    validate(input) {
      if (!input || !Array.isArray(input.pages) || input.pages.some((page) => typeof page !== 'string' || page.length > 20)) {
        throw new BuilderValidationError('Invalid pages')
      }

      return { pages: input.pages }
    },
    generateHtml: (data) => `<!doctype html><title>${escapeHtml(data.pages.join(','))}</title>`,
  }

  return { 'artist-band': generator }
}

export const htmlFor = (pages) => Buffer.from(createTestGenerators()['artist-band'].generateHtml({ pages }))
