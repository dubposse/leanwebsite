import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const app = readFileSync(new URL('../public/social-audio/app.js', import.meta.url), 'utf8')
const start = app.indexOf('function leaveRhythmPicker(')
const end = app.indexOf('const bassHint', start)
assert.ok(start >= 0 && end > start)
const pickerHandlers = app.slice(start, end)

function createPicker(compact) {
  const callbacks = []
  const listeners = {}
  const state = { closed: 0, resumed: 0 }
  const panelChild = {}
  const toggleChild = {}
  const panel = {
    hidden: false,
    contains: target => target === panelChild,
    addEventListener: (type, listener) => { listeners[`panel:${type}`] = listener },
  }
  const toggle = {
    contains: target => target === toggleChild,
    addEventListener: (type, listener) => { listeners[`toggle:${type}`] = listener },
  }
  const document = {
    activeElement: {},
    addEventListener: (type, listener) => { listeners[`document:${type}`] = listener },
  }
  runInNewContext(pickerHandlers, {
    compactPickers: { matches: compact },
    rhythmPickerPanel: panel,
    rhythmPickerToggle: toggle,
    document,
    setTimeout: callback => callbacks.push(callback),
    closeRhythmPicker: () => { panel.hidden = true; state.closed++ },
    resumeAfterRhythmSelection: changed => { assert.equal(changed, false); state.resumed++ },
  })
  return { callbacks, document, listeners, panel, panelChild, state, toggle, toggleChild }
}

test('compact rhythm picker stays open when native selection temporarily loses focus', () => {
  const picker = createPicker(true)
  picker.listeners['toggle:focusout']({ relatedTarget: null })
  picker.listeners['panel:focusout']({ relatedTarget: null })
  picker.listeners['document:pointerdown']({ target: picker.panelChild })
  picker.listeners['document:pointerdown']({ target: picker.toggleChild })
  assert.equal(picker.callbacks.length, 0)
  assert.equal(picker.panel.hidden, false)
  assert.equal(picker.state.resumed, 0)
  picker.listeners['document:pointerdown']({ target: {} })
  assert.equal(picker.panel.hidden, true)
  assert.equal(picker.state.resumed, 1)
})

test('focus leaving the picker for another control still closes it', () => {
  const picker = createPicker(true)
  picker.listeners['panel:focusout']({ relatedTarget: {} })
  assert.equal(picker.callbacks.length, 1)
  picker.callbacks[0]()
  assert.equal(picker.panel.hidden, true)
  assert.equal(picker.state.resumed, 1)
})

test('desktop focus-loss handling remains unchanged', () => {
  const picker = createPicker(false)
  picker.listeners['document:pointerdown']({ target: {} })
  assert.equal(picker.panel.hidden, false)
  picker.listeners['panel:focusout']({ relatedTarget: null })
  picker.callbacks[0]()
  assert.equal(picker.panel.hidden, true)
  assert.equal(picker.state.resumed, 1)
})

test('phone picker controls and panels return to their desktop locations on resize', () => {
  const start = app.indexOf('function updatePickerLocations()')
  const end = app.indexOf('\nupdatePickerLocations();', start)
  assert.ok(start >= 0 && end > start)
  function element() {
    return {
      children: [],
      parentElement: null,
      focusCount: 0,
      append(...nodes) {
        for (const node of nodes) {
          if (node.parentElement) node.parentElement.children = node.parentElement.children.filter(child => child !== node)
          node.parentElement = this
          this.children.push(node)
        }
      },
      insertBefore(node, reference) {
        this.append(node)
        this.children.splice(this.children.indexOf(node), 1)
        this.children.splice(this.children.indexOf(reference), 0, node)
      },
      contains(node) {
        for (let current = node; current; current = current.parentElement) {
          if (current === this) return true
        }
        return false
      },
      focus() { this.focusCount++ },
    }
  }
  const controlsPanel = element()
  const controlsDivider = element()
  const rhythmSelector = element()
  const rhythmPickerPanel = element()
  const rhythmOption = element()
  rhythmPickerPanel.append(rhythmOption)
  rhythmSelector.append(rhythmPickerPanel)
  controlsPanel.append(rhythmSelector, controlsDivider)
  const recordModes = element()
  const recordDeck = element()
  const soundTrack = element()
  const pitchPanel = element()
  const mobilePickerActions = element()
  const soundPickerPanel = element()
  const repeatControls = element()
  soundTrack.append(pitchPanel)
  recordDeck.append(soundTrack)
  recordModes.append(recordDeck, mobilePickerActions, soundPickerPanel, repeatControls)
  const nowPlayingInfo = element()
  const trackName = element()
  nowPlayingInfo.append(trackName)
  const phoneLayout = { matches: true }
  const context = {
    document: { activeElement: rhythmOption }, phoneLayout, controlsPanel, controlsDivider,
    rhythmSelector, rhythmPickerPanel, recordModes, recordDeck, mobilePickerActions,
    soundTrack, soundPickerPanel, pitchPanel, repeatControls, nowPlayingInfo, trackName,
  }
  runInNewContext(app.slice(start, end), context)
  context.updatePickerLocations()
  assert.equal(mobilePickerActions.hidden, false)
  assert.deepEqual(mobilePickerActions.children, [rhythmSelector, soundTrack])
  assert.equal(rhythmPickerPanel.parentElement, recordModes)
  assert.equal(pitchPanel.parentElement, recordModes)
  assert.equal(trackName.parentElement, nowPlayingInfo)
  assert.equal(rhythmOption.focusCount, 1)
  phoneLayout.matches = false
  context.updatePickerLocations()
  assert.equal(mobilePickerActions.hidden, true)
  assert.equal(rhythmSelector.parentElement, controlsPanel)
  assert.equal(rhythmPickerPanel.parentElement, rhythmSelector)
  assert.equal(soundTrack.parentElement, recordDeck)
  assert.equal(pitchPanel.parentElement, soundTrack)
  assert.equal(rhythmOption.focusCount, 2)
})