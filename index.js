/**
 * dsh-horizon — Host 半：HTTP 路由 + Agent 工具 + 定时任务。
 *
 * 设计要点：
 * - Horizon 随插件内置，作为「本地引擎」用它的 staged 服务（horizon_ops.py）跑；
 * - 所有能力只有一份实现：面板按钮、定时器、agent 工具都调这里的同一批函数；
 * - 数据只写两处：<checkout>/data/（上游自己 gitignore）与 $DSH_HOME/horizon/；
 * - 密钥只回答「有没有」，永不回显。
 */
import { probeModel, runOperation, setSecretEnv } from './lib/bridge.js'
import { resolveApiKey } from './lib/credentials.js'
import { startLlmProxy } from './lib/llm-proxy.js'
import {
  addRssSource,
  buildConfigFromPresets,
  deleteSecret,
  envPresence,
  providerPreset,
  runtimePresets,
  readConfig,
  readPresets,
  readSecretNames,
  removeRssSource,
  saveConfig,
  summarizeSources,
  updateRssSource,
  writeSecret,
} from './lib/horizon-config.js'
import { HttpError, failure, methodNotAllowed, queryOf, readJsonBody, sameOrigin, sendJson } from './lib/http.js'
import { JobRunner, normalizeLanguages, normalizeMode } from './lib/jobs.js'
import { buildOutline, markdownToPlain, parseMarkdown } from './lib/markdown.js'
import { deleteRun, describeRun, latestDigest, scanRuns, pruneRuns, readSummary, runsDiskUsage } from './lib/runs.js'
import { SettingsStore, resolveEnvironment, validatePaths } from './lib/settings.js'
import { cachedRead, serialQueue, clampInt, formatBytes, isLanguageTag, isPlainObject, isRunId, timeAgo } from './lib/util.js'

const BASE = '/api/dsh-horizon'
/** opencode-go 这类网关要自定义请求头，靠本机转发补上；端口固定，配置里写的就是它。 */
const LLM_PROXY_PORT = 47915

import {mount,runtime} from './desk/index.js'
export const inject = ['webServer', 'tools','llm','credentials']

const ROUTES = [
  { path: '/state', methods: ['GET', 'HEAD'] },
  { path: '/summary', methods: ['GET', 'HEAD'] },
  { path: '/runs', methods: ['GET', 'HEAD'] },
  { path: '/digest', methods: ['GET', 'HEAD'] },
  { path: '/export', methods: ['GET', 'HEAD'] },
  { path: '/job', methods: ['GET', 'HEAD'] },
  { path: '/config', methods: ['GET', 'HEAD', 'POST'] },
  { path: '/config/create', methods: ['POST'] },
  { path: '/presets', methods: ['GET', 'HEAD'] },
  { path: '/run', methods: ['POST'] },
  { path: '/cancel', methods: ['POST'] },
  { path: '/sources', methods: ['POST'] },
  { path: '/secrets', methods: ['POST'] },
  { path: '/secrets/delete', methods: ['POST'] },
  { path: '/setup', methods: ['POST'] },
  { path: '/validate', methods: ['POST'] },
  { path: '/probe', methods: ['POST'] },
  { path: '/prune', methods: ['POST'] },
  { path: '/runs/delete', methods: ['POST'] },
  { path: '/seen', methods: ['POST'] },
  { path: '/settings', methods: ['GET', 'HEAD', 'POST'] },
  { path: '/refresh', methods: ['POST'] },
  { path: '/env', methods: ['GET', 'HEAD'] },
]

/** Cordis 入口：注册的所有资源都挂在这个 effect 上，插件卸载时才会真正释放。 */
export function apply(ctx) {
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => createRuntime(ctx), 'dsh-horizon: runtime')
    return
  }
  return createRuntime(ctx)
}

