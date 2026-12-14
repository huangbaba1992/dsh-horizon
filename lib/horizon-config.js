/**
 * dsh-horizon — 上游 data/config.json 的读写、校验、模板生成，以及密钥文件。
 *
 * 两条原则：
 * 1) 未知字段原样保留：面板只改它认识的部分，其余交给「完整 JSON」编辑器。
 * 2) 写盘前先校验：候选文件写到 data/config.candidate.json，跑上游 validate_config，
 *    通过才备份 + 原子替换；不通过就删掉候选、原文件不动。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { runOperation } from './bridge.js'
import {
  deepMerge,
  ensureDir,
  isEnvName,
  isHttpUrl,
  isPlainObject,
  pathExists,
  readJson,
  stateDir,
  writeJsonAtomic,
  writeTextAtomic,
} from './util.js'

export const CANDIDATE_NAME = 'config.candidate.json'
export const SECRETS_NAME = 'mcp-secrets.json'

/**
 * 与上游 src/models.py 的 AI_PROVIDER_DEFAULTS 对齐；面板用它填默认值。
 * `id` 是面板下拉用的唯一标识（同一个 provider 可能有多个预设，比如 opencode
 * 借道 provider=openai + 自定义 base_url）。`local: true` 表示走本机转发。
 */
export const PROVIDER_PRESETS = [
  { id: 'deepseek', provider: 'deepseek', model: 'deepseek-chat', apiKeyEnv: 'DEEPSEEK_API_KEY', baseUrl: 'https://api.deepseek.com', label: 'DeepSeek' },
  { id: 'opencode-go', provider: 'openai', model: 'deepseek-v4.1-flash', apiKeyEnv: 'OPENCODE_API_KEY', baseUrl: 'http://127.0.0.1:47915/v1', label: 'opencode（Go 网关）', local: true, hint: '经本机转发补 session 头；需 DSH 保持运行' },
  { id: 'openai', provider: 'openai', model: 'gpt-4', apiKeyEnv: 'OPENAI_API_KEY', baseUrl: '', label: 'OpenAI' },
  { id: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'ANTHROPIC_API_KEY', baseUrl: '', label: 'Anthropic' },
  { id: 'gemini', provider: 'gemini', model: 'gemini-1.5-flash', apiKeyEnv: 'GOOGLE_API_KEY', baseUrl: '', label: 'Gemini' },
  { id: 'ali', provider: 'ali', model: 'qwen-plus', apiKeyEnv: 'DASHSCOPE_API_KEY', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', label: '通义千问' },
  { id: 'doubao', provider: 'doubao', model: 'doubao-pro-32k', apiKeyEnv: 'DOUBAO_API_KEY', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', label: '豆包' },
  { id: 'minimax', provider: 'minimax', model: 'MiniMax-M3.1-Flash', apiKeyEnv: 'MINIMAX_API_KEY', baseUrl: 'https://api.minimax.io/v1', label: 'MiniMax' },
  { id: 'azure', provider: 'azure', model: 'gpt-4', apiKeyEnv: 'AZURE_OPENAI_API_KEY', baseUrl: '', label: 'Azure OpenAI' },
  { id: 'ollama', provider: 'ollama', model: 'llama3.1', apiKeyEnv: '', baseUrl: 'http://localhost:11434/v1', label: 'Ollama（本机）' },
]

/** 按 id 找预设，兼容只传 provider 名的旧调用。 */
export function providerPreset(name) {
  if (!name) return PROVIDER_PRESETS[0]
  return PROVIDER_PRESETS.find(item => item.id === name)
    ?? PROVIDER_PRESETS.find(item => item.provider === name && item.local !== true)
    ?? PROVIDER_PRESETS[0]
}

/** 面板用的预设：把本机转发那条的 baseUrl 换成实际监听端口。 */
export function runtimePresets(proxyPort) {
  const port = Number(proxyPort) || 47915
  return PROVIDER_PRESETS.map(item => (item.local === true
    ? { ...item, baseUrl: `http://127.0.0.1:${port}/v1` }
    : { ...item }))
}

export function configPathFor(env) {
  return env?.configPath ?? ''
}

export async function readConfig(configPath) {
  if (!configPath) return { exists: false, json: null, text: '', mtimeMs: 0, reason: 'no-config' }
  try {
    const stat = await fs.stat(configPath)
    const text = await fs.readFile(configPath, 'utf8')
    try {
      const json = JSON.parse(text)
      if (!isPlainObject(json)) throw new Error('配置必须是一个 JSON 对象')
      return { exists: true, json, text, mtimeMs: stat.mtimeMs }
    } catch (error) {
      return { exists: true, json: null, text, mtimeMs: stat.mtimeMs, reason: 'invalid-json', message: error.message }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, json: null, text: '', mtimeMs: 0, reason: 'no-config' }
    return { exists: true, json: null, text: '', mtimeMs: 0, reason: 'invalid-json', message: error?.message ?? String(error) }
  }
}

/**
 * 备份后原子替换。备份放在插件自己的状态目录（$DSH_HOME/horizon/backups/），
 * 不往用户的 Horizon 检出里丢未跟踪文件；保留最近 5 份。
 */
export async function writeConfig(configPath, json) {
  const dir = path.dirname(configPath)
  await ensureDir(dir)
  if (await pathExists(configPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(stateDir(), 'backups')
    try {
      await ensureDir(backupDir)
      const target = path.join(backupDir, `${path.basename(configPath)}.bak-${stamp}`)
      await fs.copyFile(configPath, target)
      await pruneBackups(backupDir, 5)
    } catch {
      /* 备份失败不阻塞保存 */
    }
  }
  await writeJsonAtomic(configPath, json)
  return { path: configPath }
}

async function pruneBackups(backupDir, keep) {
  const entries = await fs.readdir(backupDir).catch(() => [])
  const backups = entries.sort().reverse()
  for (const name of backups.slice(keep)) {
    await fs.rm(path.join(backupDir, name), { force: true }).catch(() => {})
  }
}

/**
 * 候选校验：把待写入的配置放成 config.candidate.json，跑上游 validate_config。
 * 返回 {ok, code, message, details}。
 */
export async function validateCandidate(env, json, options = {}) {
  if (!env?.configPath) return { ok: false, code: 'no-config', message: '没有配置路径' }
  const dir = path.dirname(env.configPath)
  await ensureDir(dir)
  const candidate = path.join(dir, CANDIDATE_NAME)
  await writeJsonAtomic(candidate, json)
  try {
    const result = await runOperation({
      env,
      op: 'validate_config',
      params: { config_path: candidate, check_env: options.checkEnv === true },
      timeoutMs: 120_000,
    })
    if (!result.ok) return { ok: false, code: result.code, message: result.message, details: result.details }
    const data = result.data ?? {}
    return { ok: true, data }
  } finally {
    await fs.rm(candidate, { force: true }).catch(() => {})
  }
}

export async function saveConfig(env, json, options = {}) {
  if (!isPlainObject(json)) return { ok: false, code: 'invalid-input', message: '配置必须是一个 JSON 对象' }
  const checked = await validateCandidate(env, json, options)
  if (!checked.ok) return checked
  await writeConfig(env.configPath, json)
  return { ok: true, data: checked.data ?? null }
}

/* ---------------- RSS / 来源小编辑 ---------------- */

export function rssList(json) {
  const list = json?.sources?.rss
  return Array.isArray(list) ? list : []
}

export function addRssSource(json, input) {
  const name = String(input?.name ?? '').trim()
  const url = String(input?.url ?? '').trim()
  if (!isHttpUrl(url)) return { ok: false, code: 'invalid-url', message: '订阅地址必须是 http/https' }
  if (rssList(json).some(item => item?.url === url)) {
    return { ok: false, code: 'duplicate', message: '这个订阅地址已经存在' }
  }
  const source = {
    name: name !== '' ? name.slice(0, 120) : new URL(url).hostname,
    url,
    enabled: input?.enabled !== false,
    category: String(input?.category ?? '').trim().slice(0, 60) || undefined,
    profile: typeof input?.profile === 'string' && input.profile.trim() !== '' ? input.profile.trim() : undefined,
    content_extractor: input?.content_extractor === 'trafilatura' ? 'trafilatura' : undefined,
  }
  for (const key of Object.keys(source)) if (source[key] === undefined) delete source[key]
  const next = structuredClone(json)
  next.sources = isPlainObject(next.sources) ? next.sources : {}
  next.sources.rss = [...rssList(next), source]
  return { ok: true, json: next }
}

export function removeRssSource(json, url) {
  if (!rssList(json).some(item => item?.url === url)) {
    return { ok: false, code: 'not-found', message: '没有这个订阅地址' }
  }
  const next = structuredClone(json)
  next.sources.rss = rssList(next).filter(item => item?.url !== url)
  return { ok: true, json: next }
}

export function updateRssSource(json, url, patch) {
  if (!rssList(json).some(item => item?.url === url)) {
    return { ok: false, code: 'not-found', message: '没有这个订阅地址' }
  }
  const next = structuredClone(json)
  next.sources.rss = rssList(next).map(item => {
    if (item?.url !== url) return item
    const merged = { ...item }
    if (typeof patch?.name === 'string' && patch.name.trim() !== '') merged.name = patch.name.trim().slice(0, 120)
    if (typeof patch?.category === 'string') merged.category = patch.category.trim().slice(0, 60) || undefined
    if (typeof patch?.enabled === 'boolean') merged.enabled = patch.enabled
    if (typeof patch?.profile === 'string') merged.profile = patch.profile.trim() || undefined
    if (typeof patch?.content_extractor === 'string') {
      merged.content_extractor = patch.content_extractor === 'trafilatura' ? 'trafilatura' : undefined
    }
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key]
    return merged
  })
  return { ok: true, json: next }
}

/** 通用来源计数，给「来源」页做概览。 */
export function summarizeSources(json) {
  const sources = isPlainObject(json?.sources) ? json.sources : {}
  const rss = Array.isArray(sources.rss) ? sources.rss : []
  const github = Array.isArray(sources.github) ? sources.github : []
  const reddit = isPlainObject(sources.reddit) ? sources.reddit : null
  const telegram = isPlainObject(sources.telegram) ? sources.telegram : null
  return {
    rss: rss.map(item => ({
      name: String(item?.name ?? ''),
      url: String(item?.url ?? ''),
      enabled: item?.enabled !== false,
      category: String(item?.category ?? ''),
      profile: typeof item?.profile === 'string' ? item.profile : '',
      contentExtractor: String(item?.content_extractor ?? ''),
    })),
    hackernews: isPlainObject(sources.hackernews)
      ? {
        enabled: sources.hackernews.enabled !== false,
        minScore: Number(sources.hackernews.min_score ?? 150),
        fetchTopStories: Number(sources.hackernews.fetch_top_stories ?? 30),
      }
      : { enabled: false, minScore: 150, fetchTopStories: 30 },
    github: github.map(item => ({
      type: String(item?.type ?? ''),
      label: item?.type === 'repo_releases' ? `${item?.owner ?? ''}/${item?.repo ?? ''}` : String(item?.username ?? ''),
      enabled: item?.enabled !== false,
    })),
    reddit: {
      enabled: reddit?.enabled === true,
      subreddits: Array.isArray(reddit?.subreddits) ? reddit.subreddits.map(item => String(item?.subreddit ?? '')) : [],
      users: Array.isArray(reddit?.users) ? reddit.users.map(item => String(item?.username ?? '')) : [],
    },
    telegram: {
      enabled: telegram?.enabled === true,
      channels: Array.isArray(telegram?.channels) ? telegram.channels.map(item => String(item?.channel ?? '')) : [],
    },
    googleNews: {
      enabled: sources.google_news?.enabled === true,
      query: String(sources.google_news?.query ?? ''),
      maxResults: Number(sources.google_news?.max_results ?? 0),
    },
    extra: {
      ossinsight: sources.ossinsight?.enabled === true,
      gdelt: sources.gdelt?.enabled === true,
      twitter: sources.twitter?.enabled === true,
      openbb: sources.openbb?.enabled === true,
    },
  }
}

/* ---------------- 由预设生成配置 ---------------- */

export async function readPresets(checkout) {
  const file = path.join(checkout, 'data', 'presets.json')
  const raw = await readJson(file, null)
  const domains = Array.isArray(raw?.domains) ? raw.domains : []
  return domains.map(domain => ({
    id: String(domain?.id ?? ''),
    name: String(domain?.name ?? domain?.id ?? ''),
    nameZh: String(domain?.name_zh ?? domain?.name ?? ''),
    keywords: Array.isArray(domain?.keywords) ? domain.keywords.slice(0, 12) : [],
    sourceCount: Array.isArray(domain?.sources) ? domain.sources.length : 0,
    types: [...new Set((domain?.sources ?? []).map(source => String(source?.type ?? '')))].filter(Boolean),
    domains: undefined,
    _sources: Array.isArray(domain?.sources) ? domain.sources : [],
  }))
}

function sourceProfile(config, fallback) {
  if (typeof config?.profile === 'string' && config.profile !== '') return config.profile
  return fallback
}

/** 把选中的预设域名摊平成上游 config.json 的结构（等价于 wizard 的 build_config）。 */
export function buildConfigFromPresets({ domains, ai, defaults = {} }) {
  const profile = defaults.profile ?? 'tech-news'
  const rss = []
  const github = []
  const subreddits = []
  const redditUsers = []
  const channels = []
  let hackernews = null
  const seen = new Set()

  for (const domain of domains) {
    for (const source of domain._sources ?? []) {
      const type = String(source?.type ?? '')
      const config = isPlainObject(source?.config) ? source.config : {}
      const key = `${type}:${config.url ?? config.subreddit ?? config.channel ?? config.username ?? `${config.owner}/${config.repo}`}`
      if (seen.has(key)) continue
      seen.add(key)

      if (type === 'rss' && isHttpUrl(String(config.url ?? ''))) {
        rss.push({
          name: String(config.name ?? config.url).slice(0, 120),
          url: String(config.url),
          enabled: true,
          category: String(config.category ?? domain.id ?? '').slice(0, 60),
          profile: sourceProfile(config, profile),
        })
      } else if (type === 'github_user' && config.username) {
        github.push({ type: 'user_events', username: String(config.username), enabled: true, profile: sourceProfile(config, profile) })
      } else if (type === 'github_repo' && config.owner && config.repo) {
        github.push({ type: 'repo_releases', owner: String(config.owner), repo: String(config.repo), enabled: true, profile: sourceProfile(config, profile) })
      } else if (type === 'reddit_subreddit' && config.subreddit) {
        subreddits.push({
          subreddit: String(config.subreddit),
          enabled: true,
          sort: String(config.sort ?? 'hot'),
          time_filter: String(config.time_filter ?? 'day'),
          fetch_limit: Number(config.fetch_limit ?? 15),
          min_score: Number(config.min_score ?? 50),
          profile: sourceProfile(config, profile),
        })
      } else if (type === 'reddit_user' && config.username) {
        redditUsers.push({ username: String(config.username), enabled: true, profile: sourceProfile(config, profile) })
      } else if (type === 'telegram' && config.channel) {
        channels.push({ channel: String(config.channel), enabled: true, fetch_limit: Number(config.fetch_limit ?? 20), profile: sourceProfile(config, profile) })
      } else if (type === 'hackernews') {
        hackernews = {
          enabled: true,
          fetch_top_stories: Number(config.fetch_top_stories ?? 30),
          min_score: Number(config.min_score ?? 150),
          profile: sourceProfile(config, profile),
        }
      }
    }
  }

  const languages = Array.isArray(ai?.languages) && ai.languages.length > 0 ? ai.languages : ['zh']
  const provider = ai?.provider ?? 'deepseek'
  const preset = providerPreset(ai?.presetId ?? ai?.baseUrl ?? provider)
  const aiBlock = {
    provider,
    model: ai?.model?.trim?.() || preset.model,
    api_key_env: ai?.apiKeyEnv?.trim?.() ?? preset.apiKeyEnv,
    temperature: 0.3,
    max_tokens: 8192,
    throttle_sec: 0,
    languages,
    analysis_concurrency: 3,
    enrichment_concurrency: 3,
  }
  const baseUrl = ai?.baseUrl?.trim?.() ?? preset.baseUrl
  if (baseUrl) aiBlock.base_url = baseUrl

  return {
    ai: aiBlock,
    processing: {
      profiles_dir: 'profiles',
      default_profile: 'tech-news',
      profile_settings: {
        'tech-news': { threshold: 7.0, topic_dedup: true },
        'tech-blog': { threshold: 4.0, topic_dedup: false },
        'finance-news': { threshold: 7.0, topic_dedup: true },
      },
    },
    display: { icon_style: 'emoji' },
    sources: {
      github,
      hackernews: hackernews ?? { enabled: false, fetch_top_stories: 30, min_score: 150 },
      rss,
      reddit: { enabled: subreddits.length > 0 || redditUsers.length > 0, subreddits, users: redditUsers, fetch_comments: 10 },
      telegram: { enabled: channels.length > 0, channels },
    },
    collection: { time_window_hours: Number(defaults.hours ?? 24) },
    digest: {
      max_items: null,
      profile_order: ['tech-news', 'tech-blog', 'finance-news'],
      category_groups: {},
      default_group: 'other',
      default_group_limit: null,
    },
    webhook: { enabled: false },
  }
}

/* ---------------- 密钥 ---------------- */

export function secretsPath(configPath) {
  return path.join(path.dirname(configPath), SECRETS_NAME)
}

export async function readSecretNames(configPath) {
  const file = secretsPath(configPath)
  const raw = await readJson(file, null)
  if (!raw || !isPlainObject(raw)) return []
  const env = isPlainObject(raw.env) ? raw.env : raw
  return Object.keys(env).filter(key => isEnvName(key)).sort()
}

export async function writeSecret(configPath, name, value) {
  if (!isEnvName(name)) return { ok: false, code: 'invalid-input', message: '变量名只能是大写字母、数字和下划线' }
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, code: 'invalid-input', message: '值不能为空' }
  }
  const file = secretsPath(configPath)
  const raw = (await readJson(file, null)) ?? {}
  const stored = isPlainObject(raw.env) ? raw.env : raw
  const env = isPlainObject(stored) ? stored : {}
  const next = { ...raw, env: { ...env, [name]: value.trim() } }
  await ensureDir(path.dirname(file))
  await writeJsonAtomic(file, next, { mode: 0o600 })
  return { ok: true, names: await readSecretNames(configPath) }
}

export async function deleteSecret(configPath, name) {
  const file = secretsPath(configPath)
  const raw = await readJson(file, null)
  if (!raw || !isPlainObject(raw)) return { ok: true, names: [] }
  const env = isPlainObject(raw.env) ? raw.env : {}
  if (!(name in env)) return { ok: true, names: await readSecretNames(configPath) }
  delete env[name]
  await writeJsonAtomic(file, { ...raw, env }, { mode: 0o600 })
  return { ok: true, names: await readSecretNames(configPath) }
}

/** 只回答「有没有」，绝不返回值。 */
export function envPresence(names) {
  const list = Array.isArray(names) ? names : []
  return list.filter(isEnvName).map(name => ({ name, present: typeof process.env[name] === 'string' && process.env[name] !== '' }))
}

export { deepMerge, writeTextAtomic }
