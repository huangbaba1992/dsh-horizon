/**
 * dsh-horizon — 读取 DSH 凭据库里的 API key。
 *
 * DSH 把用户保存的 key 放在 $DSH_HOME/.credentials.yaml 的 refs: 下，
 * 由它自己的凭据服务在请求时注入；子进程的 process.env 里看不到。
 * Horizon 是外部 Python 进程，只能靠我们把它需要的那一个变量取出来传进去。
 *
 * 这里只做两件事：解析 refs、按名字取值。不做缓存池、不落盘、不打印。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function credentialsFile() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), '.credentials.yaml')
}

/** 极简 YAML 读取：只认顶层 `refs:` 下缩进的 `NAME: value` 行。 */
export function parseRefs(text) {
  const source = String(text ?? '')
  const refs = {}
  let inRefs = false
  for (const rawLine of source.split(/\r?\n/)) {
    if (/^refs:\s*$/.test(rawLine)) {
      inRefs = true
      continue
    }
    if (!inRefs) continue
    if (rawLine !== '' && !rawLine.startsWith(' ')) break
    const match = /^\s+([A-Za-z0-9_]+):\s*(.*?)\s*$/.exec(rawLine)
    if (!match) continue
    let value = match[2]
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1)
    }
    refs[match[1]] = value
  }
  return refs
}

export async function readCredentialRefs() {
  try {
    const text = await fs.readFile(credentialsFile(), 'utf8')
    return parseRefs(text)
  } catch {
    return {}
  }
}

/** 进程环境优先，其次凭据文件；都没有就返回空串。 */
export async function resolveApiKey(name) {
  if (typeof name !== 'string' || name === '') return ''
  const fromEnv = process.env[name]
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const refs = await readCredentialRefs()
  return typeof refs[name] === 'string' ? refs[name] : ''
}
