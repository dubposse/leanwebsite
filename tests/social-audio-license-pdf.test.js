import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import fontkit from '@pdf-lib/fontkit'
import { decodePDFRawStream, PDFDocument, PDFName } from 'pdf-lib'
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

function pdfTextPages(pdf) {
  const maps = new Map()
  return pdf.getPages().map(page => {
    const fonts = page.node.Resources().lookup(PDFName.of('Font'))
    const text = []
    const contents = page.node.Contents()
    for (let index = 0; index < contents.size(); index += 1) {
      const stream = Buffer.from(decodePDFRawStream(pdf.context.lookup(contents.get(index))).decode()).toString('latin1')
      for (const [, block] of stream.matchAll(/BT\n([\s\S]*?)ET/gu)) {
        const fontMatch = block.match(/\/(\S+) ([\d.]+) Tf/u)
        const position = block.match(/1 0 0 1 ([\d.]+) ([\d.]+) Tm/u)
        const encoded = block.match(/<([0-9A-F]+)> Tj/u)
        assert.ok(fontMatch && position && encoded)
        const ref = fonts.get(PDFName.of(fontMatch[1]))
        const key = ref.toString()
        if (!maps.has(key)) {
          const font = pdf.context.lookup(ref)
          const cmap = Buffer.from(decodePDFRawStream(font.lookup(PDFName.of('ToUnicode'))).decode()).toString('latin1')
          const map = new Map()
          for (const [, glyph, unicode] of cmap.matchAll(/^<([0-9A-F]{4})> <([0-9A-F]+)>$/gmu)) {
            map.set(glyph, String.fromCharCode(...unicode.match(/.{4}/gu).map(value => parseInt(value, 16))))
          }
          maps.set(key, map)
        }
        const value = encoded[1].match(/.{4}/gu).map(glyph => {
          assert.ok(maps.get(key).has(glyph), `missing Unicode mapping for ${glyph}`)
          return maps.get(key).get(glyph)
        }).join('')
        text.push({ text: value, x: Number(position[1]), y: Number(position[2]), size: Number(fontMatch[2]), font: fontMatch[1] })
      }
    }
    return text
  })
}

const normalized = text => text.replace(/\s+/gu, ' ').trim()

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

test('PDF pages contain every license term unchanged, with headings and footers in place', async () => {
  const pdf = await PDFDocument.load(await createSocialAudioLicensePdf(request))
  const pages = pdfTextPages(pdf)
  const markdown = await readArchivedSocialAudioLicense('1.0', hash)
  const archived = socialAudioLicensePlainText(markdown)
  const body = pages.slice(1).flatMap(page => page.filter(item => item.y >= 70 && item.y < 755))
  assert.equal(normalized(body.map(item => item.text).join(' ')), normalized(archived))
  assert.ok(!pages[0].some(item => item.text.startsWith('§ 1 ')))
  assert.equal(body[0].text, 'Social Audio – Musiknutzungsrechte')
  assert.equal(body[1].text, 'LeanWebsite Studio | Lizenzversion 1.0')
  assert.ok(body.some(item => item.text === '-' && item.x === 54))
  assert.ok(body.some(item => item.text.startsWith('Die Registrierung des Musik-Loops') && item.x === 67))
  for (const [index, page] of pages.entries()) {
    const dimensions = pdf.getPage(index).getSize()
    assert.ok(Math.abs(dimensions.width - 595.28) < 0.01 && Math.abs(dimensions.height - 841.89) < 0.01)
    assert.ok(page.some(item => item.text === `Seite ${index + 1} / ${pages.length}` && item.y === 35))
    assert.ok(page.some(item => item.text === 'Lizenzversion 1.0' && item.y === 35))
    assert.ok(page.some(item => item.text === 'LEANWEBSITE STUDIO' && item.y === 35))
    assert.ok(page.filter(item => item.y !== 35).every(item => item.y >= 70))
  }
  const sourceLines = archived.split('\n')
  const headings = sourceLines.filter(line => /^§ \d+ –/u.test(line))
  assert.equal(headings.length, 11)
  for (const heading of headings) {
    const sourceIndex = sourceLines.indexOf(heading)
    const firstParagraph = sourceLines.slice(sourceIndex + 1).find(Boolean)
    const page = pages.find(items => items.some(item => item.text === heading))
    assert.ok(page, `missing heading ${heading}`)
    const headingIndex = page.findIndex(item => item.text === heading)
    assert.match(page[headingIndex].font, /NotoSans-Bold/u)
    const following = page.slice(headingIndex + 1).filter(item => item.y >= 70 && item.y < 755)
    let firstLines = ''
    let count = 0
    while (count < following.length && normalized(firstLines).length < firstParagraph.length) {
      firstLines += ` ${following[count].text}`
      count += 1
    }
    assert.equal(normalized(firstLines), firstParagraph, `first paragraph split from ${heading}`)
    assert.ok(count >= 1)
  }
})

test('personalized data and long Unicode names remain complete on the first page', async () => {
  const person = 'Zoë Élodie Łukasz ' + 'W'.repeat(150) + ' Ꟁ'
  const company = 'Müller & Söhne Gesellschaft für Mediengestaltung ' + 'W'.repeat(140)
  const normalFont = fontkit.create(await readFile(new URL('../api/assets/social-audio/NotoSans-Regular.ttf', import.meta.url)))
  const boldFont = fontkit.create(await readFile(new URL('../api/assets/social-audio/NotoSans-Bold.ttf', import.meta.url)))
  for (const value of [request, { ...request, individualName: person, businessName: company },
    { ...request, individualName: person }, { ...request, individualName: 'W'.repeat(200), businessName: 'W'.repeat(200) }]) {
    const pdf = await PDFDocument.load(await createSocialAudioLicensePdf(value))
    const page = pdfTextPages(pdf)[0]
    const text = page.map(item => item.text).join(' ')
    const compact = text.replace(/\s/gu, '')
    assert.ok(compact.includes((value.businessName ?? value.individualName).replace(/\s/gu, '')))
    if (value.businessName) assert.ok(compact.includes(`Ansprechpartner:${value.individualName}`.replace(/\s/gu, '')))
    for (const expected of [request.orderId, '28. März 2026 um 13:34 (Europe/Berlin)',
      'Social Audio – individueller Musik-Loop', 'WAV · Stereo · vier Takte · 120 BPM · acht Sekunden',
      '9,90 € · Zahlung bestätigt', 'Lizenzversion', 'Zeitlich unbegrenzte Nutzungsrechte',
      'Es gelten die beigefügten Musiknutzungsrechte in der zum Kauf vereinbarten Version.',
      'Matthias Brehm · LeanWebsite Studio', 'Nordwestring 89 · 90419 Nürnberg · Deutschland',
      'kontakt@matthiasbrehm.de · matthiasbrehm.de']) {
      assert.ok(normalized(text).includes(expected), `missing ${expected}`)
    }
    assert.ok(page.filter(item => item.y !== 35).every(item => item.y >= 70))
    for (const item of page) {
      const font = item.font.includes('NotoSans-Bold') ? boldFont : normalFont
      const width = font.layout(item.text).advanceWidth * item.size / font.unitsPerEm
      assert.ok(item.x >= 52 && item.x + width <= 543.29, `text outside margins: ${item.text}`)
    }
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
