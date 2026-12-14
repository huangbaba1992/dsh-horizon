/**
 * dsh-horizon — Python 桥。
 *
 * 上游不改一行：所有能力都通过它自带的 staged 服务脚本调用
 *   uv run python <checkout>/skills/horizon/scripts/horizon_ops.py <op> --params '{...}'
 * stdout 是唯一一个 JSON 结果，stderr 是 Rich 日志。注意 ok:true 只代表「调用返回」，
 * 业务成不成功还要看 missing_env / fetch_status / kept / status 等字段。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'

import { parseJsonOutput, tailLines } from './util.js'

const STDERR_LIMIT_BYTES = 48 * 1024
const STDOUT_LIMIT_BYTES = 8 * 1024 * 1024

export class BridgeError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.details = details
  }
}

// 由插件在需要时注入的额外环境变量（比如从 DSH 凭据库取出的 OPENCODE_API_KEY）。
// 只放当前配置真正需要的那几个名字，不是把整个凭据库倒进来。
let secretEnv = {}

export function setSecretEnv(map) {
  secretEnv = map && typeof map === 'object' ? { ...map } : {}
}

function childEnv(uv) {
  const env = { ...process.env, ...secretEnv }
  const uvDir = uv !== '' ? path.dirname(uv) : ''
  const parts = String(env.PATH ?? '').split(path.delimiter).filter(Boolean)
  if (uvDir !== '' && !parts.includes(uvDir)) parts.unshift(uvDir)
  env.PATH = parts.join(path.delimiter)
  env.PYTHONUNBUFFERED = '1'
  env.NO_COLOR = '1'
  env.FORCE_COLOR = '0'
  env.TERM = env.TERM && env.TERM !== 'dumb' ? env.TERM : 'dumb'
  return env
}

/** 跑一个子进程，收集 stdout/stderr，超时或 abort 时整组杀掉。 */
export function spawnCapture(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 300_000
  const signal = options.signal
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? childEnv(command),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: error?.message ?? String(error), durationMs: 0, spawnError: error })
      return
    }

    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer = null

    const append = (current, chunk, limit) => {
      const next = current + chunk
      return next.length > limit ? next.slice(next.length - limit) : next
    }

    const killGroup = sig => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, sig)
      } catch {
        try {
          child.kill(sig)
        } catch {
          /* 已经退出 */
        }
      }
    }

    const finish = (code, extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({
        code,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
        aborted,
        ...extra,
      })
    }

    const onAbort = () => {
      aborted = true
      if (killTimer) return
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), 8000)
    }

    const timer = setTimeout(() => {
      timedOut = true
      if (killTimer) return
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), 8000)
    }, Math.max(1000, timeoutMs))

    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stdout?.on('data', chunk => {
      stdout = append(stdout, chunk.toString(), STDOUT_LIMIT_BYTES)
    })
    child.stderr?.on('data', chunk => {
      const text = chunk.toString()
      stderr = append(stderr, text, STDERR_LIMIT_BYTES)
      if (typeof options.onStderr === 'function') {
        try {
          options.onStderr(text)
        } catch {
          /* 日志回调不应影响子进程 */
        }
      }
    })
    child.on('error', error => {
      finish(-1, { spawnError: error })
    })
    child.on('close', code => {
      finish(typeof code === 'number' ? code : -1)
    })
  })
}

/** 调一次 horizon_ops 操作。返回统一结构，不抛异常。 */
export async function runOperation(options) {
  const { env, op, params = {}, timeoutMs = 300_000, signal, onStderr } = options
  if (!env || env.checkout === '') {
    return { ok: false, code: 'no-checkout', message: '找不到 Horizon 检出目录', durationMs: 0, data: null }
  }
  if (!env.uv) {
    return { ok: false, code: 'no-uv', message: '找不到 uv，请先安装 uv', durationMs: 0, data: null }
  }
  const script = path.join(env.checkout, 'skills', 'horizon', 'scripts', 'horizon_ops.py')
  const args = [
    'run',
    '--project',
    env.checkout,
    'python',
    script,
    op,
    '--horizon-path',
    env.checkout,
    '--params',
    JSON.stringify(params),
  ]
  if (env.runsDir) args.push('--runs-root', env.runsDir)

  const result = await spawnCapture(env.uv, args, {
    cwd: env.checkout,
    env: childEnv(env.uv),
    timeoutMs,
    signal,
    onStderr,
  })

  if (result.spawnError) {
    const code = result.spawnError.code === 'ENOENT' ? 'no-uv' : 'upstream-error'
    return {
      ok: false,
      code,
      message: `无法启动 uv：${result.spawnError.message}`,
      data: null,
      durationMs: result.durationMs,
      stderr: result.stderr,
    }
  }
  if (result.timedOut) {
    return {
      ok: false,
      code: 'timeout',
      message: `阶段超时（${Math.round(timeoutMs / 1000)}s 未完成）`,
      data: null,
      durationMs: result.durationMs,
      stderr: result.stderr,
    }
  }
  if (result.aborted) {
    return { ok: false, code: 'cancelled', message: '已取消', data: null, durationMs: result.durationMs, stderr: result.stderr }
  }

  const parsed = parseJsonOutput(result.stdout)
  if (parsed && typeof parsed === 'object' && parsed.ok === true) {
    return { ok: true, data: parsed.data ?? null, durationMs: result.durationMs, stderr: result.stderr, code: 0 }
  }
  if (parsed && typeof parsed === 'object' && parsed.ok === false) {
    const error = parsed.error && typeof parsed.error === 'object' ? parsed.error : {}
    return {
      ok: false,
      code: typeof error.code === 'string' ? error.code : 'upstream-error',
      message: typeof error.message === 'string' ? error.message : '上游返回失败',
      details: error.details ?? null,
      operation: parsed.operation ?? op,
      data: null,
      durationMs: result.durationMs,
      stderr: result.stderr,
    }
  }

  const tail = tailLines(result.stderr, 12).join('\n')
  return {
    ok: false,
    code: 'upstream-error',
    message: tail !== '' ? `上游没有返回 JSON（退出码 ${result.code}）\n${tail}` : `上游没有返回 JSON（退出码 ${result.code}）`,
    data: null,
    durationMs: result.durationMs,
    stderr: result.stderr,
  }
}

