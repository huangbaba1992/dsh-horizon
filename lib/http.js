/** dsh-horizon — 同源 HTTP 路由的公共零件。 */

export const MAX_BODY_BYTES = 256 * 1024

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function sendJson(response, statusCode, value, options = {}) {
  if (response.headersSent) {
    response.end()
    return
  }
  const body = JSON.stringify(value)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  }
  response.writeHead(statusCode, headers)
  if (options.head === true) response.end()
  else response.end(body)
}

export function sendText(response, statusCode, text, headers = {}, options = {}) {
  if (response.headersSent) {
    response.end()
    return
  }
  const body = String(text ?? '')
  response.writeHead(statusCode, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
  })
  if (options.head === true) response.end()
  else response.end(body)
}

export function failure(response, error) {
  if (response.headersSent) {
    try {
      response.end()
    } catch {
      /* 已经结束 */
    }
    return
  }
  const status = Number.isInteger(error?.status) ? error.status : 500
  const code = typeof error?.code === 'string' ? error.code : 'upstream-error'
  const message = typeof error?.message === 'string' && error.message !== '' ? error.message : '操作失败'
  sendJson(response, status === 500 && code === 'upstream-error' ? 502 : status, {
    ok: false,
    code,
    error: message,
    details: error?.details ?? null,
  })
}

export function sameOrigin(request) {
  const origin = request.headers.origin
  if (origin === undefined || origin === '') return true
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

export function readJsonBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let settled = false
    request.on('data', chunk => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > limit) {
        settled = true
        reject(new HttpError(413, 'body-too-large', '请求内容过大'))
        return
      }
      chunks.push(buffer)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new HttpError(400, 'invalid-json', '请求体不是合法 JSON'))
      }
    })
    request.on('error', error => {
      if (settled) return
      settled = true
      reject(new HttpError(400, 'invalid-request', error?.message ?? '请求读取失败'))
    })
  })
}

export function queryOf(requestUrl) {
  try {
    return new URL(String(requestUrl ?? '/'), 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

export function methodNotAllowed(response, allowed) {
  response.writeHead(405, { allow: allowed.join(', '), 'cache-control': 'no-store' })
  response.end()
}
