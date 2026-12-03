import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'
import {
  createSocialAudioLicensePdf,
  readArchivedSocialAudioLicense,
  socialAudioLicensePlainText,
} from '../api/_lib/social-audio-license-pdf.js'

const hash = 'bfe398bf5e45c41e7e79502fff52fc8452d0f19c23df65e74bc455d17ba4f787'
const request = {
  orderId: '11111111-1111-4111-8111-111111111111',
  paidAt: '2026-03-28T12:34:56.000Z',
  licenseVersion: '1.0',
  licenseTextSha256: hash,
  individualName: 'Zoë Müller',
  businessName: null,
}

test('Social Audio PDF uses the exact archived license and rejects changed or unknown versions', async () => {
  const bytes = await readFile(new URL('../shared/music-licenses/1.0.md', import.meta.url))
  const text = await readArchivedSocialAudioLicense('1.0', hash)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), hash)
  assert.equal(text, bytes.toString('utf8'))
  assert.match(socialAudioLicensePlainText(text), /§ 11 – Widerrufsrecht und gesetzliche Rechte/)
  for (const [version, digest] of [['1.1', hash], ['1.0', 'a'.repeat(64)]]) {
    await assert.rejects(readArchivedSocialAudioLicense(version, digest), { code: 'license_version_unavailable' })
  }
})

test('Social Audio PDF is a multipage document for private and company licensees', async () => {
  for (const value of [
    request,
    { ...request, individualName: 'Élodie Łukasz', businessName: 'Müller & Söhne GmbH' },
  ]) {
    const bytes = await createSocialAudioLicensePdf(value)
    assert.match(bytes.subarray(0, 8).toString('ascii'), /^%PDF-1\./)
    const pdf = await PDFDocument.load(bytes)
    assert.ok(pdf.getPageCount() > 1)
    assert.equal(pdf.getTitle(), 'Social Audio – Musiklizenznachweis')
    assert.equal(pdf.getAuthor(), 'LeanWebsite Studio')
  }
})

test('Social Audio PDF rejects missing or unsupported names and invalid order data', async () => {
  for (const [overrides, code] of [
    [{ individualName: '' }, 'customer_name_missing'],
    [{ individualName: null, businessName: 'Beispiel GmbH' }, 'customer_name_missing'],
    [{ individualName: 'نادية' }, 'customer_name_unsupported'],
    [{ individualName: '🙂' }, 'customer_name_unsupported'],
    [{ businessName: '\u202eFirma' }, 'customer_name_unsupported'],
    [{ orderId: 'invalid' }, 'order_id_invalid'],
    [{ paidAt: 'not-a-date' }, 'payment_date_invalid'],
  ]) {
    await assert.rejects(createSocialAudioLicensePdf({ ...request, ...overrides }), { code })
  }
})
