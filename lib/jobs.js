/**
 * dsh-horizon — 单任务运行器。
 *
 * 只抓取原始数据。选题和成稿由公众号创作处理。
 */
import { randomUUID } from 'node:crypto'

import { runOperation, runUvSync } from './bridge.js'
import { serialQueue, lastJobFile, readJson, writeJsonAtomic } from './util.js'

const MAX_LOG = 240

/** 三种任务模式的显示名，日志与界面共用一份，避免各处再写三元表达式。 */
export const MODE_LABELS = Object.freeze({
  fetch: '抓取',
  setup: '环境初始化',
  full: '生成日报',
})

/** 未知值一律回落到 fetch，和面板/HTTP 入口的约定一致。 */
export function normalizeMode(value) {
  return value === 'setup' ? 'setup' : 'fetch'
}

const STAGE_PLAN = {
  fetch: { key: 'fetch', label: '抓取', timeoutMs: 420_000 },
  score: { key: 'score', label: '评分', timeoutMs: 2_400_000 },
  filter: { key: 'filter', label: '筛选', timeoutMs: 1_200_000 },
  enrich: { key: 'enrich', label: '富化', timeoutMs: 2_400_000 },
  summary: { key: 'summary', label: '成文', timeoutMs: 600_000 },
}

export class JobRunner {
  constructor(options = {}) {
    this.getEnv = options.getEnv ?? (async () => null)
    this.getSettings = options.getSettings ?? (async () => null)
    this.onComplete = options.onComplete
    this.onUpdate = options.onUpdate ?? (() => {})
    this.starting = false
    this.persist = serialQueue()
    this.job = null
    this.controller = null
  }

  snapshot() {
    const job = this.job
    if (!job) return null
    return {
      id: job.id,
      mode: job.mode,
      status: job.status,
      stage: job.stage,
      stageLabel: job.stageLabel,
      stages: job.stages.map(stage => ({ ...stage })),
      runId: job.runId,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.finishedAt ? Math.max(0, Date.parse(job.finishedAt) - Date.parse(job.startedAt)) : Date.now() - Date.parse(job.startedAt),
      error: job.error,
      result: { ...job.result },
      log: job.log.slice(-MAX_LOG),
      cancellable: job.status === 'running',
    }
  }

  get running() {
    return this.starting || this.job?.status === 'running'
  }

  log(line) {
    if (!this.job) return
    const text = String(line).replace(/\s+$/g, '')
    if (text === '') return
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    this.job.log.push(`[${stamp}] ${text}`)
    if (this.job.log.length > MAX_LOG) this.job.log.splice(0, this.job.log.length - MAX_LOG)
    this.onUpdate()
  }

  /** 启动一次运行；返回 job 快照或抛 {code:'job-running'}。 */
  async start(options = {}) {
    if (this.running) {
      const error = new Error('已有任务在运行')
      error.code = 'job-running'
      error.job = this.snapshot()
      throw error
    }
    // 第一个 await 前占位，避免定时器、面板和 Agent 同时启动多个进程。
    this.starting = true
    this.controller = new AbortController()
    try {
      return await this.#start(options)
    } finally {
      this.starting = false
      if (!this.running) this.controller = null
    }
  }

  async #start(options) {
    const env = await this.getEnv()
    if (!env?.checkout) throw Object.assign(new Error('找不到 Horizon 检出目录'), { code: 'no-checkout' })
    if (!env.uv) throw Object.assign(new Error('找不到 uv'), { code: 'no-uv' })

    const settings = await this.getSettings()
    const mode = normalizeMode(options.mode)
    const hours = clampHours(options.hours ?? settings?.defaults?.hours ?? 24)
    const languages = normalizeLanguages(options.languages ?? settings?.defaults?.languages ?? ['zh'])
    const enrich = options.enrich !== undefined ? options.enrich !== false : settings?.defaults?.enrich !== false
    const threshold = normalizeThreshold(options.threshold ?? settings?.defaults?.threshold ?? null)
    const keepRuns = Math.max(1, Math.min(500, Number(options.keepRuns ?? settings?.retention?.keepRuns ?? 20)))

