/**
 * dsh-horizon — Node 侧单测（不联网、不启子进程）。
 *
 *   node --test test/run.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { parseRefs } from '../lib/credentials.js'
import {
  addRssSource,
  buildConfigFromPresets,
  providerPreset,
  removeRssSource,
  runtimePresets,
  summarizeSources,
  updateRssSource,
} from '../lib/horizon-config.js'
import { MODE_LABELS, normalizeLanguages, normalizeMode } from '../lib/jobs.js'
import { markdownToPlain, parseInline, parseMarkdown } from '../lib/markdown.js'
import { deleteRun, describeRun, listRuns, pruneRuns, readSummary } from '../lib/runs.js'
import { normalizeSettings } from '../lib/settings.js'
import { isInside, isRunId, parseJsonOutput, tailLines } from '../lib/util.js'

const DIGEST = `# Horizon 每日速递 - 2026-11-12

> 从 61 条内容中筛选出 2 条重要资讯。

---

**技术新闻**

1. [vLLM 发布新版本](https://example.com/a) ⭐️ 8.5/10
2. [SQLite 的新页缓存](https://example.com/b) ⭐️ 7/10

---

## 技术新闻

<a id="item-tech-news-1"></a>
### [vLLM 发布新版本](https://example.com/a) ⭐️ 8.5/10

吞吐量提升 30%，主要来自调度器重写。

**「背景」** 上游在半年前就开始重构调度器。

**标签**: \`#推理\`, \`#vllm\`

<details><summary>参考链接</summary>
<ul>
<li><a href="https://example.com/ref1">Release notes</a></li>
<li>无链接的说明</li>
</ul>
</details>

---

<a id="item-tech-news-2"></a>
### [SQLite 的新页缓存](https://example.com/b) ⭐️ 7/10

- 第一点  
- 第二点

> 引用的一句话

\`\`\`js
const a = 1 < 2 && 3
\`\`\`

---

`

test('parseInline：转义、粗体、行内码、链接、HTML 链接与实体', () => {
  const spans = parseInline('a\\*b **粗** `code` [链接](https://x.test/p) <a href="https://y.test">y</a> &amp; &lt;tag&gt;')
  const flat = JSON.stringify(spans)
  assert.ok(flat.includes('a*b'), '反斜杠转义应还原成字面量')
  assert.ok(spans.some(span => span.t === 'strong'))
  assert.ok(spans.some(span => span.t === 'code' && span.v === 'code'))
  const links = spans.filter(span => span.t === 'link')
  assert.equal(links.length, 2)
  assert.equal(links[0].href, 'https://x.test/p')
  assert.equal(links[1].href, 'https://y.test')
  assert.ok(flat.includes('&'), '实体应解码')
})

test('parseInline：只放行 http/https 链接', () => {
  const spans = parseInline('[x](javascript:alert(1)) [y](data:text/html,1)')
  assert.equal(spans.filter(span => span.t === 'link').length, 0)
})

test('parseMarkdown：结构完整的日报', () => {
  const { blocks } = parseMarkdown(DIGEST)
  const types = blocks.map(block => block.type)
  assert.equal(types[0], 'heading')
  assert.equal(blocks[0].level, 1)
  assert.ok(types.includes('quote'), '顶部引用应被识别')
  assert.equal(types.filter(type => type === 'hr').length >= 2, true)
  assert.ok(types.includes('list'), '目录与列表应被识别')
  const headings = blocks.filter(block => block.type === 'heading')
  assert.equal(headings.filter(block => block.level === 3).length, 2)
  const details = blocks.find(block => block.type === 'details')
  assert.ok(details, '参考链接 details 应被解析')
  assert.equal(details.items.length, 2)
  assert.equal(details.items[0].href, 'https://example.com/ref1')
  assert.equal(details.items[1].href, '')
  assert.ok(blocks.some(block => block.type === 'code' && block.lang === 'js'))
  // 锚点行不应变成段落
  assert.equal(blocks.some(block => block.type === 'para' && JSON.stringify(block.spans).includes('item-tech-news')), false)
})

test('parseMarkdown：容忍空输入与未知块', () => {
  assert.deepEqual(parseMarkdown('').blocks, [])
  const { blocks } = parseMarkdown('| a | b |\n| - | - |\n\n普通一段')
  assert.ok(blocks.length >= 1)
  assert.equal(blocks[blocks.length - 1].type, 'para')
})

test('markdownToPlain：链接展开、长度受限', () => {
  const text = markdownToPlain(DIGEST, 200)
  assert.ok(text.includes('Horizon'))
  assert.ok(text.includes('vLLM'))
  assert.ok(text.length <= 210)
  const withLinks = markdownToPlain('# t\n\n[x](https://a.test)', 400)
  assert.ok(withLinks.includes('https://a.test'))
})

test('normalizeSettings：越界值回落，坏时间被替换', () => {
  const settings = normalizeSettings({
    checkoutPath: '  ',
    defaults: { hours: 0, languages: ['zh', 'xx1', 'en'], enrich: false, threshold: 42 },
    schedule: { enabled: true, time: '25:99' },
    retention: { keepRuns: -3 },
    ui: { fontSize: 99 },
  })
  assert.equal(settings.checkoutPath, '')
  assert.equal(settings.defaults.hours, 1)
  assert.deepEqual(settings.defaults.languages, ['zh', 'en'])
  assert.equal(settings.defaults.enrich, false)
  assert.equal(settings.defaults.threshold, 10)
  assert.equal(settings.schedule.time, '08:00')
  assert.equal(settings.schedule.enabled, true)
  assert.equal(settings.retention.keepRuns, 1)
  assert.equal(settings.ui.fontSize, 22)
})

test('normalizeLanguages：去重、校验、上限 4 个', () => {
  assert.deepEqual(normalizeLanguages(['zh', 'zh', 'en-US', 'bad tag', 'fr', 'de']), ['zh', 'en-US', 'fr', 'de'])
  assert.deepEqual(normalizeLanguages([]), ['zh'])
  assert.deepEqual(normalizeLanguages(undefined), ['zh'])
})

test('buildConfigFromPresets：摊平成上游结构，交叉去重', () => {
  const domains = [
    {
      id: 'ai-ml',
      _sources: [
        { type: 'rss', config: { name: 'A', url: 'https://a.test/feed', category: 'ai' } },
        { type: 'rss', config: { name: 'A dup', url: 'https://a.test/feed' } },
        { type: 'hackernews', config: { fetch_top_stories: 12, min_score: 80 } },
        { type: 'reddit_subreddit', config: { subreddit: 'MachineLearning', min_score: 60 } },
        { type: 'github_user', config: { username: 'karpathy' } },
        { type: 'github_repo', config: { owner: 'vllm-project', repo: 'vllm' } },
        { type: 'telegram', config: { channel: 'zaihuapd' } },
      ],
    },
  ]
  const config = buildConfigFromPresets({
    domains,
    ai: { provider: 'deepseek', model: 'deepseek-chat', apiKeyEnv: 'DEEPSEEK_API_KEY', languages: ['zh'] },
    defaults: { hours: 12 },
  })
  assert.equal(config.sources.rss.length, 1, '相同 URL 只保留一份')
  assert.equal(config.sources.rss[0].profile, 'tech-news')
  assert.equal(config.sources.hackernews.enabled, true)
  assert.equal(config.sources.hackernews.min_score, 80)
  assert.equal(config.sources.reddit.enabled, true)
  assert.equal(config.sources.reddit.subreddits[0].subreddit, 'MachineLearning')
  assert.equal(config.sources.github.length, 2)
  assert.equal(config.sources.telegram.enabled, true)
  assert.equal(config.collection.time_window_hours, 12)
  assert.equal(config.ai.model, 'deepseek-chat')
  assert.equal(config.ai.base_url, 'https://api.deepseek.com')
})

test('RSS 增删改：URL 校验、重复、未知来源', () => {
  const base = { sources: { rss: [{ name: 'A', url: 'https://a.test/feed', enabled: true }] } }
  const added = addRssSource(base, { name: 'B', url: 'https://b.test/feed', category: 'ai' })
  assert.equal(added.ok, true)
  assert.equal(added.json.sources.rss.length, 2)
  assert.equal(addRssSource(base, { url: 'https://a.test/feed' }).code, 'duplicate')
  assert.equal(addRssSource(base, { url: 'file:///etc/passwd' }).code, 'invalid-url')

  const updated = updateRssSource(base, 'https://a.test/feed', { enabled: false, category: 'news' })
  assert.equal(updated.json.sources.rss[0].enabled, false)
  assert.equal(updated.json.sources.rss[0].category, 'news')
  assert.equal(updateRssSource(base, 'https://nope.test', { enabled: false }).ok, false)

  const removed = removeRssSource(base, 'https://a.test/feed')
  assert.equal(removed.json.sources.rss.length, 0)
  assert.equal(removeRssSource(base, 'https://nope.test').ok, false)
})

test('summarizeSources：给面板的概览形状', () => {
  const summary = summarizeSources({
    sources: {
      rss: [{ name: 'A', url: 'https://a.test/feed', enabled: false, category: 'ai', profile: 'tech-news' }],
      hackernews: { enabled: true, min_score: 90 },
      github: [{ type: 'repo_releases', owner: 'o', repo: 'r', enabled: true }],
      reddit: { enabled: false, subreddits: [], users: [] },
      telegram: { enabled: true, channels: [{ channel: 'c' }] },
    },
  })
  assert.equal(summary.rss[0].enabled, false)
  assert.equal(summary.hackernews.minScore, 90)
  assert.equal(summary.github[0].label, 'o/r')
  assert.deepEqual(summary.telegram.channels, ['c'])
})

test('parseJsonOutput：容忍前后噪音', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true,"data":1}'), { ok: true, data: 1 })
  assert.deepEqual(parseJsonOutput('warn\n{"ok":true}\n'), { ok: true })
  assert.equal(parseJsonOutput('not json'), null)
  assert.equal(parseJsonOutput(''), null)
})

test('isInside / isRunId：路径与 id 校验', () => {
  assert.equal(isRunId('run-20261112T042000Z-ab12cd34'), true)
  assert.equal(isRunId('../etc'), false)
  assert.equal(isRunId(''), false)
  assert.equal(isInside('/a/b', '/a/b/c'), true)
  assert.equal(isInside('/a/b', '/a/bc'), false)
  assert.equal(tailLines('a\n\nb\n', 5).join(','), 'a,b')
})

test('runs：列表、读正文、语言回退、清理', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-horizon-test-'))
  const runsDir = path.join(root, 'mcp-runs')
  const makeRun = async (id, meta, summary) => {
    const dir = path.join(runsDir, id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
    if (summary) {
      for (const [lang, body] of Object.entries(summary)) {
        await fs.writeFile(path.join(dir, `summary-${lang}.md`), body)
      }
    }
  }

  await makeRun('run-old', {
    run_id: 'run-old',
    created_at: '2026-11-10T00:00:00+00:00',
    updated_at: '2026-11-10T00:10:00+00:00',
    hours: 24,
    raw_count: 10,
    filtered_count: 3,
    fetch_status: 'success',
  }, { zh: '# 旧日报\n\n正文' })
  await makeRun('run-new', {
    run_id: 'run-new',
    created_at: '2026-11-11T00:00:00+00:00',
    updated_at: '2026-11-11T00:20:00+00:00',
    raw_count: 20,
    filtered_count: 5,
    fetch_status: 'partial_failure',
    fetch_report: { sources: [{ source: 'RSS Feeds', status: 'success', item_count: 20 }] },
  }, { zh: '# 新日报\n\n正文', en: '# New\n\nbody' })
  // 坏 meta 的目录不应让整页失败
  await fs.mkdir(path.join(runsDir, 'run-broken'), { recursive: true })
  await fs.writeFile(path.join(runsDir, 'run-broken', 'meta.json'), '{not json')

  const runs = await listRuns(runsDir, { limit: 10 })
  assert.equal(runs.length, 2)
  assert.equal(runs[0].runId, 'run-new')
  assert.equal(runs[0].fetched, 20)
  assert.deepEqual(runs[0].summaryLanguages, ['en', 'zh'])
  assert.equal(runs[0].sources.length, 1)
  assert.equal(runs[1].kept, 3)

  const described = await describeRun(runsDir, 'run-old')
  assert.equal(described.stages.raw, false)
  assert.equal(described.stages.scored, false)

  const zh = await readSummary(runsDir, 'run-new', 'zh')
  assert.equal(zh.ok, true)
  assert.equal(zh.language, 'zh')
  assert.equal(zh.fallback, false)

  const fallback = await readSummary(runsDir, 'run-old', 'en')
  assert.equal(fallback.ok, true)
  assert.equal(fallback.language, 'zh')
  assert.equal(fallback.fallback, true)

  const missing = await readSummary(runsDir, 'run-new', 'jp')
  assert.equal(missing.language, 'zh')
  assert.equal(missing.fallback, true)

  const denied = await readSummary(runsDir, '../etc', 'zh')
  assert.equal(denied.ok, false)

  const pruned = await pruneRuns(runsDir, 1, 'run-new')
  assert.deepEqual(pruned.removed, ['run-old'])
  const left = await listRuns(runsDir, { limit: 10 })
  assert.deepEqual(left.map(run => run.runId), ['run-new'])

  await fs.rm(root, { recursive: true, force: true })
})

test('parseRefs：只取 refs 段，去引号，遇顶层键停', () => {
  const refs = parseRefs([
    'version: 1',
    'records:',
    '  a/b:',
    '    kind: grant',
    'refs:',
    '  A_KEY: "quoted"',
    '  B_KEY: plain',
    '  C_KEY:',
    'records2:',
    '  D_KEY: nope',
  ].join('\n'))
  assert.deepEqual(refs, { A_KEY: 'quoted', B_KEY: 'plain', C_KEY: '' })
  assert.deepEqual(parseRefs(''), {})
  assert.deepEqual(parseRefs('version: 1'), {})
})

test('providerPreset / runtimePresets：按 id 或 provider 都能找到，本机项端口随参数走', () => {
  assert.equal(providerPreset('opencode-go').provider, 'openai')
  assert.equal(providerPreset('opencode-go').apiKeyEnv, 'OPENCODE_API_KEY')
  assert.equal(providerPreset('deepseek').id, 'deepseek')
  assert.equal(providerPreset('openai').id, 'openai', '同名 provider 应命中非本机那条')
  assert.equal(providerPreset('不存在的').id, 'deepseek')
  const presets = runtimePresets(50000)
  const local = presets.find(item => item.local === true)
  assert.equal(local.baseUrl, 'http://127.0.0.1:50000/v1')
  assert.equal(presets.find(item => item.id === 'deepseek').baseUrl, 'https://api.deepseek.com')
})

test('deleteRun：只删指定 run，非法 id / 路径穿越 / 不存在都要拒', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-horizon-runs-'))
  const a = 'run-20260101T000000Z-aaaaaaaa'
  const b = 'run-20260101T000001Z-bbbbbbbb'
  try {
    for (const id of [a, b]) {
      await fs.mkdir(path.join(root, id), { recursive: true })
      await fs.writeFile(path.join(root, id, 'meta.json'), '{}')
    }
    assert.equal((await deleteRun(root, a)).ok, true)
    assert.deepEqual((await listRuns(root)).map(run => run.runId), [b])
    assert.equal((await deleteRun(root, a)).code, 'not-found')
    assert.equal((await deleteRun(root, '../etc')).code, 'invalid-run-id')
    assert.equal((await deleteRun(root, 'run-..-x')).code, 'invalid-run-id')
    assert.equal((await deleteRun(root, '.')).code, 'invalid-run-id')
    assert.equal((await deleteRun('', a)).code, 'no-runs-dir')
    assert.equal((await deleteRun(root, b)).ok, true)
    assert.deepEqual(await fs.readdir(root), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('normalizeMode / MODE_LABELS：未知模式回落到 fetch', () => {
  assert.equal(normalizeMode('fetch'), 'fetch')
  assert.equal(normalizeMode('setup'), 'setup')
  assert.equal(normalizeMode('full'), 'fetch')
  assert.equal(normalizeMode('score'), 'fetch')
  assert.equal(normalizeMode(undefined), 'fetch')
  assert.equal(normalizeMode(null), 'fetch')
  assert.deepEqual(Object.keys(MODE_LABELS).sort(), ['fetch', 'full', 'setup'])
  for (const key of Object.keys(MODE_LABELS)) assert.equal(typeof MODE_LABELS[key], 'string')
})
