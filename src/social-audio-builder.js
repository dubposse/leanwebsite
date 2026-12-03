import { formatSocialAudioExpiry, startSocialAudioExpiryMonitor } from './social-audio-expiry.js'
import { SOCIAL_AUDIO_LICENSE_VERSION } from '../shared/music-license-version.js'

const DRAFT_REFERENCE_KEY = 'leanwebsite-social-audio-draft-v1'
const DRAFT_SETTINGS_KEY = 'leanwebsite-social-audio-settings'
const BUILDER = 'social-audio'
const PACKAGE = 'social-audio'
const ORDER_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function describeSocialAudioLicenseStatus(status) {
  if (status === 'needs_review' || status === 'not_available') {
    return { message: 'Der Lizenznachweis muss manuell geprüft werden. Bitte kontaktiere uns unter Angabe deiner Bestell-ID.', canRetry: false }
  }
  return {
    message: status === 'processing' ? 'Dein Lizenznachweis wird erstellt.'
      : 'Dein Lizenznachweis konnte momentan nicht bereitgestellt werden. Bitte versuche es erneut.',
    canRetry: true,
  }
}

async function readJsonResponse(response) {
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error(`Der Server hat keine JSON-Antwort geliefert (${response.status}).`)
  }
  const body = await response.json()
  if (!response.ok) {
    const error = new Error(body.error || body.message || `Anfrage fehlgeschlagen (${response.status}).`)
    error.code = body.code
    throw error
  }
  return body
}

export async function downloadPaidSocialAudio(credentials, audio) {
  const response = await fetch('/api/orders/social-audio-download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(credentials),
  })
  let result
  try {
    result = await readJsonResponse(response)
  } catch (error) {
    if (error.code === 'download_expired') {
      window.location.assign('/')
      return
    }
    throw error
  }
  if (typeof result.orderId !== 'string' || !ORDER_UUID_V4.test(result.orderId)) {
    throw new Error('Die Bestell-ID fehlt oder ist ungültig. Bitte versuche den Download erneut.')
  }

  audio.setSettings(result.data)
  const wav = await audio.getWav()
  const url = URL.createObjectURL(wav)
  const link = document.createElement('a')
  link.href = url
  link.download = `social-audio-${result.orderId.toLowerCase()}.wav`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

function showMountError(app, error) {
  const section = document.createElement('section')
  section.className = 'social-audio-error'
  section.setAttribute('role', 'alert')
  const heading = document.createElement('h1')
  heading.textContent = 'Social Audio konnte nicht geladen werden.'
  const message = document.createElement('p')
  message.textContent = error.message
  const link = document.createElement('a')
  link.href = '/'
  link.textContent = 'Zur Startseite'
  section.append(heading, message, link)
  app.replaceChildren(section)
}

async function mountBuilder(app) {
  const response = await fetch('/social-audio/index.html')
  if (!response.ok) {
    throw new Error(`Die Builder-Vorlage konnte nicht geladen werden (${response.status}).`)
  }

  const template = new DOMParser().parseFromString(await response.text(), 'text/html')
  const shell = template.body.querySelector('.page-shell')
  if (!shell) throw new Error('Die Builder-Vorlage enthält keine Studio-Oberfläche.')
  app.replaceChildren(shell)
  document.title = 'Social Audio – Builder | LeanWebsite Studio'

  const stylesheet = document.createElement('link')
  stylesheet.rel = 'stylesheet'
  stylesheet.href = '/social-audio/style.css'
  document.head.append(stylesheet)

  await new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/social-audio/app.js'
    script.addEventListener('load', resolve, { once: true })
    script.addEventListener('error', () => reject(new Error('Die Audio-Engine konnte nicht geladen werden.')), { once: true })
    document.body.append(script)
  })

  if (!window.socialAudio) throw new Error('Die Audio-Engine wurde nicht initialisiert.')
  return window.socialAudio
}

function readDraftReference() {
  const stored = localStorage.getItem(DRAFT_REFERENCE_KEY)
  if (!stored) return null

  try {
    const reference = JSON.parse(stored)
    if (typeof reference.draftId === 'string' && typeof reference.draftToken === 'string') {
      return reference
    }
  } catch {
    localStorage.removeItem(DRAFT_REFERENCE_KEY)
  }

  localStorage.removeItem(DRAFT_REFERENCE_KEY)
  return null
}

function saveDraftReference(reference) {
  localStorage.setItem(DRAFT_REFERENCE_KEY, JSON.stringify(reference))
}

async function createDraft() {
  const response = await fetch('/api/drafts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ builder: BUILDER }),
  })
  const reference = await readJsonResponse(response)
  if (typeof reference.draftId !== 'string' || typeof reference.draftToken !== 'string') {
    throw new Error('Die Entwurfsreferenz fehlt in der Serverantwort.')
  }
  saveDraftReference(reference)
  return reference
}