export function createRuntime(ctx, { startProxy = startLlmProxy } = {}) {
  let disposed = false
  const store = new SettingsStore()
  const disposers = []

  const proxyState = { ok: false, port: LLM_PROXY_PORT, error: 'starting' }
  let proxy = null
  void startProxy({ port: LLM_PROXY_PORT }).then(result => {
    if (disposed) return result.close?.()
    proxy = result
    proxyState.ok = result.ok === true
    proxyState.port = result.port ?? LLM_PROXY_PORT
    proxyState.error = result.ok ? '' : (result.error ?? 'bind failed')
    if (!result.ok) console.warn('[dsh-horizon] LLM 转发启动失败:', result.error)
  }).catch(error => {
    proxyState.error = error?.message ?? String(error)
    console.warn('[dsh-horizon] LLM 转发启动异常:', proxyState.error)
  })

  /** 把当前配置需要的 key 从 DSH 凭据库取出来，塞进子进程环境（只取 ai.api_key_env 这一个）。 */
  async function refreshSecretEnv(env) {
    const conf = await readConfig(env.configPath).catch(() => ({ json: null }))
    const name = conf?.json?.ai?.api_key_env
    const map = {}
    if (typeof name === 'string' && name !== '' && !process.env[name]) {
      // 插件自己的密钥文件（用户在面板里填的）优先：Horizon 会自己读它，
      // 我们只在它没有的时候才从 DSH 凭据库兜底，避免用旧 key 覆盖新 key。
      const ownNames = await readSecretNames(env.configPath).catch(() => [])
      if (!ownNames.includes(name)) {
        const key = await resolveApiKey(name).catch(() => '')
        if (key) map[name] = key
      }
    }
    setSecretEnv(map)
    return map
  }

  const readEnv = cachedRead(async () => resolveEnvironment(await store.load()), 3000)
  const readRuns = cachedRead(scanRuns, 3000)
  const readBytes = cachedRead(runsDiskUsage, 30_000)
  const readConfigSummary = cachedRead(buildConfigSummary, 3000)
  const writeConfig = serialQueue()

  function invalidate() {
    readEnv.invalidate()
    readRuns.invalidate()
    readBytes.invalidate()
    readConfigSummary.invalidate()
  }

  if(ctx.llm && ctx.effect) mount(ctx,runtime(ctx))
  const runner = new JobRunner({
    getEnv: () => environment(),
    getSettings: () => store.load(),
    onUpdate: () => {
      if (!runner.running) invalidate()
    },
  })

  function environment(force = false) {
    if (force) readEnv.invalidate()
    return readEnv()
  }

  function configSummary(env) {
    return readConfigSummary(env?.configPath)
  }

  async function buildConfigSummary(configPath) {
    if (!configPath) return { exists: false, valid: false, reason: 'no-path' }
    const conf = await readConfig(configPath)
    let value
    if (!conf.exists) {
      value = { exists: false, valid: false, reason: conf.reason ?? 'no-config' }
    } else if (!conf.json) {
      value = { exists: true, valid: false, reason: conf.reason ?? 'invalid-json', message: conf.message ?? '' }
    } else {
      const json = conf.json
      const ai = isPlainObject(json.ai) ? json.ai : {}
      const keyName = typeof ai.api_key_env === 'string' ? ai.api_key_env : ''
      const secretNames = await readSecretNames(configPath).catch(() => [])
      const envHas = keyName !== '' && typeof process.env[keyName] === 'string' && process.env[keyName] !== ''
      const secretHas = keyName !== '' && secretNames.includes(keyName)
      const viaCredential = Boolean(keyName && !envHas && !secretHas && await resolveApiKey(keyName).catch(() => ''))
      const profiles = isPlainObject(json.processing?.profile_settings)
        ? Object.entries(json.processing.profile_settings).map(([name, settings]) => ({
          name,
          threshold: Number(settings?.threshold ?? 0),
        }))
        : []
      value = {
        exists: true,
        valid: true,
        provider: String(ai.provider ?? ''),
        model: String(ai.model ?? ''),
        baseUrl: String(ai.base_url ?? ''),
        apiKeyEnv: keyName,
        languages: Array.isArray(ai.languages) ? ai.languages.map(String) : [],
        hours: Number(json.collection?.time_window_hours ?? 24),
        profiles,
        sources: summarizeSources(json),
        key: {
          name: keyName,
          present: keyName === '' || envHas || secretHas || viaCredential,
          viaCredential,
          viaEnv: envHas,
          viaSecret: secretHas,
        },
        secrets: secretNames,
        updatedAt: new Date(conf.mtimeMs).toISOString(),
      }
    }
    return value
  }

  function nextRunAt(settings) {
    if (!settings?.schedule?.enabled) return ''
    const [hour, minute] = String(settings.schedule.time ?? '08:00').split(':').map(Number)
    const now = new Date()
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0)
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
    return next.toISOString()
  }

  async function statePayload() {
    const settings = await store.load()
    const env = await environment()
    const [config, runs, bytes] = await Promise.all([
      configSummary(env), readRuns(env.runsDir), readBytes(env.runsDir).catch(() => 0),
    ])
    const latest = runs[0] ?? null
    const job = runner.snapshot()
    return {
      ok: true,
      env: {
        checkout: env.checkout,
        checkoutExists: env.checkoutExists,
        serviceExists: env.serviceExists,
        commit: env.commit,
        uv: env.uv,
        uvOk: env.uvOk,
        venvReady: env.venvReady,
        configPath: env.configPath,
        configExists: env.configExists,
        runsDir: env.runsDir,
      },
      config,
      job,
      schedule: {
        enabled: settings.schedule.enabled,
        time: settings.schedule.time,
        nextAt: nextRunAt(settings),
      },
      runs: {
        count: runs.length,
        latest,
        latestDigest: latestDigest(runs),
        bytes,
        bytesText: formatBytes(bytes),
      },
      routes: {
        degraded: routeConflicts.length > 0,
        conflicts: [...routeConflicts],
      },
      defaults: settings.defaults,
      retention: settings.retention,
      ui: settings.ui,
      providers: runtimePresets(proxyState.port),
      llmProxy: {
        ok: proxyState.ok,
        port: proxyState.port,
        baseUrl: `http://127.0.0.1:${proxyState.port}/v1`,
        error: proxyState.error,
      },
      time: new Date().toISOString(),
    }
  }

  async function summaryPayload() {
    const settings = await store.load()
    const env = await environment()
    const latest = latestDigest(await readRuns(env.runsDir))
    const job = runner.snapshot()
    return {
      ok: true,
      running: job?.status === 'running',
      stage: job?.stage ?? '',
      status: job?.status ?? '',
      unseen: Boolean(latest && latest.runId !== settings.lastSeenRunId),
      latestRunId: latest?.runId ?? '',
      latestAt: latest?.updatedAt || latest?.createdAt || '',
      latestLanguages: latest?.summaryLanguages ?? [],
      lastJobStatus: job?.status ?? '',
    }
  }

  /* ---------------- 路由 ---------------- */

  // 路由冲突通常意味着同一条路由还被上一次加载的实例占着（例如刚被禁用/重装）。
  // 这种情况下不抢占、不重复起定时器，等进程下次启动自然恢复。
  const routeConflicts = []
  const configWrites = new Set(['/config', '/config/create', '/sources', '/secrets', '/secrets/delete'])
  const register = spec => {
    const path = `${BASE}${spec.path}`
    let dispose
    try {
      dispose = ctx.webServer.register({
        kind: 'exact',
        path,
        handler: async (request, response) => {
          const method = String(request.method ?? 'GET').toUpperCase()
          if (!spec.methods.includes(method)) {
            methodNotAllowed(response, spec.methods)
            return
          }
          if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(request)) {
            sendJson(response, 403, { ok: false, code: 'cross-origin', error: '只接受本机同源请求' })
            return
          }
          try {
            const meta = { method, head: method === 'HEAD' }
            if (method === 'POST' && configWrites.has(spec.path)) {
              meta.body = await readJsonBody(request)
              await writeConfig(() => spec.handler(request, response, meta))
            } else {
              await spec.handler(request, response, meta)
            }
          } catch (error) {
            failure(response, error)
          }
        },
      })
    } catch (error) {
      if (!/duplicate/i.test(String(error?.message ?? ''))) throw error
      console.warn(`[dsh-horizon] 路由 ${path} 已被另一个实例占用，跳过注册（重启 DSH 后恢复）`)
      routeConflicts.push(spec.path)
      return
    }
    disposers.push(dispose)
  }

  const handlers = {
    async state(_request, response, meta) {
      sendJson(response, 200, await statePayload(), { head: meta.head })
    },

    async summary(_request, response, meta) {
      sendJson(response, 200, await summaryPayload(), { head: meta.head })
    },

    async runs(request, response, meta) {
      const env = await environment()
      const query = queryOf(request.url)
      const limit = clampInt(query.get('limit'), 1, 200, 30)
      const all = await readRuns(env.runsDir)
      const offset = clampInt(query.get('offset'), 0, all.length, 0)
      sendJson(response, 200, {
        ok: true, runs: all.slice(offset, offset + limit), offset, total: all.length,
      }, { head: meta.head })
    },

    async digest(request, response, meta) {
      const env = await environment()
      const params = queryOf(request.url)
      const runIdRaw = String(params.get('runId') ?? params.get('run_id') ?? '')
      const language = String(params.get('lang') ?? params.get('language') ?? '')
      const { runId, summary, runs } = await pickDigestSummary(env, await readRuns(env.runsDir), runIdRaw, language, '没有可读的日报')
      const run = runs.find(item => item.runId === runId) ?? null
      const doc = parseMarkdown(summary.markdown)
      doc.outline = buildOutline(doc.blocks)
      sendJson(response, 200, {
        ok: true,
        runId,
        language: summary.language,
        requested: summary.requested,
        fallback: summary.fallback,
        available: summary.available,
        markdown: summary.markdown,
        doc,
        run,
      }, { head: meta.head })
    },

    async export(request, response, meta) {
      const env = await environment()
      const params = queryOf(request.url)
      const runIdRaw = String(params.get('runId') ?? '')
      const language = String(params.get('lang') ?? '')
      const { runId, summary } = await pickDigestSummary(env, await readRuns(env.runsDir), runIdRaw, language, '没有可导出的日报')
      response.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-length': Buffer.byteLength(summary.markdown),
        'content-disposition': `attachment; filename="horizon-${runId}-${summary.language}.md"`,
        'cache-control': 'no-store',
      })
      response.end(meta.head ? undefined : summary.markdown)
    },

    async job(_request, response, meta) {
      sendJson(response, 200, { ok: true, job: runner.snapshot() }, { head: meta.head })
    },

    async config(request, response, meta) {
      const env = await environment()
      if (meta.method !== 'POST') {
        const conf = await readConfig(env.configPath)
        sendJson(response, 200, {
          ok: true,
          path: env.configPath,
          mtimeMs: conf.mtimeMs,
          exists: conf.exists,
          valid: Boolean(conf.json),
          text: conf.text,
          json: conf.json,
          reason: conf.reason ?? '',
          message: conf.message ?? '',
        }, { head: meta.head })
        return
      }
      const body = meta.body
      const conf = await readConfig(env.configPath)
      let candidate
      if (isPlainObject(body.json)) {
        candidate = body.json
      } else if (isPlainObject(body.patch)) {
        if (!conf.json) throw new HttpError(400, 'no-config', '还没有可合并的配置文件，请先创建')
        candidate = deepMergeJson(conf.json, body.patch)
      } else {
        throw new HttpError(400, 'invalid-input', '请求缺少 json 或 patch 字段')
      }
      if (body.expectedMtime !== undefined && body.expectedMtime !== conf.mtimeMs) {
        throw new HttpError(409, 'config-changed', '配置已在其他位置更新。请先复制草稿，重新打开后再合并。')
      }
      const result = await saveConfigOrThrow(env, candidate)
      invalidate()
      if (body.syncDefaults === true) {
        const defaults = {
          hours: candidate.collection?.time_window_hours,
          languages: normalizeLanguages(candidate.ai?.languages),
          threshold: null, // 沿用已保存的各 Profile 阈值
        }
        await store.save({ defaults })
      }
      sendJson(response, 200, { ok: true, report: result.data ?? null, state: await statePayload() })
    },

    async configCreate(request, response, meta) {
      const env = await environment()
      if (!env.checkout) throw new HttpError(400, 'no-checkout', '先用「环境」页指定 Horizon 检出目录')
      const body = meta.body
      const conf = await readConfig(env.configPath)
      if (conf.exists && body.overwrite !== true) {
        throw new HttpError(409, 'config-exists', '已经存在配置文件；要覆盖请勾选覆盖')
      }
      const wanted = Array.isArray(body.domains) ? body.domains.map(String) : []
      const presets = await readPresets(env.checkout)
      const selected = presets.filter(domain => wanted.includes(domain.id))
      if (wanted.length > 0 && selected.length === 0) {
        throw new HttpError(400, 'invalid-input', '没有匹配到预设领域')
      }
      const preset = providerPreset(body.presetId ?? body.provider ?? 'deepseek')
      const settings = await store.load()
      const json = buildConfigFromPresets({
        domains: selected,
        ai: {
          provider: body.provider ?? preset.provider,
          model: body.model ?? preset.model,
          baseUrl: body.baseUrl ?? preset.baseUrl,
          apiKeyEnv: body.apiKeyEnv ?? preset.apiKeyEnv,
          languages: normalizeLanguages(body.languages ?? settings.defaults.languages),
        },
        defaults: { hours: body.hours ?? settings.defaults.hours },
      })
      const result = await saveConfigOrThrow(env, json)
      invalidate()
      const state = await statePayload()
      sendJson(response, 200, { ok: true, sources: summarizeSources(json), report: result.data ?? null, state })
    },

    async presets(_request, response, meta) {
      const env = await environment()
      if (!env.checkout) {
        sendJson(response, 200, { ok: true, domains: [] }, { head: meta.head })
        return
      }
      const domains = await readPresets(env.checkout)
      sendJson(response, 200, {
        ok: true,
        domains: domains.map(domain => ({
          id: domain.id,
          name: domain.name,
          nameZh: domain.nameZh,
          keywords: domain.keywords,
          sourceCount: domain.sourceCount,
          types: domain.types,
        })),
      }, { head: meta.head })
    },

    async run(request, response) {
      const body = await readJsonBody(request)
      try {
        await refreshSecretEnv(await environment())
        const job = await runner.start({
          mode: normalizeMode(body.mode),
          hours: body.hours,
          languages: body.languages,
          enrich: body.enrich,
          threshold: body.threshold,
        })
        sendJson(response, 200, { ok: true, job })
      } catch (error) {
        if (error?.code === 'job-running') {
          sendJson(response, 409, { ok: false, code: 'job-running', error: error.message, job: error.job })
          return
        }
        if (error?.code === 'no-checkout' || error?.code === 'no-uv') {
          throw new HttpError(400, error.code, error.message)
        }
        throw error
      }
    },

    async cancel(_request, response) {
      const result = await runner.cancel()
      // 没有任务时也返回成功，用 cancelled 字段表达结果（之前 ...result 会把 ok 覆盖成 false）
      sendJson(response, 200, {
        ok: true,
        cancelled: result.ok === true,
        code: result.code ?? '',
        message: result.message ?? '',
        job: runner.snapshot(),
      })
    },

    async sources(request, response, meta) {
      const env = await environment()
      const body = meta.body
      const conf = await readConfig(env.configPath)
      if (!conf.json) throw new HttpError(400, 'no-config', '还没有配置文件，请先在「设置 · 环境」里创建')
      const action = String(body.action ?? '')
      let result
      if (action === 'add') result = addRssSource(conf.json, body)
      else if (action === 'remove') result = removeRssSource(conf.json, String(body.url ?? ''))
      else if (action === 'update') result = updateRssSource(conf.json, String(body.url ?? ''), body.patch ?? {})
      else throw new HttpError(400, 'invalid-input', '未知的 action')
      if (!result.ok) throw new HttpError(400, result.code, result.message)
      const saved = await saveConfigOrThrow(env, result.json)
      invalidate()
      sendJson(response, 200, { ok: true, sources: summarizeSources(result.json), state: await statePayload() })
    },

    async secrets(request, response, meta) {
      const env = await environment()
      const body = meta.body
      if (!env.configPath) throw new HttpError(400, 'no-config', '没有配置路径')
      const result = await writeSecret(env.configPath, String(body.name ?? ''), String(body.value ?? ''))
      if (!result.ok) throw new HttpError(400, result.code, result.message)
      readConfigSummary.invalidate()
      sendJson(response, 200, { ok: true, names: result.names, state: await statePayload() })
    },

    async secretsDelete(request, response, meta) {
      const env = await environment()
      const body = meta.body
      if (!env.configPath) throw new HttpError(400, 'no-config', '没有配置路径')
      const result = await deleteSecret(env.configPath, String(body.name ?? ''))
      if (!result.ok) throw new HttpError(400, result.code, result.message)
      readConfigSummary.invalidate()
      sendJson(response, 200, { ok: true, names: result.names, state: await statePayload() })
    },

    async setup(_request, response) {
      const env = await environment(true)
      if (!env.checkout) throw new HttpError(400, 'no-checkout', '找不到 Horizon 检出目录')
      if (!env.uv) throw new HttpError(400, 'no-uv', '找不到 uv')
      const job = await runner.start({ mode: 'setup' })
      sendJson(response, 200, { ok: true, job })
    },

    async validate(_request, response) {
      const env = await environment(true)
      if (!env.checkout) throw new HttpError(400, 'no-checkout', '找不到 Horizon 检出目录')
      await refreshSecretEnv(env)
      const result = await runOperation({
        env,
        op: 'validate_config',
        params: { config_path: env.configPath, check_env: true },
        timeoutMs: 180_000,
      })
      if (!result.ok) {
        sendJson(response, 200, {
          ok: false,
          code: result.code,
          error: result.message,
          details: result.details ?? null,
        })
        return
      }
      sendJson(response, 200, { ok: true, report: result.data, seconds: Math.round((result.durationMs ?? 0) / 100) / 10 })
    },

    async probe(_request, response) {
      const env = await environment(true)
      if (!env.checkout) throw new HttpError(400, 'no-checkout', '找不到 Horizon 检出目录')
      await refreshSecretEnv(env)
      const result = await probeModel({ env, timeoutMs: 180_000 })
      sendJson(response, 200, result.ok
        ? { ok: true, reply: result.reply, seconds: Math.round((result.durationMs ?? 0) / 100) / 10 }
        : { ok: false, code: result.code ?? 'model-error', error: result.error ?? '调用失败' })
    },

    async prune(request, response) {
      const env = await environment()
      const body = await readJsonBody(request)
      const settings = await store.load()
      const keep = clampInt(body.keepRuns, 1, 500, settings.retention.keepRuns)
      if (runner.running) throw new HttpError(409, 'run-busy', '任务进行中，结束后再清理')
      const result = await pruneRuns(env.runsDir, keep)
      invalidate()
      sendJson(response, 200, { ok: true, removed: result.removed.length, kept: result.kept, state: await statePayload() })
    },

    async runsDelete(request, response) {
      const env = await environment()
      const body = await readJsonBody(request)
      const batch = Array.isArray(body.runIds)
      const ids = batch ? [...new Set(body.runIds)] : [String(body.runId ?? '')]
      if (!ids.length || ids.length > 500 || !ids.every(isRunId)) {
        throw new HttpError(400, 'invalid-run-id', '请指定 1 到 500 个有效运行编号')
      }
      const removed = []
      try {
        for (const runId of ids) {
          // 批量操作只允许删除确认时列出且现在仍无日报的记录。
          const run = await describeRun(env.runsDir, runId)
          if (!run) throw new HttpError(404, 'not-found', '找不到有效的运行记录，请刷新历史')
          if (batch && run.summaryLanguages.length) throw new HttpError(409, 'has-digest', '这次运行已有日报，已停止清理')
          const job = runner.snapshot()
          if (runner.running && (batch || !job?.runId || job.runId === runId)) {
            throw new HttpError(409, 'run-busy', '这次运行还在进行中')
          }
          const result = await deleteRun(env.runsDir, runId)
          if (!result.ok) throw new HttpError(result.code === 'not-found' ? 404 : 400, result.code, result.message)
          removed.push(runId)
        }
      } finally {
        invalidate()
        const settings = await store.load()
        if (removed.includes(settings.lastSeenRunId)) await store.save({ lastSeenRunId: '' })
      }
      sendJson(response, 200, {
        ok: true,
        runId: batch ? undefined : ids[0],
        removed,
        runs: (await readRuns(env.runsDir)).slice(0, 60),
        state: await statePayload(),
      })
    },

    async seen(request, response) {
      const body = await readJsonBody(request)
      const runId = String(body.runId ?? '')
      if (runId !== '' && !isRunId(runId)) throw new HttpError(400, 'invalid-input', 'run_id 不合法')
      await store.setSeen(runId)
      sendJson(response, 200, { ok: true })
    },

    async envVars(_request, response, meta) {
      const env = await environment()
      const conf = await readConfig(env.configPath)
      const names = new Set()
      const ai = isPlainObject(conf.json?.ai) ? conf.json.ai : {}
      if (typeof ai.api_key_env === 'string' && ai.api_key_env !== '') names.add(ai.api_key_env)
      if (env.configPath) for (const name of await readSecretNames(env.configPath).catch(() => [])) names.add(name)
      names.add('GITHUB_TOKEN')
      sendJson(response, 200, { ok: true, vars: envPresence([...names]) }, { head: meta.head })
    },

    async settings(request, response, meta) {
      if (meta.method !== 'POST') {
        sendJson(response, 200, { ok: true, settings: await store.load() }, { head: meta.head })
        return
      }
      const body = await readJsonBody(request)
      const pathError = await validatePaths(body)
      if (pathError) throw new HttpError(400, 'invalid-path', pathError)
      const saved = await store.save(body)
      if (['checkoutPath', 'uvPath', 'configPath', 'runsDir'].some(key => key in body)) invalidate()
      sendJson(response, 200, { ok: true, settings: saved, state: await statePayload() })
    },

    async refresh(_request, response) {
      invalidate()
      sendJson(response, 200, { ok: true, state: await statePayload() })
    },
  }

  for (const route of ROUTES) {
    const key = routeKey(route.path)
    register({ ...route, handler: handlers[key] })
  }

  /* ---------------- Agent 工具 ---------------- */

  const toolDisposers = registerAgentTools(ctx, {
    environment,
    configSummary,
    statePayload,
    readRuns,
    refreshSecretEnv,
    runner,
    store,
  })
  disposers.push(...toolDisposers)

  /* ---------------- 定时 ---------------- */

  let timer = null
  let checking = false
  const tick = async () => {
    if (checking || disposed || routeConflicts.length) return
    checking = true
    try {
      const settings = await store.load()
      if (!settings.schedule.enabled || runner.running) return
      const now = new Date()
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
      const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
      if (hhmm < settings.schedule.time) return
      if (settings.lastAutoRunDay === day) return
      const env = await environment()
      if (!env.checkout || !env.uv || !env.configExists || disposed) return
      await refreshSecretEnv(env)
      if (disposed) return
      await runner.start({ mode: 'fetch' })
      await store.save({ lastAutoRunDay: day })
    } catch (error) {
      if (error?.code !== 'job-running') {
        console.warn('[dsh-horizon] 定时任务启动失败:', error?.message ?? error)
      }
    } finally {
      checking = false
    }
  }
  if (routeConflicts.length === 0) {
    timer = setInterval(() => {
      void tick()
    }, 60_000)
  }
  if (timer && typeof timer.unref === 'function') timer.unref()

  void (async () => {
    await runner.restore().catch(() => null)
    void tick()
  })()

  return () => {
    disposed = true
    if (timer) clearInterval(timer)
    timer = null
    if (proxy && typeof proxy.close === 'function') void Promise.resolve(proxy.close()).catch(() => null)
    void runner.cancel().catch(() => null)
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* 已在别处释放 */
      }
    }
  }
}

