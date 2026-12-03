import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, rgb } from 'pdf-lib'
import { SOCIAL_AUDIO_LICENSE_HASHES } from '../../shared/music-license-version.js'
import { withLicenseStep } from './social-audio-license-diagnostics.js'

const LICENSE_FILES = Object.freeze({
  '1.0': new URL('../../shared/music-licenses/1.0.md', import.meta.url),
})
const FONT_FILE = new URL('../assets/social-audio/NotoSans-Regular.ttf', import.meta.url)
const ORDER_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
const MARGIN = 48
const LINE_HEIGHT = 15
const CONTENT_BOTTOM = 58

export class SocialAudioLicensePdfError extends Error {
  constructor(code) {
    super(code)
    this.name = 'SocialAudioLicensePdfError'
    this.code = code
  }
}

export async function readArchivedSocialAudioLicense(version, expectedHash) {
  if (!Object.hasOwn(LICENSE_FILES, version) || !Object.hasOwn(SOCIAL_AUDIO_LICENSE_HASHES, version)
    || expectedHash !== SOCIAL_AUDIO_LICENSE_HASHES[version]) {
    throw new SocialAudioLicensePdfError('license_version_unavailable')
  }
  const bytes = await withLicenseStep('license_file_read', () => readFile(LICENSE_FILES[version]))
  if (createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new SocialAudioLicensePdfError('license_integrity_failed')
  }
  return bytes.toString('utf8')
}

function validatedName(value, font) {
  if (typeof value !== 'string') throw new SocialAudioLicensePdfError('customer_name_missing')
  const name = value.trim().normalize('NFC')
  if (!name || name.length > 200) throw new SocialAudioLicensePdfError('customer_name_missing')

  // Complex shaping, direction changes and unsupported glyphs must be reviewed rather than misrepresented.
  if (/[\p{C}\p{M}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}]/u.test(name)) {
    throw new SocialAudioLicensePdfError('customer_name_unsupported')
  }
  const supported = new Set(font.getCharacterSet())
  if ([...name].some((character) => !supported.has(character.codePointAt(0)))) {
    throw new SocialAudioLicensePdfError('customer_name_unsupported')
  }
  return name
}

export function socialAudioLicensePlainText(markdown) {
  return markdown
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\*\*/gu, '')
    .replace(/^#{1,6}\s+/gmu, '')
}

function wrapLine(text, font, fontSize, maxWidth) {
  if (!text.trim()) return ['']
  const result = []
  let line = ''
  for (const word of text.trim().split(/\s+/u)) {
    const candidate = line ? `${line} ${word}` : word
    if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
      line = candidate
      continue
    }
    if (line) result.push(line)
    line = ''
    for (const character of word) {
      if (font.widthOfTextAtSize(line + character, fontSize) > maxWidth) {
        if (!line) throw new SocialAudioLicensePdfError('pdf_layout_failed')
        result.push(line)
        line = ''
      }
      line += character
    }
  }
  if (line) result.push(line)
  return result
}

/**
 * Renders an archived license for a verified order. Callers must verify payment, Stripe session
 * association, and immutable consent before passing data here.
 */
async function renderSocialAudioLicensePdf({
  orderId,
  paidAt,
  licenseVersion,
  licenseTextSha256,
  individualName,
  businessName,
}) {
  if (typeof orderId !== 'string' || !ORDER_UUID_V4.test(orderId)) {
    throw new SocialAudioLicensePdfError('order_id_invalid')
  }
  const date = new Date(paidAt)
  if (!paidAt || !Number.isFinite(date.getTime())) throw new SocialAudioLicensePdfError('payment_date_invalid')

  const [license, fontBytes] = await Promise.all([
    readArchivedSocialAudioLicense(licenseVersion, licenseTextSha256),
    withLicenseStep('font_read', () => readFile(FONT_FILE)),
  ])
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const font = await pdf.embedFont(fontBytes)
  const person = validatedName(individualName, font)
  const company = businessName == null || businessName === '' ? null : validatedName(businessName, font)
  const paidDate = new Intl.DateTimeFormat('de-DE', {
    dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Berlin',
  }).format(date)

  pdf.setTitle('Social Audio – Musiklizenznachweis')
  pdf.setAuthor('LeanWebsite Studio')
  pdf.setCreationDate(date)
  pdf.setModificationDate(date)

  const lines = [
    'Social Audio – Musiklizenznachweis',
    'LeanWebsite Studio',
    'Matthias Brehm, Nordwestring 89, 90419 Nürnberg, Deutschland',
    'Kontakt: kontakt@matthiasbrehm.de · matthiasbrehm.de',
    '',
    `Lizenznehmer: ${company ?? person}`,
    ...(company ? [`Ansprechpartner: ${person}`] : []),
    `Bestell-ID / Loop-ID / Lizenzreferenz: ${orderId.toLowerCase()}`,
    `Kaufdatum (Zahlungsbestätigung): ${paidDate} (Europe/Berlin)`,
    'Produkt: Social Audio – individueller Musik-Loop',
    'Einmaliger Gesamtpreis: 9,90 € · Zahlung bestätigt',
    'WAV · Stereo · vier Takte · 120 BPM · acht Sekunden',
    `Lizenzversion: ${licenseVersion}`,
    'Die erworbenen Nutzungsrechte gelten im vereinbarten Umfang zeitlich unbegrenzt.',
    '',
    ...socialAudioLicensePlainText(license).split('\n'),
  ]
  const supported = new Set(font.getCharacterSet())
  if (lines.some((line) => [...line].some((character) => !supported.has(character.codePointAt(0))))) {
    throw new SocialAudioLicensePdfError('pdf_text_unsupported')
  }

  let page
  let y
  const pages = []
  const addPage = () => {
    page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT])
    pages.push(page)
    y = PAGE_HEIGHT - MARGIN
  }
  addPage()
  for (const source of lines) {
    const fontSize = source === 'Social Audio – Musiklizenznachweis' ? 15 : 10
    for (const line of wrapLine(source, font, fontSize, PAGE_WIDTH - MARGIN * 2)) {
      if (y - LINE_HEIGHT < CONTENT_BOTTOM) addPage()
      if (line) page.drawText(line, { x: MARGIN, y, size: fontSize, font, color: rgb(0.13, 0.16, 0.19) })
      y -= LINE_HEIGHT
    }
  }
  for (const [index, item] of pages.entries()) {
    item.drawText(`Seite ${index + 1} / ${pages.length}`, {
      x: MARGIN, y: 30, size: 9, font, color: rgb(0.38, 0.42, 0.46),
    })
  }

  return Buffer.from(await pdf.save())
}

export function createSocialAudioLicensePdf(options) {
  return withLicenseStep('pdf_render', () => renderSocialAudioLicensePdf(options))
}
