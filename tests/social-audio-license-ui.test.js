import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { describeSocialAudioLicenseStatus } from '../src/social-audio-builder.js'

test('permanent license issues direct customers to manual contact with their order ID', () => {
  for (const status of ['needs_review', 'not_available']) {
    const result = describeSocialAudioLicenseStatus(status)
    assert.equal(result.canRetry, false)
    assert.match(result.message, /kontaktiere.*Bestell-ID/)
    assert.doesNotMatch(result.message, /erneut/i)
  }
  assert.equal(describeSocialAudioLicenseStatus('processing').canRetry, true)
  assert.match(describeSocialAudioLicenseStatus('retryable_error').message, /erneut/)
})

test('purchase information keeps consent and displays the centrally selected license version', async () => {
  const [html, builder, css] = await Promise.all([
    readFile(new URL('../public/social-audio/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/social-audio-builder.js', import.meta.url), 'utf8'),
    readFile(new URL('../public/social-audio/style.css', import.meta.url), 'utf8'),
  ])
  for (const heading of ['Dein Sound. Deine Inhalte.', 'Download &amp; Lizenznachweis', 'Widerrufsrecht', 'Zustimmung']) {
    assert.ok(html.includes(`<h3>${heading}</h3>`), heading)
  }
  assert.equal((html.match(/Deine WAV-Datei und dein personalisierter Lizenznachweis \(PDF\) stehen nach Zahlungsbestätigung 24 Stunden lang zum Download bereit\./g) || []).length, 1)
  assert.match(html, /<a href="\/widerruf">Widerrufsrecht<\/a>/)
  assert.match(html, /<a href="\/musiknutzungsrechte" target="_blank" rel="noopener noreferrer">Musiknutzungsrechte<\/a><span id="music-license-version"><\/span>/)
  assert.match(html, /<input id="music-license-consent" type="checkbox">/)
  assert.doesNotMatch(html, /Version 1\.0/)
  assert.match(builder, /import \{ SOCIAL_AUDIO_LICENSE_VERSION \} from '\.\.\/shared\/music-license-version\.js'/)
  assert.match(builder, /querySelector\('#music-license-version'\)\.textContent = ` \(Version \$\{SOCIAL_AUDIO_LICENSE_VERSION\}\)`/)
  assert.match(builder, /if \(!app\.querySelector\('#music-license-consent'\)\?\.checked\)/)
  assert.match(builder, /licenseConsent: true,\s*licenseVersion: SOCIAL_AUDIO_LICENSE_VERSION/)
  assert.match(css, /\.paid-download \.download-terms:not\(\.license-download\)\{display:none!important\}/)
})
