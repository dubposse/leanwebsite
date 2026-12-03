const STATUS_INTERVAL_MS = 30_000

function parseWindow(status) {
  const expiresAt = Date.parse(status?.downloadExpiresAt)
  const serverTime = Date.parse(status?.serverTime)
  if (status?.package?.code !== 'social-audio' || status.status !== 'paid'
    || typeof status.downloadExpired !== 'boolean'
    || !Number.isFinite(expiresAt) || !Number.isFinite(serverTime)) {
    throw new Error('Die Downloadfrist konnte nicht geprüft werden. Bitte versuche es erneut.')
  }
  return { expiresAt, serverTime }
}

export function formatSocialAudioExpiry(status) {
  const { expiresAt } = parseWindow(status)
  return new Intl.DateTimeFormat('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(expiresAt))
}

export function startSocialAudioExpiryMonitor(initialStatus, {
  getStatus,
  onExpired,
  onError,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  visibilityTarget = document,
}) {
  let timer
  let running = false
  let stopped = false

  function schedule(status) {
    const { expiresAt, serverTime } = parseWindow(status)
    if (status.downloadExpired) {
      stop()
      onExpired()
      return
    }
    if (!status.downloadAvailable) throw new Error('Der Download ist derzeit nicht verfügbar.')
    timer = setTimer(check, Math.min(STATUS_INTERVAL_MS, Math.max(100, expiresAt - serverTime)))
  }

  async function check() {
    if (running || stopped) return
    clearTimer(timer)
    running = true
    try {
      const status = await getStatus()
      if (!stopped) schedule(status)
    } catch (error) {
      if (!stopped) {
        onError(error)
        timer = setTimer(check, STATUS_INTERVAL_MS)
      }
    } finally {
      running = false
    }
  }

  function onVisibilityChange() {
    if (visibilityTarget.visibilityState === 'visible') check()
  }

  function stop() {
    stopped = true
    clearTimer(timer)
    visibilityTarget.removeEventListener('visibilitychange', onVisibilityChange)
  }

  schedule(initialStatus)
  if (!stopped) {
    visibilityTarget.addEventListener('visibilitychange', onVisibilityChange)
    check()
  }
  return stop
}
