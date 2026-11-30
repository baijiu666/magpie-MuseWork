export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  auditBlocked: "audit_blocked",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  concurrencyConflict: "concurrency_conflict",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  notImplemented: "not_implemented",
  quotaExhausted: "quota_exhausted",
  planRequired: "plan_required",
  accountDisabled: "account_disabled",
})

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", ...extra } = {}) {
    super(String(message ?? ""))
    this.name = "ApiError"
    if (status) this.status = status
    if (code) this.code = code
    Object.assign(this, extra)
  }
}

export function upstreamError(message, status = 0, extra = {}) {
  return new ApiError(message, { status, ...extra })
}

const AUTH_CODE = /INVALID_TOKEN|TOKEN_EXPIRED|SESSION_EXPIRED|UNAUTHORIZED|LOGIN_REQUIRED|INVALID_CREDENTIALS|WRONG_PASSWORD/

function isAuthCode(code) {
  return AUTH_CODE.test(String(code || "").toUpperCase())
}

export function isAuthFailure(error) {
  if (error?.sessionExpired) return true
  const code = String(error?.upstreamCode || error?.code || "")
  if (code) return isAuthCode(code)
  return Number(error?.status) === 401
}

export function upstreamStatus(code, status = 0) {
  const declared = Number(status) || 0
  const key = String(code || "").toUpperCase()
  if (key) {
    if (isAuthCode(key)) return 401
    if (/ACCOUNT_BANNED|ACCOUNT_DISABLED|FORBIDDEN|PERMISSION_DENIED|NO_PERMISSION/.test(key)) return 403
    if (/PLAN_REQUIRED|SUBSCRIPTION_REQUIRED/.test(key)) return 403
    if (/INSUFFICIENT_CREDITS|QUOTA_EXHAUSTED|BALANCE_NOT_ENOUGH/.test(key)) return 402
    if (/MODEL_NOT_FOUND|NO_SUCH_MODEL|MODEL_UNAVAILABLE/.test(key)) return 404
    if (/CONCURRENT|CONFLICT|ALREADY_EXISTS/.test(key)) return 409
    if (/TOO_MANY_REQUESTS|RATE_LIMIT|RATE_LIMITED|THROTTL/.test(key)) return 429
    if (/TIMEOUT|DEADLINE_EXCEEDED/.test(key)) return 504
    if (/BAD_REQUEST|INVALID_ARGUMENT|INVALID_REQUEST|VALIDATION|AUDIT|CONTENT/.test(key)) return declared === 422 ? 422 : 400
    if (/INTERNAL|UNAVAILABLE|SERVICE_ERROR|SERVER_ERROR/.test(key)) return 503
  }
  if (declared === 400 || declared === 401 || declared === 402 || declared === 403 ||
      declared === 404 || declared === 409 || declared === 422 || declared === 429 || declared === 504) return declared
  if (declared >= 500) return 503
  return 502
}

export function errorCode(error) {
  if (error?.accountDisabled) return CODES.accountDisabled
  if (error?.audit) return CODES.auditBlocked
  if (error?.internal) return CODES.internalError
  if (error?.idle) return CODES.upstreamTimeout
  const status = Number(error?.status) || 0
  if (status === 400 || status === 422) return CODES.invalidRequest
  if (status === 401) return CODES.sessionExpired
  if (status === 402) return CODES.quotaExhausted
  if (status === 403) return CODES.planRequired
  if (status === 404) return CODES.modelNotFound
  if (status === 409) return CODES.concurrencyConflict
  if (status === 429) return CODES.rateLimited
  if (status === 501) return CODES.notImplemented
  if (status === 503) return CODES.upstreamUnavailable
  if (status === 504) return CODES.upstreamTimeout
  return CODES.upstreamError
}

export function chatErrorStatus(error) {
  const status = Number(error?.status) || 0
  if (error?.audit) return 400
  if (status === 401) return 401
  if (status === 403) return 403
  if (status === 402) return 402
  if (status === 409) return 409
  if (status === 429) return 429
  if (status === 400 || status === 404 || status === 422) return status
  return status >= 500 ? status : 502
}

const AUTH_TEXT = /unauthor|sign[\s-]?in|log[\s-]?in|登录|凭据|credential|token|session|expired/i

export function signInHeaders(error) {
  const status = Number(error?.status) || 0
  if (status !== 401 && status !== 403) return {}
  if (error?.sessionExpired || error?.accountDisabled) return {}
  const code = String(error?.upstreamCode || error?.code || "")
  if (isAuthCode(code)) return {}
  if (status === 401 && (AUTH_TEXT.test(code) || AUTH_TEXT.test(String(error?.message || "")))) return {}
  return { "X-Magpie-Sign-In": "kept" }
}

export function errorResponse(message, status, code, headers = {}) {
  return new Response(JSON.stringify({
    error: {
      message: String(message ?? "MuseWork 请求失败"),
      type: status === 401 ? "authentication_error" : status >= 500 ? "upstream_error" : "invalid_request_error",
      code: code || errorCode({ status }),
      status,
    },
  }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  })
}

export function businessError(code, message, { status = 0, prefix = "MuseWork" } = {}) {
  const error = upstreamError(`${prefix} 上游返回 ${code || status || "错误"}：${message}`, upstreamStatus(code, status), { upstreamCode: code })
  const upper = String(code).toUpperCase()
  if (isAuthCode(upper)) error.sessionExpired = true
  if (/ACCOUNT_BANNED|ACCOUNT_DISABLED/.test(upper)) error.accountDisabled = true
  if (/AUDIT/.test(upper)) error.audit = true
  return error
}

export function httpError(status, body, prefix = "MuseWork") {
  const info = body && typeof body === "object" ? body : {}
  const code = typeof info.code === "string" ? info.code : ""
  const message = typeof info.message === "string" && info.message
    ? info.message
    : typeof info.error === "string" && info.error
      ? info.error
      : typeof info.error?.message === "string" && info.error.message
        ? info.error.message
        : typeof body === "string" && body.trim()
          ? body.trim().slice(0, 4096)
          : `HTTP ${status}`
  const error = businessError(code, message, { status, prefix })
  if (error.status === 404 && !/MODEL_NOT_FOUND|NO_SUCH_MODEL|MODEL_UNAVAILABLE/i.test(code)) error.status = 502
  return error
}
