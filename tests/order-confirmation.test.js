import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import { beforeEach, describe, it } from 'node:test'
import { PDFDocument } from 'pdf-lib'
import { createOrderConfirmationPdf } from '../api/_lib/order-confirmation-pdf.js'
import { createOrderConfirmationHandler } from '../api/orders/confirmation.js'
import { WITHDRAWAL_NOTICE } from '../shared/withdrawal-copy.js'
import { MANAGED_FILE_DELIVERY_NOTICE } from '../shared/order-instructions.js'
import { generateAccessToken } from '../api/_lib/tokens.js'
import { buildRequest, buildResponse, createFakeDb, createFakeStorage } from './helpers/fakes.js'

const DRAFT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_DRAFT_ID = '44444444-4444-4444-8444-444444444444'
const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const CONTENT_KEY = `drafts/${DRAFT_ID}/content`
const JSON_HEADERS = { 'content-type': 'application/json' }

const fulfillment = {
  first_name: 'Ada',
  last_name: 'Beispiel',
  billing_street: 'Musterstraße 1',
  billing_postal_code: '10115',
  billing_city: 'Berlin',
  billing_country_code: 'DE',
  communication_email: 'ada@example.de',
  desired_domain: 'ada-band.de',
  alternative_domain: 'ada-music.de',
  domain_holder_differs: true,
  domain_holder_first_name: 'Grace',
  domain_holder_last_name: 'Lovelace',
  domain_holder_street: 'Beispielweg 2',
  domain_holder_postal_code: '10117',
  domain_holder_city: 'Berlin',
  domain_holder_country_code: 'DE',
  domain_holder_email: 'grace@example.de',
  hostinger_consent_version: 'hostinger-setup-v1',
  hostinger_consented_at: new Date('2026-10-25T10:30:00.000Z'),
}

const businessFulfillment = {
  ...fulfillment,
  desired_domain: 'musterbetrieb.de',
  customer_type: 'company',
  company_name: 'Musterbetrieb GmbH',
  domain_holder_type: 'organization',
  domain_holder_organization_name: 'Beispiel Verein eV',
  domain_holder_first_name: null,
  domain_holder_last_name: null,
}

function paidOrder(overrides = {}) {
  return {
    id: ORDER_ID,
    draft_id: DRAFT_ID,
    package_code: 'artist-band-rundum-sorglos',
    amount_cents: 7900,
    currency: 'EUR',
    status: 'paid',
    stripe_checkout_session_id: 'cs_test_confirm',
    customer_email: 'ada@example.de',
    created_at: new Date('2026-10-24T09:00:00.000Z'),
    paid_at: new Date('2026-10-25T10:00:00.000Z'),
    ...overrides,
  }
}

function decodedText(pdf) {
  const source = pdf.toString('latin1')
  const contents = []
  for (const match of source.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      contents.push(inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1'))
    } catch {
      contents.push(match[1])
    }
  }
  return contents.join('\n')
    .match(/<([0-9A-F]+)> Tj/g)
    ?.map((value) => Buffer.from(value.slice(1, -3), 'hex').toString('latin1'))
    .join(' ') ?? ''
}