/** 保存配置；校验失败统一转成 400，避免每个入口各写一遍错误映射。 */
async function saveConfigOrThrow(env, json) {
  const saved = await saveConfig(env, json, { checkEnv: false })
  if (!saved.ok) {
    throw new HttpError(400, saved.code ?? 'config-invalid', saved.message ?? '配置校验失败', saved.details)
  }
  return saved
}

/**
 * 取一份可读的日报：显式 runId 优先，否则取最近一份有正文的运行；
 * 没正文的运行（只抓取）给 404，而不是空文档。
 */
async function pickDigestSummary(env, runs, runIdRaw, language, missingMessage) {
  if (runs.length === 0 && runIdRaw === '') {
    throw new HttpError(404, 'no-runs', '没有历史日报，请到公众号创作选题')
  }
  const runId = resolveRunId(runs, runIdRaw)
  if (!env.runsDir) throw new HttpError(404, 'no-runs', missingMessage)
  if (!isRunId(runId)) throw new HttpError(400, 'invalid-input', 'run_id 不合法')
  const summary = await readSummary(env.runsDir, runId, isLanguageTag(language) ? language : '')
  if (!summary.ok) throw new HttpError(404, summary.code ?? 'no-summary', summary.message ?? missingMessage)
  return { runId, summary, runs }
}

