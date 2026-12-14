/**
 * dsh-horizon — 运行产物（data/mcp-runs/<run_id>/）的只读访问与清理。
 *
 * 目录结构由上游 RunStore 决定：
 *   meta.json / raw_items.json / scored_items.json / filtered_items.json /
 *   enriched_items.json / summary-<lang>.md
 * 这里只读 meta 与 summary，不解析条目 JSON（条目 JSON 可能几十 MB）。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dirSize, isInside, isLanguageTag, isRunId, readJsonSafe } from './util.js'

const STAGE_FILES = {
  raw: 'raw_items.json',
  scored: 'scored_items.json',
  filtered: 'filtered_items.json',
  enriched: 'enriched_items.json',
}

async function listDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function readSummaries(entries) {
  const languages = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = /^summary-(.+)\.md$/.exec(entry.name)
    if (match && isLanguageTag(match[1])) languages.push(match[1])
  }
  return languages.sort()
}

function num(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback
}

/** 把一个 run 目录整理成面板要的形状；坏 meta 跳过而不是让整页失败。 */
export async function describeRun(runsDir, runId) {
  if (!runsDir || !isRunId(runId)) return null
  const runDir = path.join(runsDir, runId)
  if (!await isDirectory(runDir)) return null
  return inspectRun(runDir, runId)
}

async function isDirectory(dir) {
  return fs.lstat(dir).then(stat => stat.isDirectory(), () => false)
}

// 只看一次目录项，同时识别各阶段文件、语言与普通 meta 文件。
async function inspectRun(runDir, runId) {
  const entries = await listDir(runDir)
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
  if (!files.has('meta.json')) return null
  const meta = await readJsonSafe(path.join(runDir, 'meta.json'), null)
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const stages = Object.fromEntries(Object.entries(STAGE_FILES).map(([stage, file]) => [stage, files.has(file)]))
  const summaries = readSummaries(entries)
  const report = meta.fetch_report && typeof meta.fetch_report === 'object' ? meta.fetch_report : null

  return {
    runId,
    createdAt: typeof meta.created_at === 'string' ? meta.created_at : '',
    updatedAt: typeof meta.updated_at === 'string' ? meta.updated_at : '',
    hours: num(meta.hours, 0),
    fetched: num(meta.raw_count, 0),
    fetchedBeforeMerge: num(meta.raw_count_before_merge, 0),
    scored: num(meta.scored_count, 0),
    selected: num(meta.selected_count, 0),
    kept: num(meta.filtered_count, num(meta.enriched_count, 0)),
    enriched: num(meta.enriched_count, 0),
    enrichmentStatus: typeof meta.enrichment_status === 'string' ? meta.enrichment_status : '',
    fetchStatus: typeof meta.fetch_status === 'string' ? meta.fetch_status : '',
    summaryLanguages: summaries,
    summaryLanguage: typeof meta.summary_language === 'string' ? meta.summary_language : (summaries[0] ?? ''),
    stages,
    sources: report && Array.isArray(report.sources)
      ? report.sources.filter(item => item && typeof item === 'object').map(item => ({
        source: String(item.source ?? ''),
        status: String(item.status ?? ''),
        itemCount: num(item.item_count, 0),
      }))
      : [],
  }
}

// 限制并发，避免历史较多时一次打开所有 meta.json。清理、计数用全量结果。
export async function scanRuns(runsDir) {
  if (!runsDir) return []
  const entries = await listDir(runsDir)
  const dirs = entries.filter(entry => entry.isDirectory() && isRunId(entry.name))
  const described = []
  let cursor = 0
  async function worker() {
    while (cursor < dirs.length) {
      const runId = dirs[cursor++].name
      const run = await inspectRun(path.join(runsDir, runId), runId)
      if (run) described.push(run)
    }
  }
  await Promise.all(Array.from({ length: Math.min(dirs.length, 8) }, worker))
  const timestamp = run => Date.parse(run.updatedAt || run.createdAt) || 0
  return described.sort((a, b) => timestamp(b) - timestamp(a) || b.runId.localeCompare(a.runId))
}