async function saveConfiguration(reference, data) {
  const response = await fetch(`/api/drafts/${encodeURIComponent(reference.draftId)}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${reference.draftToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ builder: BUILDER, data }),
  })
  await readJsonResponse(response)
}

async function startCheckout(reference) {
  const response = await fetch('/api/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      builder: BUILDER,
      package: PACKAGE,
      draftId: reference.draftId,
      draftToken: reference.draftToken,
      licenseConsent: true,
      licenseVersion: SOCIAL_AUDIO_LICENSE_VERSION,
    }),
  })
  const result = await readJsonResponse(response)
  if (typeof result.url !== 'string' || !result.url.startsWith('https://checkout.stripe.com/')) {
    throw new Error('Der Server hat keine gültige Checkout-Adresse geliefert.')
  }
  window.location.assign(result.url)
}

export async function renderSocialAudioBuilder(app) {
  try {
    const audio = await mountBuilder(app)
    let reference = null
    let saveTimer
    let saveQueue = Promise.resolve()
    let restoring = false
    let localSettings = null

    try {
      reference = readDraftReference()
      localSettings = localStorage.getItem(DRAFT_SETTINGS_KEY)
    } catch (error) {
      audio.setMessage(`Der lokale Entwurfsspeicher ist nicht verfügbar. ${error.message}`)
    }

    if (localSettings) {
      try {
        restoring = true
        audio.setSettings(JSON.parse(localSettings))
      } catch (error) {
        audio.setMessage(`Der lokal gespeicherte Entwurf konnte nicht wiederhergestellt werden. ${error.message}`)
      } finally {
        restoring = false
      }
    }

    if (reference) {
      try {
        const draftResponse = await fetch(`/api/drafts/${encodeURIComponent(reference.draftId)}`, {
          headers: { Authorization: `Bearer ${reference.draftToken}` },
        })
        if (draftResponse.status === 404) {
          localStorage.removeItem(DRAFT_REFERENCE_KEY)
          reference = null
        } else {
          const draft = await readJsonResponse(draftResponse)
          if (draft.builder !== BUILDER || !draft.data) {
            throw new Error('Der gespeicherte Entwurf gehört nicht zum Social Audio Builder.')
          }
          restoring = true
          audio.setSettings(draft.data)
          localStorage.setItem(DRAFT_SETTINGS_KEY, JSON.stringify(draft.data))
        }
      } catch (error) {
        audio.setMessage(`Der gespeicherte Entwurf konnte nicht geladen werden. ${error.message}`)
      } finally {
        restoring = false
      }
    }

    audioSettingsChanged(audio, () => reference, value => { reference = value }, () => restoring, {
      getQueue: () => saveQueue,
      setQueue: value => { saveQueue = value },
      getTimer: () => saveTimer,
      setTimer: value => { saveTimer = value },
    })

    window.socialAudioCheckout = async (config) => {
      if (!app.querySelector('#music-license-consent')?.checked) {
        throw new Error('Bitte akzeptiere die Musiknutzungsrechte vor dem Kauf.')
      }
      clearTimeout(saveTimer)
      await saveQueue
      reference ||= await createDraft()
      await saveConfiguration(reference, config)
      await startCheckout(reference)
    }
  } catch (error) {
    showMountError(app, error)
  }
}

function audioSettingsChanged(audio, getReference, setReference, isRestoring, queue) {
  window.socialAudioSettingsChanged = (config) => {
    try {
      localStorage.setItem(DRAFT_SETTINGS_KEY, JSON.stringify(config))
    } catch (error) {
      audio.setMessage(`Der Entwurf konnte nicht lokal gespeichert werden. ${error.message}`)
    }
    if (isRestoring()) return

    clearTimeout(queue.getTimer())
    queue.setTimer(setTimeout(() => {
      const save = async () => {
        let reference = getReference()
        if (!reference) {
          reference = await createDraft()
          setReference(reference)
        }
        await saveConfiguration(reference, config)
      }
      const pending = queue.getQueue().then(save)
      queue.setQueue(pending.catch(error => {
        audio.setMessage(`Der Entwurf konnte nicht auf dem Server gespeichert werden. ${error.message}`)
      }))
    }, 500))
  }
  window.socialAudioSettingsChanged(audio.getSettings())
}

export async function renderPaidSocialAudioDownload(app, credentials, order) {
  try {
    const expiresAt = formatSocialAudioExpiry(order)
    const audio = await mountBuilder(app)
    const shell = app.querySelector('.page-shell')
    shell.classList.add('paid-download')
    shell.querySelector('.intro').hidden = true
    shell.querySelector('.studio-body').hidden = true
    shell.querySelector('.wav-preview-button').hidden = true
    shell.querySelector('#download span:first-child').innerHTML = 'GEKAUFTEN LOOP HERUNTERLADEN<small>STEREO-WAV · 44.1 KHZ</small>'
    shell.querySelector('.studio-title').lastChild.textContent = 'Dein Loop ist fertig'
    window.socialAudioDownloadPaid = () => downloadPaidSocialAudio(credentials, audio)
    window.socialAudioSettingsChanged = null
    shell.querySelector('.bottom-note').textContent = 'ZAHLUNG BESTÄTIGT · DEIN LOOP WIRD IM BROWSER ALS WAV ERZEUGT'
    const confirmation = document.createElement('p')
    confirmation.className = 'message paid-confirmation'
    confirmation.textContent = `Deine Zahlung wurde bestätigt. Der Download ist bis ${expiresAt} (deine lokale Zeitzone) verfügbar. Sichere deine WAV-Datei dauerhaft selbst. Deine erworbenen Musiknutzungsrechte gelten zeitlich unbegrenzt.`
    shell.querySelector('#message').before(confirmation)
    const licensePanel = document.createElement('section')
    licensePanel.className = 'download-terms license-download'
    licensePanel.innerHTML = `
      <h3>Lizenznachweis</h3>
      <p>PDF · Personalisiert · Version 1.0</p>
      <p class="license-order"></p>
      <p class="license-status" role="status">Dein Lizenznachweis wird erstellt.</p>
      <button class="download-button license-download-button" type="button" hidden>Lizenznachweis herunterladen</button>
      <button class="download-button license-retry" type="button" hidden>Erneut versuchen</button>
      <p>Bei anhaltenden Problemen wende dich unter Angabe deiner Bestell-ID an <a href="mailto:kontakt@matthiasbrehm.de">kontakt@matthiasbrehm.de</a>. Dein Musik-Loop und deine erworbenen Nutzungsrechte bleiben davon unberührt.</p>
      <p>Sichere beide Dateien dauerhaft selbst. <a href="/musiknutzungsrechte">Musiknutzungsrechte</a></p>`
    shell.querySelector('#message').before(licensePanel)
    const status = licensePanel.querySelector('.license-status')
    const download = licensePanel.querySelector('.license-download-button')
    const retry = licensePanel.querySelector('.license-retry')
    let orderId = ORDER_UUID_V4.test(order.orderId ?? '') ? order.orderId : null
    if (orderId) licensePanel.querySelector('.license-order').textContent = `Bestell-ID: ${orderId}`
    async function checkLicense() {
      retry.hidden = true
      download.hidden = true
      status.textContent = 'Dein Lizenznachweis wird erstellt.'
      try {
        const response = await fetch('/api/orders/social-audio-license-status', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(credentials), cache: 'no-store',
        })
        const result = await readJsonResponse(response)
        if (!ORDER_UUID_V4.test(result.orderId ?? '')) throw new Error('Bestell-ID nicht verfügbar.')
        if (orderId && result.orderId.toLowerCase() !== orderId.toLowerCase()) {
          throw new Error('Die Bestell-ID stimmt nicht überein.')
        }
        orderId = result.orderId
        licensePanel.querySelector('.license-order').textContent = `Bestell-ID: ${orderId}`
        if (result.status === 'ready') {
          status.textContent = 'Dein Lizenznachweis ist bereit.'
          download.hidden = false
        } else {
          const presentation = describeSocialAudioLicenseStatus(result.status)
          status.textContent = presentation.message
          retry.hidden = !presentation.canRetry
        }
      } catch (error) {
        if (error.code === 'download_expired') return window.location.assign('/')
        status.textContent = 'Dein Lizenznachweis konnte momentan nicht bereitgestellt werden. Bitte versuche es erneut.'
        retry.hidden = false
      }
    }
    retry.addEventListener('click', checkLicense)
    download.addEventListener('click', async () => {
      download.disabled = true
      try {
        const response = await fetch('/api/orders/social-audio-license', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(credentials), cache: 'no-store',
        })
        if (!response.ok) await readJsonResponse(response)
        if (!response.headers.get('content-type')?.startsWith('application/pdf')) throw new Error('Ungültige PDF-Antwort.')
        const url = URL.createObjectURL(await response.blob())
        const link = document.createElement('a')
        link.href = url
        link.download = `social-audio-${orderId.toLowerCase()}-license.pdf`
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 10000)
      } catch (error) {
        if (error.code === 'download_expired') return window.location.assign('/')
        status.textContent = 'Dein Lizenznachweis konnte momentan nicht bereitgestellt werden. Bitte versuche es erneut.'
        retry.hidden = false
      } finally {
        download.disabled = false
      }
    })
    void checkLicense()
    startSocialAudioExpiryMonitor(order, {
      getStatus: async () => {
        const response = await fetch('/api/orders/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(credentials),
          cache: 'no-store',
        })
        return readJsonResponse(response)
      },
      onExpired: () => window.location.assign('/'),
      onError: error => audio.setMessage(`Die Downloadfrist konnte nicht geprüft werden. ${error.message}`),
    })
  } catch (error) {
    showMountError(app, error)
  }
}