describe('POST /api/orders/confirmation', () => {
  let db
  let storage
  let handler
  let draftToken
  let otherToken
  let stripe

  const send = async (body, { headers = JSON_HEADERS, method = 'POST' } = {}) => {
    const res = buildResponse()
    await handler(buildRequest(body, { headers, method }), res)
    return res
  }

  const credentials = (overrides = {}) => ({ draftId: DRAFT_ID, draftToken, ...overrides })

  it('keeps the PDF withdrawal copy aligned with the published withdrawal text', async () => {
    const markdown = (await readFile(new URL('../src/data/withdrawal-page.md', import.meta.url), 'utf8'))
      .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
      .replace(/\*\*/gu, '')
      .replace(/^#{1,6}\s+/gmu, '')
      .replace(/\s+/gu, ' ')
    for (const section of WITHDRAWAL_NOTICE) {
      assert.ok(markdown.includes(section.title), `published page should contain ${section.title}`)
      for (const paragraph of section.paragraphs) {
        assert.ok(markdown.includes(paragraph.replace(/\s+/gu, ' ')), `published page should contain ${paragraph}`)
      }
    }
  })

  it('keeps withdrawal email readable without PDF annotations for all four packages', async () => {
    for (const [packageCode, details] of [
      ['artist-band-code-and-go', null],
      ['artist-band-rundum-sorglos', fulfillment],
      ['business-pure-code', null],
      ['business-rundum-sorglos', businessFulfillment],
    ]) {
      const bytes = Buffer.from(await createOrderConfirmationPdf({
        order: paidOrder({ package_code: packageCode }),
        fulfillment: details,
        amountCents: 7900,
        withdrawalUrl: 'https://leanwebsite.example/widerruf',
      }))
      const pdf = await PDFDocument.load(bytes)
      const content = decodedText(bytes)
      const notice = content.slice(content.indexOf('Widerrufsbelehrung'))
      assert.ok((notice.match(/kontakt@matthiasbrehm\.de/g) || []).length >= 2, `${packageCode}: readable withdrawal addresses`)
      for (const page of pdf.getPages()) {
        const annotations = page.node.Annots()
        assert.ok(!annotations || annotations.size() === 0, `${packageCode}: no annotations`)
      }
      assert.doesNotMatch(content, /mailto:/i)
    }
  })

  it('includes the file delivery notice only in managed PDFs without adding pages', async () => {
    const basicFulfillment = {
      ...fulfillment,
      domain_holder_differs: false,
      alternative_domain: null,
    }
    for (const [packageCode, managed, pages] of [
      ['artist-band-code-and-go', false, 2],
      ['artist-band-rundum-sorglos', true, 3],
      ['business-pure-code', false, 2],
      ['business-rundum-sorglos', true, 3],
    ]) {
      const bytes = Buffer.from(await createOrderConfirmationPdf({
        order: paidOrder({ package_code: packageCode }),
        fulfillment: managed ? basicFulfillment : null,
        amountCents: 7900,
        withdrawalUrl: 'https://leanwebsite.example/widerruf',
      }))
      const content = decodedText(bytes)
      assert.equal(content.includes(MANAGED_FILE_DELIVERY_NOTICE), managed, packageCode)
      assert.equal((await PDFDocument.load(bytes)).getPageCount(), pages, packageCode)
    }
  })

  beforeEach(() => {
    db = createFakeDb()
    storage = createFakeStorage()
    stripe = {
      checkout: {
        sessions: {
          retrieve: async (id) => ({
            id,
            payment_status: 'paid',
            customer_details: {
              individual_name: 'Ada Beispiel',
              business_name: null,
              email: 'ada@example.de',
            },
          }),
        },
      },
    }
    const owner = generateAccessToken()
    const other = generateAccessToken()
    draftToken = owner.token
    otherToken = other.token
    db.drafts.push(
      { id: DRAFT_ID, builder_id: 'b1', status: 'locked', access_token_hash: owner.hash, storage_key: CONTENT_KEY },
      { id: OTHER_DRAFT_ID, builder_id: 'b1', status: 'locked', access_token_hash: other.hash },
    )
    storage.objects.set(CONTENT_KEY, {
      body: Buffer.from(JSON.stringify({ name: 'Ada & Die Beispiele' })),
      contentType: 'application/json',
    })
    db.orders.push(paidOrder())
    db.fulfillments.set(ORDER_ID, { ...fulfillment })
    handler = createOrderConfirmationHandler({
      getDb: () => db,
      storage,
      getStripeClient: () => stripe,
      siteUrl: 'https://leanwebsite.example',
    })
  })

  it('does not produce a website confirmation for a paid Social Audio order', async () => {
    db.orders[0].package_code = 'social-audio'
    let stripeCalled = false
    stripe.checkout.sessions.retrieve = async () => { stripeCalled = true }

    const response = await send(credentials())

    assert.equal(response.statusCode, 409)
    assert.equal(response.body.code, 'wrong_product')
    assert.equal(stripeCalled, false)
  })

  it('serves a paid Rundum-Sorglos PDF with the stored order and fulfillment information', async () => {
    db.orders[0].amount_cents = 8123
    const response = await send(credentials())

    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['Content-Type'], 'application/pdf')
    assert.match(response.headers['Content-Disposition'], /attachment; filename="vertragsbestaetigung-artist-rundum-sorglos\.pdf"/)
    assert.equal(response.headers['Cache-Control'], 'private, no-store, max-age=0')
    assert.equal(response.headers.Pragma, 'no-cache')
    assert.equal(response.headers.Expires, '0')
    assert.equal(response.headers['X-Content-Type-Options'], 'nosniff')
    assert.match(response.body.toString('ascii', 0, 8), /^%PDF-1\./)
    assert.ok((await PDFDocument.load(response.body)).getPageCount() > 1)

    const content = decodedText(response.body)
    for (const expected of [
      'LeanWebsite Studio',
      'Vertragsbest',
      '11111111-1111-4111-8111-111111111111',
      'Matthias Brehm',
      'Kunden-E-Mail',
      'Ada & Die Beispiele',
      'Ada Beispiel',
      'Musterstraße 1',
      'ada@example.de',
      'ada-band.de',
      'ada-music.de',
      'Grace Lovelace',
      '81,23',
      'Bezahlt',
      'hostinger-setup-v1',
      '25. Oktober 2026',
      'Responsive Website mit modernem Design',
      'Einmaliges Hosting-Setup bei Hostinger',
      'Registrierung einer verfügbaren .de-Domain',
      'Veröffentlichung der Website',
      'Erster Hostingmonat',
      'Erstes Domainjahr',
      'Der erste Hostingmonat und das erste Jahr deiner .de-Domain',
      'monatlicher Vertragslaufzeit eingerichtet',
      '9,51',
      '14,27',
      'E-Mail-Postf',
      'bestehenden Domains übernommen',
      'fünf Werktagen',
      'Gemäß',
      '§ 19 UStG',
      'Widerrufsbelehrung',
      'https://leanwebsite.example/widerruf',
      'vierzehn Tagen',
      'Muster-Widerrufsformular',
    ]) {
      assert.ok(content.includes(expected), `PDF should contain ${expected}`)
    }
    assert.equal(content.includes(draftToken), false)
    assert.doesNotMatch(content, /password|secret|payment_intent/i)
    assert.equal(storage.putCalls, 0)
    assert.equal(db.queries.some((query) => query.includes('UPDATE order_fulfillment')), false)
  })

  it('uses clean additional pages instead of clipping unusually long stored fields', async () => {
    const long = (length) => 'L'.repeat(length)
    const pdf = await createOrderConfirmationPdf({
      order: paidOrder(),
      amountCents: 7900,
      artistName: long(100),
      fulfillment: {
        ...fulfillment,
        first_name: long(100),
        last_name: long(100),
        billing_street: long(200),
        billing_postal_code: long(20),
        billing_city: long(100),
        communication_email: `${long(230)}@example.de`,
        desired_domain: `${long(60)}.de`,
        alternative_domain: `${long(60)}-alternative.de`,
        domain_holder_first_name: long(100),
        domain_holder_last_name: long(100),
        domain_holder_street: long(200),
        domain_holder_postal_code: long(20),
        domain_holder_city: long(100),
        domain_holder_email: `${long(230)}@example.de`,
      },
    })

    assert.ok((await PDFDocument.load(pdf)).getPageCount() > 1)
  })

  it('creates a Business company confirmation with actual order amount and organization holder details', async () => {
    db.orders[0] = paidOrder({
      package_code: 'business-rundum-sorglos',
      amount_cents: 48123,
    })
    db.fulfillments.set(ORDER_ID, businessFulfillment)
    const response = await send(credentials())

    assert.equal(response.statusCode, 200)
    assert.ok((await PDFDocument.load(response.body)).getPageCount() > 1)
    const content = decodedText(response.body)
    for (const expected of [
      'Bestellnummer',
      'Bestelldatum',
      'Business',
      'Rundum Sorglos',
      '481,23',
      'Bezahlt',
      'Unternehmen',
      'Musterbetrieb GmbH',
      'Ada Beispiel',
      'ada@example.de',
      'musterbetrieb.de',
      'Organisation: Beispiel Verein eV',
      'hostinger-setup-v1',
      '9,51',
      '14,27',
    ]) {
      assert.ok(content.includes(expected), `Business PDF should contain ${expected}`)
    }
    assert.equal(content.includes('Ada & Die Beispiele'), false)
  })

  it('uses the existing 479 euro price in a Business Rundum-Sorglos PDF', async () => {
    const pdf = await createOrderConfirmationPdf({
      order: paidOrder({
        package_code: 'business-rundum-sorglos',
        amount_cents: 47900,
      }),
      fulfillment: businessFulfillment,
      amountCents: 47900,
      stripeCustomer: {
        individual_name: 'Ada Beispiel',
        business_name: 'Musterbetrieb GmbH',
        email: 'ada@example.de',
      },
      withdrawalUrl: 'https://leanwebsite.example/widerruf',
    })
    const content = decodedText(Buffer.from(pdf))
    assert.ok(content.includes('479,00'))
    assert.ok(content.includes('Business'))
    assert.ok(content.includes('Rundum Sorglos'))
  })

  it('creates a self-employed confirmation with a person domain holder and long fields on clean extra pages', async () => {
    const long = (length) => 'L'.repeat(length)
    const pdf = await createOrderConfirmationPdf({
      order: paidOrder({ package_code: 'business-rundum-sorglos', amount_cents: 47900 }),
      amountCents: 47900,
      fulfillment: {
        ...businessFulfillment,
        customer_type: 'self_employed',
        company_name: null,
        communication_email: `${long(230)}@example.de`,
        billing_street: long(200),
        domain_holder_differs: true,
        domain_holder_type: 'person',
        domain_holder_organization_name: null,
        domain_holder_first_name: 'Grace',
        domain_holder_last_name: 'Hopper',
        domain_holder_street: long(200),
        domain_holder_email: `${long(230)}@example.de`,
      },
    })
    const document = await PDFDocument.load(pdf)
    assert.ok(document.getPageCount() > 1)
    const content = decodedText(Buffer.from(pdf))
    assert.ok(content.includes('Selbstst') && content.includes('Person'))
    assert.ok(content.includes('Grace Hopper'))
    assert.ok(!content.includes('Musterbetrieb GmbH'))
  })

  it('does not disclose fulfillment for an unpaid order', async () => {
    db.orders[0].status = 'pending'
    const response = await send(credentials())
    assert.equal(response.statusCode, 402)
    assert.equal(response.body.code, 'not_paid')
    assert.doesNotMatch(JSON.stringify(response.body), /ada@example|Musterstraße/)
    assert.equal(db.queries.some((query) => query.includes('FROM order_fulfillment WHERE order_id')), false)
  })

  it('rejects an incorrect draft token before reading fulfillment', async () => {
    const response = await send(credentials({ draftToken: otherToken }))
    assert.equal(response.statusCode, 404)
    assert.equal(db.queries.some((query) => query.includes('FROM order_fulfillment WHERE order_id')), false)
  })

  it('does not find an order belonging to another draft', async () => {
    db.orders[0].draft_id = OTHER_DRAFT_ID
    const response = await send(credentials())
    assert.equal(response.statusCode, 404)
    assert.equal(db.queries.some((query) => query.includes('FROM order_fulfillment WHERE order_id')), false)
  })

  it('rejects a paid order without its fulfillment record', async () => {
    db.fulfillments.clear()
    const response = await send(credentials())
    assert.equal(response.statusCode, 409)
    assert.equal(response.body.code, 'confirmation_unavailable')
    assert.doesNotMatch(JSON.stringify(response.body), /ada@example|Musterstraße/)
  })

  it('serves a paid Code & Go contract confirmation without fulfillment data', async () => {
    db.orders[0].package_code = 'artist-band-code-and-go'
    db.orders[0].amount_cents = 3900
    const response = await send(credentials())
    assert.equal(response.statusCode, 200)
    assert.equal(db.queries.some((query) => query.includes('FROM order_fulfillment WHERE order_id')), false)
    const content = decodedText(response.body)
    assert.ok(content.includes('Code & Go'))
    assert.ok(content.includes('39,00'))
    assert.ok(content.includes('ada@example.de'))
    assert.ok(content.includes('HTML-Download'))
  })

  it('serves a paid Business Pure Code confirmation without fulfillment data', async () => {
    db.orders[0] = paidOrder({
      package_code: 'business-pure-code',
      amount_cents: 29900,
    })
    const response = await send(credentials())
    assert.equal(response.statusCode, 200)
    const content = decodedText(response.body)
    assert.ok(content.includes('Business'))
    assert.ok(content.includes('Pure Code'))
    assert.ok(content.includes('299,00'))
    assert.ok(content.includes('ada@example.de'))
    assert.ok(content.includes('Gemäß'))
  })

  it('does not provide a Business confirmation to an unauthorized or unpaid draft', async () => {
    db.orders[0].package_code = 'business-rundum-sorglos'
    db.fulfillments.set(ORDER_ID, businessFulfillment)

    const unauthorized = await send(credentials({ draftToken: otherToken }))
    assert.equal(unauthorized.statusCode, 404)
    assert.equal(db.queries.some((query) => query.includes('FROM order_fulfillment WHERE order_id')), false)

    db.orders[0].status = 'pending'
    const unpaid = await send(credentials())
    assert.equal(unpaid.statusCode, 402)
    assert.equal(unpaid.body.code, 'not_paid')
    assert.equal(db.queries.some((query) => query.includes('FROM order_fulfillment WHERE order_id')), false)
  })

  it('accepts credentials only in the POST body and does not log customer fields', async () => {
    const originalError = console.error
    const logs = []
    console.error = (...values) => logs.push(values.join(' '))
    try {
      const response = await send(credentials())
      assert.equal(response.statusCode, 200)
      assert.equal(logs.length, 0)
      assert.equal(db.queries.some((query) => query.includes('ada@example.de')), false)
    } finally {
      console.error = originalError
    }
  })
})
