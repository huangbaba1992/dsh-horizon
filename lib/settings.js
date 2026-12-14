/**
 * dsh-horizon — 插件设置（$DSH_HOME/horizon/settings.json）与环境探测。
 *
 * 设置只放「插件自己」的偏好：上游 checkout 路径、uv 路径、默认生成参数、
 * 定时、保留数量、界面偏好。Horizon 的 sources / 模型配置仍然写在上游
 * <checkout>/data/config.json 里，两个地方各管各的，升级互不影响。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  clampInt,
  clampNumber,
  isLanguageTag,
  isPlainObject,
  pathExists,
  readJson,
  serialQueue,
  stateDir,
  settingsFile,
  writeJsonAtomic,
} from './util.js'

export const bundledEngine = fileURLToPath(new URL('../engine', import.meta.url)).replace(/[/\\]$/, '')

// Keep user data outside the replaceable plugin. Never overwrite an existing data directory.
async function ensureEngineData() {
  const link = path.join(bundledEngine, 'data')
  if (await pathExists(link)) return
  const data = path.join(stateDir(), 'data')
  await fs.mkdir(data, {recursive:true, mode:0o700})
  for (const file of ['presets.json','config.example.json','config.github.json']) {
    await fs.copyFile(path.join(bundledEngine,'defaults',file),path.join(data,file),fs.constants.COPYFILE_EXCL)
      .catch(e=>{ if(e.code!=='EEXIST') throw e })
  }
  await fs.symlink(data,link,'dir').catch(e=>{ if(e.code!=='EEXIST') throw e })
  if (!await pathExists(link)) throw Error('内置引擎数据目录不可用')
}



export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  checkoutPath: '',
  uvPath: '',
  runsDir: '',
  configPath: '',
  defaults: Object.freeze({
    hours: 24,
    languages: Object.freeze(['zh']),
    enrich: true,
    threshold: null,
  }),
  schedule: Object.freeze({ enabled: false, time: '08:00' }),
  retention: Object.freeze({ keepRuns: 20 }),
  ui: Object.freeze({ fontSize: 15 }),
  lastSeenRunId: '',
  lastAutoRunDay: '',
})

/** HORIZON_PATH / 常见位置，按可信度排序。 */
export function checkoutCandidates(settings) {
  const list = []
  if (isPlainObject(settings) && typeof settings.checkoutPath === 'string' && settings.checkoutPath.trim() !== '') {
    list.push(settings.checkoutPath.trim())
  }
  list.push(bundledEngine)
  if (process.env.HORIZON_PATH) list.push(process.env.HORIZON_PATH)
  const home = os.homedir()
  list.push(
    path.join(home, 'Desktop', 'Horizon'),
    path.join(home, 'horizon'),
    path.join(home, 'Projects', 'Horizon'),
    path.join(home, 'code', 'Horizon'),
    path.join(home, 'Developer', 'Horizon'),
  )
  return [...new Set(list.map(item => item.replace(/^~(?=$|\/)/, home)))]
}

// 显式保存无效路径时不能用自动发现的其他引擎冒充成功。
export async function validatePaths(patch) {
  const expand = value => String(value ?? '').trim().replace(/^~(?=$|\/)/, os.homedir())
  const checkout = expand(patch.checkoutPath)
  const uv = expand(patch.uvPath)
  if (checkout && !await isHorizonCheckout(checkout)) return '找不到有效的 Horizon 目录，请选择包含 pyproject.toml 和 src/mcp/service.py 的源码目录。'
  if (uv && !await executable(uv)) return '请填写 uv 可执行文件的完整路径。'
  return ''
}