/** uv sync：装依赖 / 建 venv。只在用户点「初始化环境」时跑。 */
export async function runUvSync(options) {
  const { env, timeoutMs = 900_000, signal, onStderr } = options
  if (!env?.checkout) return { ok: false, code: 'no-checkout', message: '找不到 Horizon 检出目录' }
  if (!env.uv) return { ok: false, code: 'no-uv', message: '找不到 uv' }
  const result = await spawnCapture(env.uv, ['sync', '--project', env.checkout], {
    cwd: env.checkout,
    env: childEnv(env.uv),
    timeoutMs,
    signal,
    onStderr,
  })
  if (result.aborted) return { ok: false, code: 'cancelled', message: '任务已取消', durationMs: result.durationMs }
  if (result.code === 0 && !result.timedOut) return { ok: true, stderr: result.stderr, durationMs: result.durationMs }
  return {
    ok: false,
    code: result.timedOut ? 'timeout' : 'upstream-error',
    message: tailLines(result.stderr, 10).join('\n') || `uv sync 失败（退出码 ${result.code}）`,
    stderr: result.stderr,
    durationMs: result.durationMs,
  }
}

/** 只读的 git 信息：面板显示上游版本。 */
export async function readCheckoutInfo(env) {
  if (!env?.checkout) return { branch: '', commit: '', subject: '' }
  const head = await spawnCapture('git', ['-C', env.checkout, 'log', '-1', '--format=%h%n%s'], { timeoutMs: 8000, env: process.env })
  if (head.code !== 0) return { branch: '', commit: '', subject: '' }
  const lines = head.stdout.trim().split(/\r?\n/)
  return { commit: lines[0] ?? '', subject: lines.slice(1).join(' ') }
}

const PROBE_SCRIPT = [
  'import asyncio, json, os, sys',
  'sys.path.insert(0, sys.argv[2])',
  'from pathlib import Path',
  'from src.mcp.horizon_adapter import load_environment, load_config',
  'horizon = Path(sys.argv[2])',
  'config_path = Path(sys.argv[1])',
  'load_environment(horizon)',
  'config = load_config(config_path)',
  'from src.ai.client import create_ai_client',
  'def scrub(text, secret):',
  '    if secret and len(secret) > 6:',
  '        return text.replace(secret, "<redacted>")',
  '    return text',
  'async def main():',
  '    client = create_ai_client(config.ai)',
  '    return await client.complete("You are a connectivity probe.", "Return only a JSON object: {\\"ok\\": true}", max_tokens=32)',
  'secret = os.getenv(config.ai.api_key_env) if config.ai.api_key_env else ""',
  'try:',
  '    reply = asyncio.run(main())',
  '    print(json.dumps({"ok": True, "reply": (reply or "").strip()[:120]}, ensure_ascii=False))',
  'except Exception as exc:',
  '    message = scrub(type(exc).__name__ + ": " + str(exc), secret)[:600]',
  '    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))',
].join('\n')

/**
 * 用当前配置真实调用一次模型（一次极短的 completion），
 * 用来回答「密钥到底能不能用」。错误信息里的密钥会被替换成 <redacted>。
 */
export async function probeModel(options) {
  const { env, timeoutMs = 180_000 } = options
  if (!env?.checkout) return { ok: false, code: 'no-checkout', error: '找不到 Horizon 检出目录' }
  if (!env.uv) return { ok: false, code: 'no-uv', error: '找不到 uv' }
  if (!env.configPath) return { ok: false, code: 'no-config', error: '没有配置文件' }
  const result = await spawnCapture(
    env.uv,
    ['run', '--project', env.checkout, 'python', '-c', PROBE_SCRIPT, env.configPath, env.checkout],
    { cwd: env.checkout, env: childEnv(env.uv), timeoutMs },
  )
  if (result.spawnError) return { ok: false, code: 'no-uv', error: `无法启动 uv：${result.spawnError.message}` }
  if (result.timedOut) return { ok: false, code: 'timeout', error: `模型探测超时（${Math.round(timeoutMs / 1000)}s）` }
  const parsed = parseJsonOutput(result.stdout)
  if (parsed && typeof parsed.ok === 'boolean') {
    return parsed.ok
      ? { ok: true, reply: String(parsed.reply ?? ''), durationMs: result.durationMs }
      : { ok: false, code: 'model-error', error: String(parsed.error ?? '调用失败'), durationMs: result.durationMs }
  }
  const tail = tailLines(result.stderr, 8).join('\n')
  return {
    ok: false,
    code: 'upstream-error',
    error: tail !== '' ? `没有拿到探测结果（退出码 ${result.code}）\n${tail}` : `没有拿到探测结果（退出码 ${result.code}）`,
  }
}
