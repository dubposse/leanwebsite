// Fixed-vocabulary diagnostics for Social Audio license issuance. Only allowlisted step and category
// names are ever logged: no messages, stacks, IDs, customer data, paths or credentials.
export const LICENSE_STEPS = Object.freeze([
  'r2_read', 'stripe_session_retrieve', 'license_file_read', 'font_read', 'pdf_render',
  'db_reserve', 'r2_write', 'r2_verify', 'db_complete', 'unknown',
])

export const LICENSE_FAILURE_CATEGORIES = Object.freeze([
  'timeout', 'network', 'authentication', 'permission', 'not_found', 'invalid_request',
  'database_constraint', 'validation', 'unknown',
])

const steps = new WeakMap()

/** Runs one step and tags a thrown object with it, without changing the error itself. */
export async function withLicenseStep(step, operation) {
  try {
    return await operation()
  } catch (error) {
    if (error !== null && typeof error === 'object' && LICENSE_STEPS.includes(step) && !steps.has(error)) {
      steps.set(error, step)
    }
    throw error
  }
}

function field(error, name) {
  const value = error?.[name]
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

function categorize(error) {
  if (error?.name === 'SocialAudioLicensePdfError') return 'validation'
  const name = field(error, 'name')
  const type = field(error, 'type')
  const code = field(error, 'code')
  const status = Number(error?.$metadata?.httpStatusCode ?? error?.statusCode ?? error?.status)
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'ABORT_ERR'
    || code === 'ECONNABORTED' || /timeout/i.test(code)) return 'timeout'
  if (type === 'StripeAuthenticationError' || status === 401) return 'authentication'
  if (type === 'StripePermissionError' || status === 403) return 'permission'
  if (type === 'StripeInvalidRequestError' || status === 400) return 'invalid_request'
  if (code === 'ENOENT' || name === 'NoSuchKey' || status === 404) return 'not_found'
  if (type === 'StripeConnectionError' || ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'].includes(code)) {
    return 'network'
  }
  if (/^23[0-9A-Z]{3}$/.test(code)) return 'database_constraint'
  return 'unknown'
}

/** Returns a log line built only from allowlisted values. */
export function describeLicenseFailure(error, fallbackStep = 'unknown') {
  const tagged = error !== null && typeof error === 'object' ? steps.get(error) : undefined
  const step = LICENSE_STEPS.includes(tagged) ? tagged : LICENSE_STEPS.includes(fallbackStep) ? fallbackStep : 'unknown'
  const category = categorize(error)
  return `social audio license diagnostic: step=${step} category=${LICENSE_FAILURE_CATEGORIES.includes(category) ? category : 'unknown'}`
}