    const plan = mode === 'setup'
      ? [{ ...STAGE_PLAN.fetch, key: 'setup', label: '初始化环境' }]
      : [STAGE_PLAN.fetch]
    if (this.controller.signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'cancelled' })
    this.job = {

      id: `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
      mode,
      status: 'running',
      stage: plan[0].key,
      stageLabel: plan[0].label,
      stages: plan.map(stage => ({ key: stage.key, label: stage.label, status: 'pending', durationMs: 0, error: null })),
      runId: '',
      startedAt: new Date().toISOString(),
      finishedAt: '',
      error: null,
      result: { fetched: 0, skipped: 0, kept: 0, languages: [] },
      log: [],
    }
    this.log(`开始 ${MODE_LABELS[mode]}：最近 ${hours} 小时`)

    this.#persist()
    void this.#execute({ env, mode, hours, languages, enrich, threshold, keepRuns, plan })
    return this.snapshot()
  }

  async #execute(context) {
    const { env, mode, hours, languages, enrich, threshold, keepRuns, plan } = context
    const job = this.job
    try {
      if (mode === 'setup') {
        const stage = job.stages[0]
        stage.status = 'running'
        job.stage = 'setup'
        job.stageLabel = '初始化环境'
        this.onUpdate()
        const result = await runUvSync({ env, signal: this.controller.signal, onStderr: text => this.log(text) })
        stage.status = result.ok ? 'done' : result.code === 'cancelled' ? 'cancelled' : 'failed'
        stage.durationMs = result.durationMs ?? 0
        if (!result.ok) {
          stage.error = result.message ?? 'uv sync 失败'
          throw Object.assign(new Error(result.message ?? 'uv sync 失败'), { code: result.code ?? 'upstream-error' })
        }
        this.log('依赖已就绪（uv sync 完成）')
        await this.#finish('done')
        return
      }

      /* ---- 1. 抓取 ---- */
      const fetched = await this.#stage('fetch', () =>
        runOperation({
          env,
          op: 'fetch_items',
          params: { hours, config_path: env.configPath },
          timeoutMs: STAGE_PLAN.fetch.timeoutMs,
          signal: this.controller.signal,
          onStderr: text => this.log(text),
        }))
      if (!fetched.ok) throw Object.assign(new Error(fetched.message), { code: fetched.code, details: fetched.details })

      const data = fetched.data ?? {}
      job.runId = typeof data.run_id === 'string' ? data.run_id : ''
      job.result.fetched = Number(data.fetched ?? 0)
      job.result.skipped = Math.max(0, Number(data.raw_before_merge ?? 0) - Number(data.fetched ?? 0))
      this.log(`抓取完成：${job.result.fetched} 条（跨源去重前 ${data.raw_before_merge ?? '?'} 条）`)
      const report = data.fetch_report
      if (report && Array.isArray(report.sources)) {
        for (const source of report.sources) {
          if (!source) continue
          this.log(`  ${source.source}: ${source.status}${source.item_count !== undefined ? ` / ${source.item_count} 条` : ''}${source.error ? ` — ${source.error}` : ''}`)
        }
      }
      if (job.result.fetched === 0) {
        throw Object.assign(new Error('这次没有抓到任何内容：检查信息源是否可访问，或把时间窗调大'), { code: 'stage-failed' })
      }
      this.log('抓取完成，可在公众号创作按类型制稿')
      await this.#finish('done')
    } catch (error) {
      const cancelled = this.controller?.signal?.aborted === true || error?.code === 'cancelled'
      const stageKey = job.stage
      this.#markStage(stageKey, cancelled ? 'cancelled' : 'failed', error?.message ?? String(error))
      job.error = {
        code: cancelled ? 'cancelled' : (error?.code ?? 'upstream-error'),
        message: cancelled ? '任务已取消' : (error?.message ?? String(error)),
        details: error?.details ?? null,
      }
      this.log(cancelled ? '任务已取消' : `失败：${job.error.message}`)
      await this.#finish(cancelled ? 'cancelled' : 'failed')
    } finally {
      if (this.job === job) this.controller = null
      if (job.status === 'done' && job.runId) {
        const settings = await Promise.resolve().then(() => this.getSettings()).catch(() => null)
        if (this.job !== job || this.starting) return
        const keep = Math.max(1, Math.min(500, Number(settings?.retention?.keepRuns ?? keepRuns)))
        const { pruneRuns } = await import('./runs.js')
        const pruned = await pruneRuns(env.runsDir, keep, job.runId).catch(() => ({ removed: [] }))
        if (this.job === job && pruned.removed?.length) this.log(`清理旧运行 ${pruned.removed.length} 个（保留最近 ${keep} 个）`)
      }
    }
  }

  async #stage(key, operation) {
    const stage = this.job.stages.find(item => item.key === key)
    this.job.stage = key
    this.job.stageLabel = stage?.label ?? key
    if (stage) stage.status = 'running'
    this.onUpdate()
    const startedAt = Date.now()
    const result = await operation()
    if (stage) {
      stage.durationMs = result?.durationMs ?? Date.now() - startedAt
      if (result?.ok === true) {
        stage.status = 'done'
        stage.error = null
      } else if (result?.code !== 'cancelled') {
        stage.status = 'failed'
        stage.error = result?.message ?? '失败'
      }
    }
    this.onUpdate()
    return result
  }

  #markStage(key, status, message) {
    const stage = this.job?.stages.find(item => item.key === key)
    if (!stage) return
    if (stage.status === 'running' || stage.status === 'pending') {
      stage.status = status
      stage.error = status === 'done' ? null : (message ?? null)
    }
  }

  async #finish(status, extra = {}) {
    const job = this.job
    if (!job) return
    job.status = status
    job.finishedAt = new Date().toISOString()
    job.result = { ...job.result, ...extra }
    for (const stage of job.stages) {
      if (stage.status === 'pending') stage.status = 'skipped'
    }
    this.#persist()
    this.onUpdate()
  }

  #persist() {
    const job = this.job
    if (!job) return
    const payload = {
      id: job.id,
      mode: job.mode,
      status: job.status,
      stage: job.stage,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      runId: job.runId,
      error: job.error,
      result: { ...job.result },
      stages: job.stages.map(stage => ({ ...stage })),
    }
    void this.persist(() => writeJsonAtomic(lastJobFile(), payload)).catch(() => {})
  }

  async cancel() {
    if (!this.running) return { ok: false, code: 'no-job', message: '当前没有运行中的任务' }
    if (this.job?.status === 'running') this.log('正在取消…')
    this.controller?.abort()
    return { ok: true }
  }

  /** 启动时恢复上次任务：进程没了却还写着 running 的，标成 interrupted。 */
  async restore() {
    const saved = await readJson(lastJobFile(), null)
    if (this.running || this.job || !saved || typeof saved !== 'object') return null
    const job = {
      id: String(saved.id ?? 'job-restored'),
      mode: String(saved.mode ?? 'full'),
      status: saved.status === 'running' ? 'interrupted' : String(saved.status ?? 'done'),
      stage: String(saved.stage ?? 'fetch'),
      stageLabel: stageLabelOf(String(saved.stage ?? 'fetch')),
      stages: Array.isArray(saved.stages)
        ? saved.stages.map(stage => ({
          key: String(stage?.key ?? ''),
          label: String(stage?.label ?? ''),
          status: String(stage?.status ?? 'pending'),
          durationMs: Number(stage?.durationMs ?? 0),
          error: stage?.error ? String(stage.error) : null,
        }))
        : [],
      runId: String(saved.runId ?? ''),
      startedAt: String(saved.startedAt ?? ''),
      finishedAt: String(saved.finishedAt ?? ''),
      error: saved.error && typeof saved.error === 'object' ? saved.error : null,
      result: saved.result && typeof saved.result === 'object' ? saved.result : { fetched: 0, kept: 0, languages: [] },
      log: [],
    }
    if (job.status === 'interrupted') {
      job.log.push('上次运行在 DSH 退出时被中断')
      for (const stage of job.stages) if (stage.status === 'running') stage.status = 'cancelled'
    } else if (job.status !== 'running') {
      // 旧版本写下的快照可能把已完成的阶段留在 running（持久化时状态未落定）。
      // 非运行中的任务按耗时还原：跑过（有耗时）就是 done，没跑过就是 skipped。
      for (const stage of job.stages) {
        if (stage.status !== 'running' && stage.status !== 'pending') continue
        stage.status = stage.durationMs > 0 ? 'done' : 'skipped'
      }
    }
    this.job = job
    return this.snapshot()
  }
}

function stageLabelOf(key) {
  const stage = STAGE_PLAN[key]
  return stage ? stage.label : key
}

function clampHours(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return 24
  return Math.min(720, Math.max(1, Math.trunc(num)))
}

export function normalizeLanguages(value) {
  const list = Array.isArray(value) ? value : [value]
  const seen = new Set()
  const out = []
  for (const item of list) {
    const tag = String(item ?? '').trim()
    if (!/^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{1,8})*$/.test(tag)) continue
    const key = tag.toLowerCase().replace(/_/g, '-')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag)
    if (out.length >= 4) break
  }
  return out.length > 0 ? out : ['zh']
}

function normalizeThreshold(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return Math.min(10, Math.max(0, num))
}