/** 显式给了 run 就用它，否则回落到「最近一份有正文的运行」。 */
function resolveRunId(runs, wanted) {
  return wanted !== '' ? wanted : (latestDigest(runs) ?? runs[0])?.runId ?? ''
}

function deepMergeJson(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch
  const out = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMergeJson(out[key], value)
    else out[key] = value
  }
  return out
}

function routeKey(routePath) {
  if (routePath === '/config/create') return 'configCreate'
  if (routePath === '/secrets/delete') return 'secretsDelete'
  if (routePath === '/env') return 'envVars'
  if (routePath === '/runs/delete') return 'runsDelete'
  return routePath.replace(/^\//, '').replace(/-([a-z])/g, (_match, char) => char.toUpperCase())
}

/* ---------------- 工具实现（也是面板调用的同一批逻辑） ---------------- */

function registerAgentTools(ctx, deps) {
  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') return []
  const disposers = []
  const text = lines => [{ type: 'text', text: lines.filter(line => line !== null && line !== undefined).join('\n') }]
  const fenced = code => [{ type: 'text', text: code }]
  const registerTool = definition => {
    try {
      const dispose = tools.register(definition)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      // 同一份工具名已被上一个实例占用时不让整组工具都装不上。
      console.warn(`[dsh-horizon] 工具 ${definition?.name} 注册失败:`, error?.message ?? error)
    }
  }

  try {
    registerTool({
      name: 'horizon_status',
      description:
        "Show the user's local Horizon news-radar status: whether the checkout, uv and Python environment are ready, the configured AI provider/model and whether its key is available, how many sources are enabled, the latest digest run and any running job. Use it before starting a digest, or when the user asks why their news radar is not working.",
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => text(renderStatus(value)),
      },
      execute: async () => {
        const state = await deps.statePayload()
        const config = state.config ?? {}
        return {
          checkout: state.env.checkout,
          ready: Boolean(state.env.checkoutExists && state.env.uvOk && state.env.venvReady && config.exists),
          uv: state.env.uv,
          venvReady: state.env.venvReady,
          commit: state.env.commit,
          configExists: Boolean(config.exists),
          provider: config.provider ?? '',
          model: config.model ?? '',
          apiKeyEnv: config.apiKeyEnv ?? '',
          apiKeyPresent: Boolean(config.key?.present),
          sources: config.sources ?? null,
          latestRun: state.runs.latest
            ? {
              runId: state.runs.latest.runId,
              updatedAt: state.runs.latest.updatedAt,
              fetched: state.runs.latest.fetched,
              kept: state.runs.latest.kept,
              languages: state.runs.latest.summaryLanguages,
            }
            : null,
          runCount: state.runs.count,
          job: state.job
            ? { id: state.job.id, status: state.job.status, stage: state.job.stage, error: state.job.error }
            : null,
          schedule: state.schedule,
        }
      },
    })

    registerTool({
      name: 'horizon_digest',
      description:
        "Read a Horizon daily digest as text: the newest run by default, or the run_id the user names. Returns the digest body (headings, items, links flattened to text) plus its run metadata. Use when the user asks what is in their news digest, wants a summary of it, or asks for the original links.",
      parameters: {
        type: 'object',
        properties: {
          run_id: { type: 'string', description: 'Exact Horizon run id such as run-20261112T042000Z-ab12cd34. Omit for the newest run.' },
          language: { type: 'string', description: 'Summary language tag such as zh or en. Omit to use any available language.' },
          max_chars: { type: 'number', description: 'Maximum characters of digest text to return, 500 to 12000 (default 4000).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => fenced(value.text ?? ''),
      },
      execute: async args => {
        const env = await deps.environment()
        if (!env.runsDir) return { runId: '', language: '', text: '还没有可读的日报：Horizon 环境尚未就绪。' }
        const limit = clampInt(args?.max_chars, 500, 12000, 4000)
        const wanted = typeof args?.run_id === 'string' && args.run_id !== '' ? args.run_id : ''
        const runs = await deps.readRuns(env.runsDir)
        const runId = resolveRunId(runs, wanted)
        if (!isRunId(runId)) return { runId: '', language: '', text: '没有历史日报，请在公众号创作选题。' }
        const summary = await readSummary(env.runsDir, runId, typeof args?.language === 'string' ? args.language : '')
        if (!summary.ok) return { runId, language: '', text: summary.message ?? '没有可读的日报' }
        const run = runs.find(item => item.runId === runId) ?? null
        return {
          runId,
          language: summary.language,
          available: summary.available,
          updatedAt: run?.updatedAt ?? '',
          fetched: run?.fetched ?? 0,
          kept: run?.kept ?? 0,
          text: markdownToPlain(summary.markdown, limit),
        }
      },
    })

    registerTool({
      name: 'horizon_run',
      description:
        "Fetch and store raw news only. mode=setup installs the Python environment with uv sync. Poll horizon_job for progress.",
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['fetch', 'setup'], description: 'Pipeline scope. Default fetch.' },
          hours: { type: 'number', description: 'Collection window in hours, 1 to 720. Default 24.' },
          languages: { type: 'array', items: { type: 'string' }, description: 'Output languages such as ["zh"]. Default from settings.' },
          enrich: { type: 'boolean', description: 'Whether to enrich selected items with background and references. Default true.' },
          threshold: { type: 'number', description: 'Override the profile importance threshold, 0 to 10. Omit to use the configured profile threshold.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => text([
          value.ok ? `已开始：${value.job.mode} / ${value.job.status}` : `启动失败：${value.error}`,
          value.job ? `job=${value.job.id} stage=${value.job.stage}` : null,
          '用 horizon_job 查看进度。',
        ]),
      },
      execute: async args => {
        try {
          await deps.refreshSecretEnv(await deps.environment())
          const job = await deps.runner.start({
            mode: args?.mode ?? 'fetch',
            hours: args?.hours,
            languages: args?.languages,
            enrich: args?.enrich,
            threshold: args?.threshold,
          })
          return { ok: true, job: { id: job.id, mode: job.mode, status: job.status, stage: job.stage, runId: job.runId } }
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error), code: error?.code ?? 'upstream-error', job: error?.job ?? null }
        }
      },
    })

    registerTool({
      name: 'horizon_job',
      description:
        "Read the current or last Horizon job: per-stage status and duration, the digest run id, the error, and the tail of the pipeline log. Optionally wait a few seconds first, for short follow-ups.",
      parameters: {
        type: 'object',
        properties: {
          wait_seconds: { type: 'number', description: 'Wait up to this many seconds for progress before returning, 0 to 60. Default 0.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => text(value.text ?? ''),
      },
      execute: async args => {
        const waitMs = clampInt(args?.wait_seconds, 0, 60, 0) * 1000
        const startedAt = Date.now()
        let job = deps.runner.snapshot()
        while (waitMs > 0 && job?.status === 'running' && Date.now() - startedAt < waitMs) {
          await new Promise(resolve => setTimeout(resolve, 900))
          job = deps.runner.snapshot()
        }
        if (!job) return { status: 'none', text: '没有运行记录。用 horizon_run 启动一次。' }
        const lines = [`任务 ${job.id} · ${job.mode} · ${job.status} · 阶段 ${job.stageLabel}（${job.stage}）`]
        for (const stage of job.stages) {
          const dur = stage.durationMs ? `${(stage.durationMs / 1000).toFixed(1)}s` : '—'
          lines.push(`- ${stage.label}: ${stage.status} ${dur}${stage.error ? ` — ${stage.error}` : ''}`)
        }
        if (job.runId) lines.push(`run_id: ${job.runId}`)
        if (job.error) lines.push(`错误：${job.error.code} — ${job.error.message}`)
        const tail = job.log.slice(-12)
        if (tail.length > 0) lines.push('', '日志尾：', ...tail)
        return {
          id: job.id,
          status: job.status,
          mode: job.mode,
          stage: job.stage,
          runId: job.runId,
          error: job.error,
          stages: job.stages,
          log: job.log.slice(-40),
          text: lines.join('\n'),
        }
      },
    })

    registerTool({
      name: 'horizon_sources',
      description:
        "List the information sources configured in the user's Horizon radar (RSS feeds, Hacker News, GitHub users/repos, Reddit, Telegram) with their enabled state and the model/profile settings that decide what gets kept.",
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => text(value.text ?? ''),
      },
      execute: async () => {
        const env = await deps.environment()
        const config = await deps.configSummary(env)
        if (!config.exists || !config.valid) {
          return { sources: null, text: '还没有配置文件：先运行 horizon_run（mode=setup）并在面板里创建配置。' }
        }
        const sources = config.sources
        const lines = [`模型：${config.provider} / ${config.model}（密钥 ${config.key?.present ? '已就绪' : '缺失'}）`]
        for (const feed of sources.rss) lines.push(`- RSS ${feed.enabled ? '✓' : '×'} ${feed.name} ${feed.url}${feed.category ? ` [${feed.category}]` : ''}`)
        lines.push(`- Hacker News ${sources.hackernews.enabled ? '✓' : '×'} min_score=${sources.hackernews.minScore}`)
        for (const item of sources.github) lines.push(`- GitHub ${item.enabled ? '✓' : '×'} ${item.type} ${item.label}`)
        if (sources.reddit.enabled) lines.push(`- Reddit ✓ ${sources.reddit.subreddits.join(', ')}${sources.reddit.users.length ? ` / u/${sources.reddit.users.join(', u/')}` : ''}`)
        if (sources.telegram.enabled) lines.push(`- Telegram ✓ ${sources.telegram.channels.join(', ')}`)
        lines.push(`阈值：${config.profiles.map(profile => `${profile.name}=${profile.threshold}`).join(' · ')}`)
        return {
          provider: config.provider,
          model: config.model,
          keyPresent: Boolean(config.key?.present),
          hours: config.hours,
          sources,
          profiles: config.profiles,
          text: lines.join('\n'),
        }
      },
    })
  } catch (error) {
    console.warn('[dsh-horizon] agent tools registration failed:', error)
  }

  return disposers
}

