import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import fontkit from '@pdf-lib/fontkit'
import { degrees, PDFDocument, rgb } from 'pdf-lib'
import { SOCIAL_AUDIO_LICENSE_HASHES } from '../../shared/music-license-version.js'
import { withLicenseStep } from './social-audio-license-diagnostics.js'

const LICENSE_FILES = Object.freeze({
  '1.0': new URL('../../shared/music-licenses/1.0.md', import.meta.url),
})
const FONT_FILE = new URL('../assets/social-audio/NotoSans-Regular.ttf', import.meta.url)
const BOLD_FONT_FILE = new URL('../assets/social-audio/NotoSans-Bold.ttf', import.meta.url)
const ORDER_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
const MARGIN = 52
const CONTENT_BOTTOM = 70
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2
const COLORS = Object.freeze({
  ink: rgb(0.10, 0.13, 0.10),
  muted: rgb(0.34, 0.38, 0.34),
  line: rgb(0.84, 0.87, 0.82),
  lime: rgb(0.76, 0.88, 0.39),
  panel: rgb(0.96, 0.97, 0.94),
})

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

  const [license, fontBytes, boldFontBytes] = await Promise.all([
    readArchivedSocialAudioLicense(licenseVersion, licenseTextSha256),
    withLicenseStep('font_read', () => readFile(FONT_FILE)),
    withLicenseStep('font_read', () => readFile(BOLD_FONT_FILE)),
  ])
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const font = await pdf.embedFont(fontBytes)
  const bold = await pdf.embedFont(boldFontBytes)
  const person = validatedName(individualName, font)
  const company = businessName == null || businessName === '' ? null : validatedName(businessName, font)
  const paidDate = new Intl.DateTimeFormat('de-DE', {
    dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Berlin',
  }).format(date)

  pdf.setTitle('Social Audio – Musiklizenznachweis')
  pdf.setAuthor('LeanWebsite Studio')
  pdf.setCreationDate(date)
  pdf.setModificationDate(date)

  const lines = socialAudioLicensePlainText(license).split('\n')
  const supported = new Set(font.getCharacterSet())
  if (lines.some((line) => [...line].some((character) => !supported.has(character.codePointAt(0))))) {
    throw new SocialAudioLicensePdfError('pdf_text_unsupported')
  }

  const pages = []
  const addPage = (first = false) => {
    const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT])
    pages.push(page)
    const markX = MARGIN + 5
    const markY = PAGE_HEIGHT - 45
    const mark = { x: markX, y: markY, rotate: degrees(-18) }
    page.drawSvgPath('M 5 0 H 27 Q 32 0 32 5 V 27 Q 32 32 27 32 H 5 Q 0 32 0 27 V 5 Q 0 0 5 0 Z', { ...mark, color: COLORS.lime })
    page.drawSvgPath('M 7 11 H 10 V 22 H 7 Z M 12 6 H 15 V 26 H 12 Z M 17 8 H 20 V 24 H 17 Z M 22 13 H 25 V 21 H 22 Z', { ...mark, color: COLORS.ink })
    page.drawText('SOCIAL AUDIO', { x: MARGIN + 47, y: PAGE_HEIGHT - 53, size: first ? 14 : 11, font: bold, color: COLORS.ink })
    page.drawText('LEANWEBSITE STUDIO', { x: MARGIN + 47, y: PAGE_HEIGHT - 67, size: 7, font: bold, color: COLORS.muted })
    page.drawLine({ start: { x: MARGIN, y: PAGE_HEIGHT - 86 }, end: { x: PAGE_WIDTH - MARGIN, y: PAGE_HEIGHT - 86 }, thickness: 0.6, color: COLORS.line })
    return page
  }

  const firstPage = addPage(true)
  let y = PAGE_HEIGHT - 122
  firstPage.drawText('Musiklizenznachweis', { x: MARGIN, y, size: 24, font: bold, color: COLORS.ink })
  y -= 22
  firstPage.drawText('Individuell erstellter Musik-Loop', { x: MARGIN, y, size: 10, font, color: COLORS.muted })
  y -= 24

  const boldCharacters = new Set(bold.getCharacterSet())
  const nameFont = [...(company ?? person)].every((character) => boldCharacters.has(character.codePointAt(0))) ? bold : font
  const nameLines = wrapLine(company ?? person, nameFont, 14, CONTENT_WIDTH - 32)
  const contactLines = company ? wrapLine(`Ansprechpartner: ${person}`, font, 9.5, CONTENT_WIDTH - 32) : []
  const panelHeight = 32 + nameLines.length * 18 + contactLines.length * 14
  firstPage.drawRectangle({ x: MARGIN, y: y - panelHeight, width: CONTENT_WIDTH, height: panelHeight, color: COLORS.panel })
  firstPage.drawText('LIZENZNEHMER', { x: MARGIN + 16, y: y - 18, size: 8, font: bold, color: COLORS.muted })
  let panelY = y - 37
  for (const line of nameLines) {
    firstPage.drawText(line, { x: MARGIN + 16, y: panelY, size: 14, font: nameFont, color: COLORS.ink })
    panelY -= 18
  }
  for (const line of contactLines) {
    firstPage.drawText(line, { x: MARGIN + 16, y: panelY + 2, size: 9.5, font, color: COLORS.muted })
    panelY -= 14
  }
  y -= panelHeight + 20

  const rows = [
    ['Bestell-ID / Loop-ID / Lizenzreferenz', orderId.toLowerCase()],
    ['Kaufdatum / Zahlungsbestätigung', `${paidDate} (Europe/Berlin)`],
    ['Produkt', 'Social Audio – individueller Musik-Loop'],
    ['Audioformat', 'WAV · Stereo · vier Takte · 120 BPM · acht Sekunden'],
    ['Einmaliger Gesamtpreis', '9,90 € · Zahlung bestätigt'],
    ['Lizenzversion', licenseVersion],
  ]
  const valueX = MARGIN + 192
  for (const [label, value] of rows) {
    const labelLines = wrapLine(label, font, 9, valueX - MARGIN - 14)
    const valueLines = wrapLine(value, font, 9.5, PAGE_WIDTH - MARGIN - valueX)
    const height = Math.max(labelLines.length, valueLines.length) * 13 + 13
    for (const [index, line] of labelLines.entries()) {
      firstPage.drawText(line, { x: MARGIN, y: y - 11 - index * 13, size: 9, font, color: COLORS.muted })
    }
    for (const [index, line] of valueLines.entries()) {
      firstPage.drawText(line, { x: valueX, y: y - 11 - index * 13, size: 9.5, font, color: COLORS.ink })
    }
    y -= height
    firstPage.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness: 0.5, color: COLORS.line })
  }
  y -= 24
  firstPage.drawRectangle({ x: MARGIN, y: y - 36, width: 3, height: 45, color: COLORS.lime })
  firstPage.drawText('Zeitlich unbegrenzte Nutzungsrechte', { x: MARGIN + 15, y, size: 10, font: bold, color: COLORS.ink })
  firstPage.drawText('Es gelten die beigefügten Musiknutzungsrechte in der zum Kauf vereinbarten Version.', {
    x: MARGIN + 15, y: y - 18, size: 9, font, color: COLORS.muted,
  })
  y -= 62
  firstPage.drawText('LIZENZGEBER', { x: MARGIN, y, size: 8, font: bold, color: COLORS.muted })
  y -= 17
  firstPage.drawText('Matthias Brehm · LeanWebsite Studio', { x: MARGIN, y, size: 9.5, font: bold, color: COLORS.ink })
  y -= 15
  firstPage.drawText('Nordwestring 89 · 90419 Nürnberg · Deutschland', { x: MARGIN, y, size: 9, font, color: COLORS.ink })
  y -= 14
  firstPage.drawText('kontakt@matthiasbrehm.de · matthiasbrehm.de', { x: MARGIN, y, size: 9, font, color: COLORS.ink })
  if (y < CONTENT_BOTTOM) throw new SocialAudioLicensePdfError('pdf_layout_failed')

  let page = addPage()
  y = PAGE_HEIGHT - 120
  page.drawText(lines[0], { x: MARGIN, y, size: 18, font: bold, color: COLORS.ink })
  y -= 22
  page.drawText(lines[1], { x: MARGIN, y, size: 9, font, color: COLORS.muted })
  y -= 28

  const bodySize = 9.5
  const leading = 14
  const pageCapacity = PAGE_HEIGHT - 110 - CONTENT_BOTTOM
  let afterHeading = false
  const nextPage = () => {
    page = addPage()
    y = PAGE_HEIGHT - 110
  }
  const contentLines = lines.slice(2).filter(Boolean)
  for (let index = 0; index < contentLines.length; index += 1) {
    const text = contentLines[index]
    const heading = text.startsWith('§ ') || text === 'Kontakt'
    if (heading) {
      const headingLines = wrapLine(text, bold, 11, CONTENT_WIDTH)
      const next = contentLines[index + 1] ?? ''
      const nextIndent = next.startsWith('- ') ? 15 : 0
      const nextLines = wrapLine(nextIndent ? next.slice(2) : next, font, bodySize, CONTENT_WIDTH - nextIndent)
      const headingHeight = headingLines.length * 16 + 7
      const nextHeight = nextLines.length * leading + (nextIndent ? 3 : 8)
      const required = headingHeight + (nextHeight <= pageCapacity - headingHeight
        ? nextHeight : Math.min(2, nextLines.length) * leading)
      if (y - required < CONTENT_BOTTOM) nextPage()
      for (const line of headingLines) {
        page.drawText(line, { x: MARGIN, y, size: 11, font: bold, color: COLORS.ink })
        y -= 16
      }
      y -= 7
      afterHeading = true
      continue
    }
    const bullet = text.startsWith('- ')
    const indent = bullet ? 15 : 0
    const wrapped = wrapLine(bullet ? text.slice(2) : text, font, bodySize, CONTENT_WIDTH - indent)
    const paragraphHeight = wrapped.length * leading + (bullet ? 3 : 8)
    if (!afterHeading && y - paragraphHeight < CONTENT_BOTTOM && paragraphHeight <= pageCapacity) nextPage()
    afterHeading = false
    for (const [lineIndex, line] of wrapped.entries()) {
      if (y - leading < CONTENT_BOTTOM) nextPage()
      if (bullet && lineIndex === 0) page.drawText('-', { x: MARGIN + 2, y, size: bodySize, font, color: COLORS.ink })
      page.drawText(line, { x: MARGIN + indent, y, size: bodySize, font, color: COLORS.ink })
      y -= leading
    }
    y -= bullet ? 3 : 8
  }
  for (const [index, item] of pages.entries()) {
    const footer = `Seite ${index + 1} / ${pages.length}`
    const version = `Lizenzversion ${licenseVersion}`
    item.drawLine({ start: { x: MARGIN, y: 54 }, end: { x: PAGE_WIDTH - MARGIN, y: 54 }, thickness: 0.5, color: COLORS.line })
    item.drawText('LEANWEBSITE STUDIO', { x: MARGIN, y: 35, size: 7, font: bold, color: COLORS.muted })
    item.drawText(version, { x: (PAGE_WIDTH - font.widthOfTextAtSize(version, 8)) / 2, y: 35, size: 8, font, color: COLORS.muted })
    item.drawText(footer, { x: PAGE_WIDTH - MARGIN - font.widthOfTextAtSize(footer, 8), y: 35, size: 8, font, color: COLORS.muted })
  }

  return Buffer.from(await pdf.save())
}

export function createSocialAudioLicensePdf(options) {
  return withLicenseStep('pdf_render', () => renderSocialAudioLicensePdf(options))
}
