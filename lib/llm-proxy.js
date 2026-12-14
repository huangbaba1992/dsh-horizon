/**
 * dsh-horizon — 本机 LLM 转发（给 opencode-go 这类「非标准」网关用）。
 *
 * 为什么需要它：opencode 的 Go 网关是 OpenAI 兼容的，但每个请求必须带
 * `x-opencode-session` 头，而 Horizon 的 OpenAIClient 只认 base_url/api_key，
 * 发不了自定义头。这里在本机起一个转发：
 *
 *   Horizon → http://127.0.0.1:<port>/v1/chat/completions
 *           → https://opencode.ai/inference/go/v1/chat/completions（补上 session 头）
 *
 * 只转发 /v1/*，只监听回环地址，Authorization 原样透传（不读不存 key）。
 */
import http from 'node:http'
import { randomUUID } from 'node:crypto'

const UPSTREAM = 'https://opencode.ai/inference/go'
const MAX_BODY = 32 * 1024 * 1024

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * 启动转发。返回 { ok, port, close }；端口被占用等失败时 ok:false，
 * 由调用方在 /state 里如实报告，而不是静默降级。
 */
export function startLlmProxy(options = {}) {
  const port = Number(options.port) || 47915
  return new Promise(resolve => {
    let closed = false
    const server = http.createServer(async (request, response) => {
      const url = String(request.url ?? '')
      if (!url.startsWith('/v1/')) {
        sendJson(response, 404, { error: { message: 'only /v1/* is proxied' } })
        return
      }
      let body
      try {
        body = await readBody(request)
      } catch (error) {
        sendJson(response, 413, { error: { message: error?.message ?? 'body too large' } })
        return
      }
      const headers = {
        'content-type': request.headers['content-type'] ?? 'application/json',
        'x-opencode-session': randomUUID(),
        'user-agent': 'dsh-horizon/0.1 (local proxy)',
      }
      if (typeof request.headers.authorization === 'string') {
        headers.authorization = request.headers.authorization
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 600_000)
      request.on('aborted', () => controller.abort())
      let upstream
      try {
        upstream = await fetch(`${UPSTREAM}${url}`, {
          method: request.method,
          headers,
          body: body.length > 0 ? body : undefined,
          signal: controller.signal,
        })
      } catch (error) {
        clearTimeout(timer)
        sendJson(response, 502, { error: { message: `upstream failed: ${error?.message ?? error}` } })
        return
      }
      try {
        response.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          'cache-control': 'no-store',
        })
        if (upstream.body) {
          for await (const chunk of upstream.body) response.write(chunk)
        }
        response.end()
      } catch (error) {
        try {
          response.destroy()
        } catch {
          /* 连接已经断了 */
        }
        void error
      } finally {
        clearTimeout(timer)
      }
    })

    server.on('error', error => {
      resolve({ ok: false, port, error: error?.message ?? String(error), close: async () => {} })
    })
    server.listen(port, '127.0.0.1', () => {
      resolve({
        ok: true,
        port: server.address()?.port ?? port,
        close: () =>
          new Promise(done => {
            if (closed) {
              done()
              return
            }
            closed = true
            try {
              server.close(() => done())
            } catch {
              done()
            }
          }),
      })
    })
  })
}