function renderStatus(value) {
  const lines = []
  lines.push(`环境：${value.ready ? '就绪' : '未就绪'}`)
  lines.push(`- checkout：${value.checkout || '（未找到）'}${value.commit ? ` @ ${value.commit}` : ''}`)
  lines.push(`- uv：${value.uv || '（未找到）'}；venv：${value.venvReady ? '已就绪' : '未初始化'}`)
  lines.push(`- 配置：${value.configExists ? '已有' : '缺失'}`)
  if (value.configExists) {
    lines.push(`- 模型：${value.provider} / ${value.model}；密钥 ${value.apiKeyEnv || '（无需）'} ${value.apiKeyPresent ? '已就绪' : '缺失'}`)
    const rss = value.sources?.rss?.filter(feed => feed.enabled)?.length ?? 0
    lines.push(`- 来源：RSS ${rss} 个${value.sources?.hackernews?.enabled ? ' + Hacker News' : ''}${value.sources?.github?.length ? ` + GitHub ${value.sources.github.length}` : ''}`)
  }
  lines.push(value.latestRun ? `最近一次：${value.latestRun.runId}（${timeAgo(value.latestRun.updatedAt)}，抓取 ${value.latestRun.fetched} → 保留 ${value.latestRun.kept}）` : '还没有运行记录')
  if (value.job) lines.push(`当前任务：${value.job.id} ${value.job.status} @ ${value.job.stage}`)
  lines.push(`定时：${value.schedule?.enabled ? `每天 ${value.schedule.time}` : '关闭'}`)
  return lines
}