async function executable(file) {
  try {
    await fs.access(file, fs.constants.X_OK)
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

/** 一个目录是不是可用的 Horizon 检出（带 mcp service 才能当引擎）。 */
export async function isHorizonCheckout(dir) {
  if (typeof dir !== 'string' || dir === '') return false
  try {
    await fs.access(path.join(dir, 'pyproject.toml'))
    await fs.access(path.join(dir, 'src', 'mcp', 'service.py'))
    return true
  } catch {
    return false
  }
}

export async function findCheckout(settings) {
  for (const candidate of checkoutCandidates(settings)) {
    if (await isHorizonCheckout(candidate)) return path.resolve(candidate)
  }
  return ''
}

export async function findUv(settings) {
  const explicit = isPlainObject(settings) ? String(settings.uvPath ?? '').trim() : ''
  const candidates = []
  if (explicit !== '') candidates.push(explicit.replace(/^~(?=$|\/)/, os.homedir()))
  const home = os.homedir()
  candidates.push(
    path.join(home, '.local', 'bin', 'uv'),
    '/opt/homebrew/bin/uv',
    '/usr/local/bin/uv',
    '/usr/bin/uv',
  )
  const fromPath = (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map(dir => path.join(dir, 'uv'))
  candidates.push(...fromPath)
  for (const candidate of candidates) {
    if (await executable(candidate)) return candidate
  }
  return ''
}

export function normalizeSettings(raw) {
  const source = isPlainObject(raw) ? raw : {}
  const defaults = isPlainObject(source.defaults) ? source.defaults : {}
  const languages = Array.isArray(defaults.languages)
    ? defaults.languages.filter(isLanguageTag).slice(0, 4)
    : []
  const thresholdRaw = defaults.threshold
  const threshold = Number.isFinite(thresholdRaw) ? clampNumber(thresholdRaw, 0, 10, null) : null
  const time = typeof source.schedule?.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(source.schedule.time)
    ? source.schedule.time
    : DEFAULT_SETTINGS.schedule.time
  return {
    version: 1,
    checkoutPath: typeof source.checkoutPath === 'string' ? source.checkoutPath.trim() : '',
    uvPath: typeof source.uvPath === 'string' ? source.uvPath.trim() : '',
    runsDir: typeof source.runsDir === 'string' ? source.runsDir.trim() : '',
    configPath: typeof source.configPath === 'string' ? source.configPath.trim() : '',
    defaults: {
      hours: clampInt(defaults.hours, 1, 720, DEFAULT_SETTINGS.defaults.hours),
      languages: languages.length > 0 ? [...new Set(languages)] : [...DEFAULT_SETTINGS.defaults.languages],
      enrich: defaults.enrich !== false,
      threshold,
    },
    schedule: {
      enabled: source.schedule?.enabled === true,
      time,
    },
    retention: {
      keepRuns: clampInt(source.retention?.keepRuns, 1, 500, DEFAULT_SETTINGS.retention.keepRuns),
    },
    ui: {
      fontSize: clampInt(source.ui?.fontSize, 12, 22, DEFAULT_SETTINGS.ui.fontSize),
    },
    lastSeenRunId: typeof source.lastSeenRunId === 'string' ? source.lastSeenRunId : '',
    lastAutoRunDay: typeof source.lastAutoRunDay === 'string' ? source.lastAutoRunDay : '',
  }
}

export class SettingsStore {
  constructor() {
    this.file = settingsFile()
    this.value = null
    this.write = serialQueue()
    this.loading = null
  }

  async load() {
    if (this.value) return this.value
    this.loading ??= this.#loadFile()
    return this.loading
  }

  async #loadFile() {
    let raw = null
    try {
      raw = await readJson(this.file, null)
    } catch (error) {
      // 坏文件不应让插件整个不可用：留一份 .corrupt-<ts> 再重建默认值。
      try {
        await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {
        /* 重命名失败也继续 */
      }
      console.warn('[dsh-horizon] settings.json 读取失败，已回退默认值:', error?.message ?? error)
    }
    this.value = normalizeSettings(raw)
    return this.value
  }

  save(patch) {
    return this.write(async () => {
      const current = await this.load()
      const next = { ...current, ...patch }
      for (const key of ['defaults', 'schedule', 'retention', 'ui']) {
        next[key] = { ...current[key], ...patch?.[key] }
      }
      const merged = normalizeSettings(next)
      await writeJsonAtomic(this.file, merged)
      this.value = merged
      return merged
    })
  }

  async setSeen(runId) {
    const current = await this.load()
    if (current.lastSeenRunId === runId) return current
    return this.save({ lastSeenRunId: runId })
  }
}

/**
 * 把设置解析成一套可用路径。不做网络/子进程调用，失败只体现在 flags 里，
 * 面板据此点亮红绿灯而不是抛栈。
 */
export async function resolveEnvironment(settings) {
  const checkout = (await findCheckout(settings)) || ''
  if (checkout === bundledEngine) await ensureEngineData()
  const uv = await findUv(settings)
  const configPath = settings.configPath !== ''
    ? settings.configPath.replace(/^~(?=$|\/)/, os.homedir())
    : checkout !== ''
      ? path.join(checkout, 'data', 'config.json')
      : ''
  const runsDir = settings.runsDir !== ''
    ? settings.runsDir.replace(/^~(?=$|\/)/, os.homedir())
    : checkout !== ''
      ? path.join(checkout, 'data', 'mcp-runs')
      : ''

  const checkoutExists = checkout !== '' && (await pathExists(checkout))
  const serviceExists = checkoutExists && (await pathExists(path.join(checkout, 'src', 'mcp', 'service.py')))
  const venvPython = checkout !== '' ? path.join(checkout, '.venv', 'bin', 'python') : ''
  const venvReady = venvPython !== '' && (await pathExists(venvPython))
  const configExists = configPath !== '' && (await pathExists(configPath))
  const runsExists = runsDir !== '' && (await pathExists(runsDir))

  let commit = ''
  if (checkoutExists) {
    try {
      const head = await fs.readFile(path.join(checkout, '.git', 'HEAD'), 'utf8')
      const match = /^ref:\s*refs\/heads\/(.+)$/m.exec(head.trim())
      if (match) {
        const sha = await fs.readFile(path.join(checkout, '.git', 'refs', 'heads', match[1].trim()), 'utf8')
        commit = sha.trim().slice(0, 12)
      } else {
        commit = head.trim().slice(0, 12)
      }
    } catch {
      commit = ''
    }
  }

  return {
    checkout,
    checkoutExists,
    serviceExists,
    uv,
    uvOk: uv !== '',
    venvReady,
    configPath,
    configExists,
    runsDir,
    runsExists,
    commit,
  }
}
