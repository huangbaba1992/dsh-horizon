/**
 * dsh-horizon — 小工具层：路径、原子写入、校验、目录统计。
 *
 * 这里只在 Host 侧使用；Client 拿不到 Node API。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** 插件自己的状态目录：$DSH_HOME/horizon（不放进上游 checkout，升级不冲突）。 */
export function stateDir() {
  return path.join(dshHome(), 'horizon')
}

export function settingsFile() {
  return path.join(stateDir(), 'settings.json')
}

export function lastJobFile() {
  return path.join(stateDir(), 'last-job.json')
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

export async function pathExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** 读 JSON：文件不存在或内容坏了都返回 fallback，调用方不必包 try。 */
export async function readJsonSafe(file, fallback = null) {
  try {
    return await readJson(file, fallback)
  } catch {
    return fallback
  }
}

export async function readJson(file, fallback = null) {
  try {
    const text = await fs.readFile(file, 'utf8')
    return JSON.parse(text)
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    throw error
  }
}

async function writeAtomic(file, data, options = {}) {
  const dir = path.dirname(file)
  await ensureDir(dir)
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  await fs.writeFile(tmp, data, { encoding: 'utf8', mode: options.mode ?? 0o644 })
  await fs.rename(tmp, file)
  if (options.mode !== undefined) {
    try {
      await fs.chmod(file, options.mode)
    } catch {
      /* 某些文件系统不支持 chmod；权限失败不应让保存失败 */
    }
  }
}

export async function writeJsonAtomic(file, value, options = {}) {
  await writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, options)
}

export async function writeTextAtomic(file, text, options = {}) {
  await writeAtomic(file, text, options)
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 深合并：对象递归合并，数组整体替换，null 保留为 null。 */
export function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch
  const out = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value)
    else out[key] = value
  }
  return out
}

export function clampInt(value, min, max, fallback) {
  const num = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(num)))
}

export function clampNumber(value, min, max, fallback) {
  const num = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

export function isHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/
export function isRunId(value) {
  return typeof value === 'string' && RUN_ID_RE.test(value) && !value.includes('..')
}

const LANG_RE = /^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{1,8})*$/
export function isLanguageTag(value) {
  return typeof value === 'string' && value.length <= 20 && LANG_RE.test(value)
}

const ENV_RE = /^[A-Z_][A-Z0-9_]*$/
export function isEnvName(value) {
  return typeof value === 'string' && value.length <= 80 && ENV_RE.test(value)
}

/** 解析出的路径必须仍在根目录内；用于 run_id / 语言等外部输入的落盘路径。 */
export function isInside(root, candidate) {
  const base = path.resolve(root)
  const target = path.resolve(candidate)
  return target === base || target.startsWith(`${base}${path.sep}`)
}

/** 顺序遍历统计目录字节数（跳过符号链接，避免环）。 */
export async function dirSize(root) {
  let total = 0
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) total += await dirSize(full)
    else if (entry.isFile()) {
      try {
        total += (await fs.stat(full)).size
      } catch {
        /* 统计用，读不到就跳过 */
      }
    }
  }
  return total
}

export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = Number(bytes) || 0
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

export function tailLines(text, limit = 200) {
  if (typeof text !== 'string' || text === '') return []
  const lines = text.split(/\r?\n/)
  const kept = lines.length > limit ? lines.slice(lines.length - limit) : lines
  return kept.filter(line => line.trim() !== '').slice(-limit)
}

/** 从 stdout 里取出脚本打印的那一个 JSON 对象（容忍前后噪音）。 */
export function parseJsonOutput(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    /* 继续尝试截取 */
  }
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first === -1 || last <= first) return null
  try {
    return JSON.parse(text.slice(first, last + 1))
  } catch {
    return null
  }
}

export function isoNow() {
  return new Date().toISOString()
}

export function timeAgo(iso) {
  if (!iso) return ''
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  const diff = Date.now() - time
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

// 同一路径的并发读取共用一个 Promise。失败不缓存，失效后的慢响应也不能写回。
export function cachedRead(load, ttl) {
  let entry
  function read(key) {
    if (entry && entry.key === key && Date.now() < entry.expires) return entry.promise
    const current = { key, expires: Infinity }
    entry = current
    current.promise = Promise.resolve().then(() => load(key)).then(value => {
      current.expires = Date.now() + ttl
      return value
    }).catch(error => {
      if (entry === current) entry = null
      throw error
    })
    return current.promise
  }
  read.invalidate = () => { entry = null }
  return read
}

// 串行化同一文件的读改写，单次失败不能阻断后续操作。
export function serialQueue() {
  let tail = Promise.resolve()
  return operation => {
    const task = tail.then(operation)
    tail = task.catch(() => {})
    return task
  }
}
