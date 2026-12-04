import { MANAGED_FILE_DELIVERY_NOTICE } from '../shared/order-instructions.js'
import { renderPaidSocialAudioDownload } from './social-audio-builder.js'

const POLL_INTERVAL_MS = 4000
const MAX_POLLS = 45
const CONFIRMATION_PACKAGE_CODES = new Set([
  'artist-band-code-and-go',
  'artist-band-rundum-sorglos',
  'business-pure-code',
  'business-rundum-sorglos',
])
const EMAIL_CONFIRMATION_PACKAGE_CODES = new Set([
  'artist-band-rundum-sorglos',
  'business-rundum-sorglos',
])

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const SOCIAL_AUDIO_ORDER_REFERENCE_KEY = 'leanwebsite-social-audio-order-v1'

const BUILDER_CONTEXTS = Object.freeze({
  'artist-band': Object.freeze({
    storageKey: 'leanwebsite-artist-band-draft-v1',
    path: '/builder/artist-band',
  }),
  business: Object.freeze({
    storageKey: 'leanwebsite-business-draft-reference-v1',
    path: '/builder/business',
  }),
  'social-audio': Object.freeze({
    storageKey: SOCIAL_AUDIO_ORDER_REFERENCE_KEY,
    legacyStorageKey: 'leanwebsite-social-audio-draft-v1',
    path: '/builder/social-audio',
  }),
})

export function resolveOrderCompleteContext(search) {
  const params = new URLSearchParams(search)
  const requestedBuilder = params.get('builder')
  const builder = requestedBuilder === null ? 'artist-band' : requestedBuilder
  const context = Object.hasOwn(BUILDER_CONTEXTS, builder) ? BUILDER_CONTEXTS[builder] : null

  return {
    builder,
    context,
    returnedCancelled: params.get('checkout') === 'cancelled',
  }
}

export function supportsOrderConfirmation(packageCode) {
  return CONFIRMATION_PACKAGE_CODES.has(packageCode)
}

function readCredentials(storage, storageKey) {
  if (!storageKey) return null
  try {
    const value = JSON.parse(storage.getItem(storageKey) ?? 'null')
    return value && typeof value === 'object' && !Array.isArray(value)
      && UUID.test(value.draftId) && TOKEN.test(value.draftToken) ? value : null
  } catch {
    return null
  }
}

export function readOrderCredentials(storage, context) {
  return readCredentials(storage, context?.storageKey)
    ?? readCredentials(storage, context?.legacyStorageKey)
}

async function postJson(url, credentials) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ draftId: credentials.draftId, draftToken: credentials.draftToken }),
    cache: 'no-store',
    credentials: 'omit',
  })
}