export async function listRuns(runsDir, options = {}) {
  const limit = Math.min(200, Math.max(1, options.limit ?? 30))
  return (await scanRuns(runsDir)).slice(0, limit)
}

export function latestDigest(runs) {
  return runs.find(run => run.summaryLanguages.length > 0) ?? null
}

/**
 * 读某个 run 的日报正文。请求语言缺失时回退到已有的语言，
 * 并如实告诉调用方发生了回退（面板据此显示语言切换）。
 */
export async function readSummary(runsDir, runId, language) {
  if (!isRunId(runId)) return { ok: false, code: 'invalid-input', message: 'run_id 不合法' }
  const runDir = path.join(runsDir, runId)
  if (!isInside(runsDir, runDir)) return { ok: false, code: 'path-denied', message: '路径越界' }
  if (!runsDir || !await isDirectory(runDir)) return { ok: false, code: 'not-found', message: '这次运行不存在' }
  const available = readSummaries(await listDir(runDir))
  if (available.length === 0) {
    return { ok: false, code: 'no-summary', message: '这次运行还没有生成日报正文', available }
  }
  const requested = isLanguageTag(language) ? language : ''
  const wanted = requested !== '' && available.includes(requested)
    ? requested
    : available.includes('zh') ? 'zh' : available[0]
  const file = path.join(runDir, `summary-${wanted}.md`)
  try {
    const markdown = await fs.readFile(file, 'utf8')
    return {
      ok: true,
      markdown,
      language: wanted,
      requested,
      fallback: requested !== '' && wanted !== requested,
      available,
    }
  } catch (error) {
    return { ok: false, code: 'no-summary', message: `读取日报失败：${error?.message ?? error}`, available }
  }
}

/** 清理最旧的 run，永远保留 keepRunId（通常是当前/最新一次）。 */
export async function pruneRuns(runsDir, keepRuns, keepRunId = '') {
  if (!runsDir) return { removed: [], kept: 0 }
  const runs = await scanRuns(runsDir)
  const keep = Math.max(1, Math.min(500, Math.trunc(Number(keepRuns)) || 20))
  const removed = []
  let kept = 0
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]
    if (index < keep || run.runId === keepRunId || !Number.isFinite(Date.parse(run.updatedAt || run.createdAt))) {
      kept += 1
      continue
    }
    const runDir = path.join(runsDir, run.runId)
    if (!isInside(runsDir, runDir)) continue
    try {
      await fs.rm(runDir, { recursive: true, force: true })
      removed.push(run.runId)
    } catch {
      kept += 1
    }
  }
  return { removed, kept }
}

/** 删除单条 run：只接受 runsDir 下的合法 run 目录，防路径穿越。 */
export async function deleteRun(runsDir, runId) {
  if (!runsDir) return { ok: false, code: 'no-runs-dir', message: '还没有运行目录' }
  if (!isRunId(runId)) return { ok: false, code: 'invalid-run-id', message: 'run_id 不合法' }
  const runDir = path.join(runsDir, runId)
  if (!isInside(runsDir, runDir) || path.resolve(runDir) === path.resolve(runsDir)) {
    return { ok: false, code: 'invalid-run-id', message: 'run_id 不合法' }
  }
  let stat
  try {
    stat = await fs.lstat(runDir)
  } catch {
    return { ok: false, code: 'not-found', message: '这次运行不存在' }
  }
  if (!stat.isDirectory()) return { ok: false, code: 'not-found', message: '这次运行不存在' }
  await fs.rm(runDir, { recursive: true, force: true })
  return { ok: true, runId }
}

export async function runsDiskUsage(runsDir) {
  if (!runsDir) return 0
  return dirSize(runsDir)
}
