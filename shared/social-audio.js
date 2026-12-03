const rhythmStyles = [
  'bounce',
  'flow',
  'rush',
  'house',
  'trap',
  'breakbeat',
  'afro',
  'garage',
  'jersey',
  'dembow',
]
const rhythmVariants = ['', 'air', 'switch', 'drive', 'intro', 'outro', 'fill']
const kits = ['punchy', 'soft', 'analog', 'digital', 'lofi', 'clean']
const melodyModes = ['original', 'reverse', 'alternate', 'skip', 'single', 'up', 'down', 'random']
const melodySounds = [
  'BabyDoctor.wav',
  'AtlPcC5.wav',
  'BaliOrC4.wav',
  'FmDanceF1.wav',
  'BriAG1C2.wav',
  'ChordSiD4.wav',
  'CleanGtC2.wav',
  'CoBaz2C1.wav',
  'DigiEnsA2.wav',
  'FmBaz1C0.wav',
  'FmBaz2C1.wav',
  'HousOrgB0.wav',
  'JazOrgB0.wav',
  'Mono EP V-Dist G1.aif',
  'MuteGt2C1.wav',
  'OanniKnock.wav',
  'MetoneF0.wav',
  'RezBaz1F0.wav',
  'SinBazC0.wav',
  'SweEP1C3.wav',
  'SynOrgB0.wav',
  'TablaG4.wav',
  'TGunC2.wav',
  'Timpa1G4.wav',
  'Timpa2D5.wav',
  'TrumpC3.wav',
  'TyphC3.wav',
  'Uniglide G long.wav',
  'ViolinC3.wav',
  'Wigg.wav',
]

const fields = [
  'rhythm',
  'kit',
  'melodyMode',
  'melodySound',
  'melodySeed',
  'chordMode',
  'cleanUp',
  'repeatRate',
  'repeatStep',
  'repeatCount',
  'kitPitch',
  'vibrato',
  'pitchTarget',
  'energy',
  'bass',
  'space',
  'melody',
  'saturation',
  'release',
]
const fieldSet = new Set(fields)
const repeatCounts = [0, 1, 2, 4, 8]

export function normalizeSocialAudioConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Social Audio benötigt eine Loop-Konfiguration.')
  }
  const keys = Object.keys(input)
  if (keys.length !== fields.length || keys.some(key => !fieldSet.has(key))) {
    throw new Error('Die Social-Audio-Konfiguration enthält fehlende oder unbekannte Felder.')
  }

  const allowedRhythms = rhythmStyles.flatMap(style =>
    rhythmVariants.map(variant => variant ? `${style}-${variant}` : style),
  )
  if (!allowedRhythms.includes(input.rhythm)) throw new Error('Der ausgewählte Rhythmus ist ungültig.')
  if (!kits.includes(input.kit)) throw new Error('Das ausgewählte Sound-Kit ist ungültig.')
  if (!melodyModes.includes(input.melodyMode)) throw new Error('Die Melodie-Folge ist ungültig.')
  if (!melodySounds.includes(input.melodySound)) throw new Error('Der Melodie-Sound ist ungültig.')
  if (!['kit', 'vibrato'].includes(input.pitchTarget)) throw new Error('Das Pitch-Ziel ist ungültig.')
  if (typeof input.cleanUp !== 'boolean') throw new Error('Die Hi-Hat-Einstellung ist ungültig.')

  const integers = [
    ['melodySeed', 1, 124],
    ['chordMode', 0, 4],
    ['repeatRate', 0, 3],
    ['repeatStep', 0, 7],
    ['kitPitch', -7, 7],
    ['vibrato', 0, 100],
  ]
  for (const [field, min, max] of integers) {
    if (!Number.isInteger(input[field]) || input[field] < min || input[field] > max) {
      throw new Error(`Die Social-Audio-Einstellung „${field}“ ist ungültig.`)
    }
  }
  if (!repeatCounts.includes(input.repeatCount)) throw new Error('Die Anzahl der Melodie-Wiederholungen ist ungültig.')

  for (const field of ['energy', 'bass', 'space', 'melody', 'saturation', 'release']) {
    const min = field === 'release' ? 0.05 : 0
    if (!Number.isFinite(input[field]) || input[field] < min || input[field] > 1) {
      throw new Error(`Die Social-Audio-Einstellung „${field}“ ist ungültig.`)
    }
  }
  if (['digital', 'lofi'].includes(input.kit) && input.bass !== 0) {
    throw new Error('Der Bass ist bei diesem Sound-Kit nicht verfügbar.')
  }

  return Object.fromEntries(fields.map(field => [field, input[field]]))
}
