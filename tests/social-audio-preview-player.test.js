import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const app = await readFile(new URL('../public/social-audio/app.js', import.meta.url), 'utf8')
const html = await readFile(new URL('../public/social-audio/index.html', import.meta.url), 'utf8')
const css = await readFile(new URL('../public/social-audio/style.css', import.meta.url), 'utf8')

function extractFunction(name) {
  const start = app.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `${name} missing`)
  const end = app.indexOf('\n}\n', start)
  return app.slice(start, end + 3)
}

test('main player and skip mode use SVG icons across playback states', () => {
  assert.match(html, /class="record-mode mode-skip"[^\n]*<span aria-hidden="true"><svg[^\n]*stroke="currentColor"/)
  assert.match(html, /id="play"[^\n]*aria-label="Loop abspielen"[^\n]*<svg aria-hidden="true"[^\n]*fill="currentColor"[^\n]*<path d="M3 2 13 8 3 14Z"/)
  assert.match(extractFunction('stopPlayback'), /playButton\.querySelector\("path"\)\.setAttribute\("d", "M3 2 13 8 3 14Z"\)/)
  assert.match(app, /playButton\.setAttribute\("aria-label", "Wiedergabe stoppen"\);\n\s*playButton\.querySelector\("path"\)\.setAttribute\("d", "M3 3h10v10H3Z"\)/)
})

test('WAV preview buttons use currentColor SVGs across playback states', () => {
  for (const id of ['prepare-wav-preview', 'wav-play']) {
    assert.match(html, new RegExp(`id="${id}"[^\n]*<svg[^\n]*fill="currentColor"[^\n]*<path d="M3 2 13 8 3 14Z"`))
  }
  const attributes = {}
  const path = { setAttribute: (name, value) => { attributes[name] = value } }
  const button = {
    setAttribute: (name, value) => { attributes[name] = value },
    querySelector: selector => { assert.equal(selector, 'path'); return path }
  }
  const preview = { playing: false, loop: true }
  const loopButton = { classList: { toggle() {} }, setAttribute() {} }
  const update = new Function('wavPreview', 'wavPlayButton', 'wavLoopButton', 'updateWavPlayhead', `${extractFunction('updateWavControls')}; return updateWavControls`)(preview, button, loopButton, () => {})
  for (const [playing, label, icon] of [
    [false, 'Vorschau abspielen', 'M3 2 13 8 3 14Z'],
    [true, 'Vorschau pausieren', 'M3 3h10v10H3Z'],
    [false, 'Vorschau abspielen', 'M3 2 13 8 3 14Z']
  ]) {
    preview.playing = playing
    update()
    assert.equal(attributes['aria-label'], label)
    assert.equal(attributes.d, icon)
  }
})

test('preview uses custom controls without a native audio element', () => {
  assert.doesNotMatch(html, /<audio\b/)
  for (const id of ['wav-play', 'wav-current', 'wav-total', 'wav-volume', 'wav-loop']) {
    assert.match(html, new RegExp(`id="${id}"`))
  }
  assert.match(html, /id="wav-loop"[^>]*aria-pressed="true"/)
  assert.match(html, /id="wav-loop"[^>]*class="[^"]*is-active/)
  assert.match(html, /id="wav-volume"[^>]*aria-label="[^"]+"/)
  assert.match(html, /id="wav-play"[^>]*aria-label="[^"]+"/)
  assert.match(html, /id="wav-waveform"[^>]*tabindex="0"/)
  assert.doesNotMatch(app, /getElementById\("wav-preview"\)/)
  assert.match(css, /\.wav-loop\.is-active/)
})

test('preview plays through a looping AudioBufferSourceNode without effects', () => {
  const start = extractFunction('startWavSource')
  assert.match(start, /createBufferSource\(\)/)
  assert.match(start, /player\.loop = wavPreview\.loop/)
  assert.match(start, /loopStart = 0/)
  assert.match(start, /loopEnd = buffer\.duration/)
  assert.doesNotMatch(start, /createBiquad|createConvolver|createDynamics|linearRamp|exponentialRamp|setValueAtTime/)
  assert.match(app, /loop: true,\n\s+generation: 0/)
})

test('rendered WAV PCM is copied 1:1 into the AudioBuffer', () => {
  const factory = new Function('audioContext', `${extractFunction('wavToAudioBuffer')}; return wavToAudioBuffer`)
  const frames = 4
  const samples = [[0, -32768, 32767, 1], [-1, 16384, -16384, 0]]
  const bytes = new ArrayBuffer(44 + frames * 4)
  const view = new DataView(bytes)
  view.setUint16(22, 2, true)
  view.setUint32(24, 44100, true)
  view.setUint32(40, frames * 4, true)
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < 2; c++) view.setInt16(44 + (i * 2 + c) * 2, samples[c][i], true)
  }
  const created = []
  const context = {
    createBuffer(channels, length, rate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length))
      const buffer = { channels, length, rate, getChannelData: c => data[c], data }
      created.push(buffer)
      return buffer
    }
  }
  const buffer = factory(context)(view)
  assert.equal(created.length, 1)
  assert.deepEqual([buffer.channels, buffer.length, buffer.rate], [2, frames, 44100])
  for (let c = 0; c < 2; c++) {
    samples[c].forEach((value, i) => assert.equal(buffer.data[c][i], value / 32768))
  }
})

test('time formatting and position wrap-around', () => {
  const format = new Function(`${extractFunction('formatWavTime')}; return formatWavTime`)()
  assert.equal(format(0), '0:00')
  assert.equal(format(8), '0:08')
  assert.equal(format(75.9), '1:15')
  assert.equal(format(-3), '0:00')
  const position = extractFunction('wavPreviewPosition')
  assert.match(position, /% buffer\.duration/)
  assert.match(position, /Math\.min\(position, buffer\.duration\)/)
})

test('preview is exclusive with the main player and releases resources', () => {
  assert.match(extractFunction('playWavPreview'), /if \(source\) stopPlayback\(\)/)
  assert.match(app, /pauseWavPreview\(\);\n\s+setBusy\(true\)/)
  const release = extractFunction('releaseWavSource')
  assert.match(release, /player\.onended = null/)
  assert.match(release, /player\.stop\(\)/)
  assert.match(release, /player\.disconnect\(\)/)
  assert.match(release, /gain\.disconnect\(\)/)
  assert.match(extractFunction('invalidate'), /resetWavPreview\(\)/)
  assert.match(extractFunction('startWavSource'), /generation !== wavPreview\.generation/)
})

test('loop toggle rebases the position and seeking restarts the node', () => {
  const toggle = extractFunction('setWavPreviewLoop')
  assert.match(toggle, /wavPreview\.offset = wavPreviewPosition\(\)/)
  assert.match(toggle, /wavPreview\.player\.loop = loop/)
  assert.match(extractFunction('seekWavPreview'), /startWavSource\(target\)/)
  assert.match(app, /wavLoopButton\.addEventListener\("click"/)
  assert.match(app, /wavWaveform\.addEventListener\("keydown"/)
})