export function renderOrderComplete(app) {
  // The builder parameter selects local context only; the credentials authorize each API request.
  const { builder, context, returnedCancelled } = resolveOrderCompleteContext(window.location.search)
  const builderPath = context?.path ?? '/'

  if (builder === 'social-audio') document.body.classList.add('social-audio-order')

  app.innerHTML = `
    <div class="ab-page">
      <header class="ab-header">
        <a class="ab-brand" href="/" aria-label="Zur LeanWebsite-Startseite">
          <span class="ab-brand-mark" aria-hidden="true">L</span><span>LeanWebsite</span>
        </a>
        <a class="ab-back" href="${builderPath}">${context ? 'Zum Builder' : 'Zur Startseite'} <span aria-hidden="true">↗</span></a>
      </header>
      <main class="ab-main">
        <section class="ab-card oc-card" aria-labelledby="oc-title" aria-live="polite">
          <h1 id="oc-title">Deine Bestellung</h1>
          <p id="oc-message" class="ab-status" data-kind="pending">Bestellstatus wird geprüft …</p>
          <p id="oc-notice" class="ab-field-hint" hidden></p>
          <div id="oc-confirmation" class="oc-confirmation" hidden>
            <p>Vielen Dank für deine Bestellung. Deine Vertragsbestätigung steht als PDF bereit.</p>
            <div id="oc-email-confirmation-flow" hidden>
              <p>${MANAGED_FILE_DELIVERY_NOTICE}</p>
            </div>
            <button id="oc-confirmation-download" class="ab-checkout-button" type="button">Vertragsbestätigung (PDF) herunterladen <span aria-hidden="true">↓</span></button>
          </div>
          <div class="oc-actions">
            <button id="oc-download" class="ab-checkout-button" type="button" hidden>Website herunterladen <span aria-hidden="true">↓</span></button>
            <button id="oc-refresh" class="ab-text-button" type="button" hidden>Status erneut prüfen</button>
            <a id="oc-builder" class="ab-text-button" href="${builderPath}" hidden>${context ? 'Zurück zum Builder' : 'Zur LeanWebsite-Startseite'}</a>
          </div>
        </section>
      </main>
    </div>`

  const message = app.querySelector('#oc-message')
  const notice = app.querySelector('#oc-notice')
  const downloadButton = app.querySelector('#oc-download')
  const confirmationPanel = app.querySelector('#oc-confirmation')
  const emailConfirmationFlow = app.querySelector('#oc-email-confirmation-flow')
  const confirmationDownloadButton = app.querySelector('#oc-confirmation-download')
  const refreshButton = app.querySelector('#oc-refresh')
  const builderLink = app.querySelector('#oc-builder')
  let polls = 0
  let timer = null
  let credentials = null

  const show = (text, kind) => {
    message.textContent = text
    message.dataset.kind = kind
  }

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(check, POLL_INTERVAL_MS)
  }

  async function check() {
    refreshButton.hidden = true
    let response

    try {
      response = await postJson('/api/orders/status', credentials)
    } catch {
      show('Die Verbindung zum Server ist fehlgeschlagen. Bitte versuche es erneut.', 'error')
      refreshButton.hidden = false
      return
    }

    if (!response.ok) {
      show(
        response.status === 404
          ? 'Zu diesem Browser wurde keine passende Bestellung gefunden.'
          : 'Der Bestellstatus konnte nicht abgerufen werden. Bitte versuche es später erneut.',
        'error',
      )
      refreshButton.hidden = response.status === 404
      builderLink.hidden = false
      return
    }

    const order = await response.json()

    if (order.package?.notice) {
      notice.textContent = order.package.notice
      notice.hidden = false
    }

    if (order.status === 'paid' && supportsOrderConfirmation(order.package?.code)) {
      show('Deine Zahlung wurde bestätigt. Vertragsbestätigung und Website stehen bereit.', 'success')
      confirmationPanel.hidden = false
      emailConfirmationFlow.hidden = !EMAIL_CONFIRMATION_PACKAGE_CODES.has(order.package?.code)
      downloadButton.hidden = !order.downloadAvailable
    } else if (order.status === 'paid' && order.package?.code === 'social-audio' && order.downloadExpired === true) {
      window.location.assign('/')
      return
    } else if (order.status === 'paid' && order.downloadAvailable && order.package?.code === 'social-audio') {
      await renderPaidSocialAudioDownload(app, credentials, order)
      return
    } else if (order.status === 'paid' && order.package?.code === 'social-audio') {
      show('Die Downloadfrist oder der Download konnte nicht geprüft werden. Bitte versuche es erneut.', 'error')
      refreshButton.hidden = false
      builderLink.hidden = false
      return
    } else if (order.status === 'paid' && order.downloadAvailable) {
      show(`Zahlung bestätigt${order.package ? ` – Paket „${order.package.name}“` : ''}. Deine Website steht bereit.`, 'success')
      confirmationPanel.hidden = true
      downloadButton.hidden = false
    } else if (order.status === 'pending') {
      polls += 1
      downloadButton.hidden = true
      confirmationPanel.hidden = true

      if (polls >= MAX_POLLS) {
        show('Die Zahlungsbestätigung steht noch aus. Das kann bei manchen Zahlungsarten etwas dauern. Du kannst den Status später erneut prüfen.', 'pending')
        refreshButton.hidden = false
        return
      }

      show(
        returnedCancelled
          ? 'Der Bezahlvorgang wurde abgebrochen oder ist noch nicht bestätigt. Ein Download ist erst nach bestätigter Zahlung möglich.'
          : 'Wir warten auf die Zahlungsbestätigung von Stripe. Das dauert meist nur wenige Sekunden. Diese Seite aktualisiert sich selbst.',
        'pending',
      )
      builderLink.hidden = !returnedCancelled
      schedule()
    } else {
      downloadButton.hidden = true
      confirmationPanel.hidden = true
      show(
        order.status === 'none'
          ? 'Es wurde noch keine Bestellung gestartet. Ein Download ist nicht möglich.'
          : 'Die Zahlung wurde nicht abgeschlossen. Ein Download ist nicht möglich.',
        'error',
      )
      builderLink.hidden = false
    }
  }

  downloadButton.addEventListener('click', async () => {
    downloadButton.disabled = true
    show('Download wird vorbereitet …', 'pending')

    try {
      const response = await postJson('/api/orders/download', credentials)

      if (!response.ok) {
        const code = (await response.json().catch(() => ({}))).code
        show(
          code === 'not_paid'
            ? 'Die Zahlung ist noch nicht bestätigt.'
            : 'Die Website konnte gerade nicht bereitgestellt werden. Es wurde nichts heruntergeladen. Bitte versuche es später erneut oder kontaktiere uns.',
          'error',
        )
        return
      }

      const url = URL.createObjectURL(await response.blob())
      const link = Object.assign(document.createElement('a'), { href: url, download: 'website.html' })
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10000)
      show('Download gestartet. Bewahre die Datei gut auf.', 'success')
    } catch {
      show('Der Download ist fehlgeschlagen. Bitte versuche es erneut.', 'error')
    } finally {
      downloadButton.disabled = false
    }
  })

  confirmationDownloadButton.addEventListener('click', async () => {
    confirmationDownloadButton.disabled = true
    show('Vertragsbestätigung wird vorbereitet …', 'pending')

    try {
      const response = await postJson('/api/orders/confirmation', credentials)

      if (!response.ok) {
        const code = (await response.json().catch(() => ({}))).code
        show(
          code === 'not_paid'
            ? 'Die Zahlung ist noch nicht bestätigt.'
            : 'Die Vertragsbestätigung konnte gerade nicht bereitgestellt werden. Bitte versuche es später erneut.',
          'error',
        )
        return
      }

      const url = URL.createObjectURL(await response.blob())

      // Extract filename from Content-Disposition header
      let fileName = 'vertragsbestaetigung.pdf'
      const disposition = response.headers.get('Content-Disposition')
      if (disposition) {
        const match = disposition.match(/filename="([^"]+)"/)
        if (match && match[1]) {
          fileName = match[1]
        }
      }

      const link = Object.assign(document.createElement('a'), {
        href: url,
        download: fileName,
      })
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10000)
      show('Vertragsbestätigung heruntergeladen.', 'success')
    } catch {
      show('Der PDF-Download ist fehlgeschlagen. Bitte versuche es erneut.', 'error')
    } finally {
      confirmationDownloadButton.disabled = false
    }
  })

  refreshButton.addEventListener('click', () => {
    polls = 0
    show('Bestellstatus wird geprüft …', 'pending')
    check()
  })

  if (!context) {
    show('Der Builder-Hinweis in dieser Rücksprung-URL ist unbekannt. Bitte öffne den passenden Builder erneut.', 'error')
    builderLink.href = '/'
    builderLink.textContent = 'Zur LeanWebsite-Startseite'
    builderLink.hidden = false
    return
  }

  credentials = readOrderCredentials(localStorage, context)

  if (!credentials) {
    show('In diesem Browser fehlen gültige Bestelldaten. Öffne die Seite bitte im Browser, in dem du bestellt hast; gelöschte oder fehlende Zugangsdaten können hier nicht wiederhergestellt werden.', 'error')
    builderLink.hidden = false
    return
  }

  check()
}
