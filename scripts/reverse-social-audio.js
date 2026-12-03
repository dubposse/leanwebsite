import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { getSql } from '../api/_lib/db.js'
import { UUID_PATTERN } from '../api/_lib/drafts.js'
import { reverseSocialAudioOrder } from '../api/_lib/social-audio-reversal.js'

if (process.env.SOCIAL_AUDIO_REVERSAL_ENABLED !== 'true') {
  console.error('Die manuelle Social-Audio-Rückabwicklung ist nicht freigeschaltet.')
  process.exitCode = 1
} else if (!stdin.isTTY || !stdout.isTTY) {
  console.error('Eine interaktive Bestätigung am Terminal ist erforderlich.')
  process.exitCode = 1
} else {
  const terminal = createInterface({ input: stdin, output: stdout })
  try {
    const orderId = (await terminal.question('Bestell-UUID der bereits rückabgewickelten Social-Audio-Bestellung: ')).trim()
    if (!UUID_PATTERN.test(orderId)) throw new Error('Ungültige Bestell-ID.')

    console.log('Dieser Vorgang erstattet keine Zahlung. Er sperrt die regulären Downloads dieser Bestellung.')
    const confirmation = await terminal.question(`Zum Bestätigen SPERREN ${orderId.toLowerCase()} eingeben: `)
    if (confirmation !== `SPERREN ${orderId.toLowerCase()}`) throw new Error('Vorgang nicht bestätigt.')

    await reverseSocialAudioOrder({ sql: getSql(), orderId })
    console.log('Social-Audio-Bestellung gesperrt.')
  } catch (error) {
    if (error.message === 'Ungültige Bestell-ID.' || error.message === 'Vorgang nicht bestätigt.'
      || error.message === 'Keine bezahlte Social-Audio-Bestellung mit dieser ID gefunden.') {
      console.error(error.message)
    } else {
      console.error('Die Statusänderung ist fehlgeschlagen. Datenbankverbindung und Berechtigungen prüfen.')
    }
    process.exitCode = 1
  } finally {
    terminal.close()
  }
}
