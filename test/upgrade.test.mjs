import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createRuntime } from '../index.js'
import { JobRunner } from '../lib/jobs.js'
import { buildOutline, parseMarkdown } from '../lib/markdown.js'
import { latestDigest, listRuns, scanRuns, pruneRuns, readSummary, deleteRun } from '../lib/runs.js'
import { SettingsStore } from '../lib/settings.js'
import { readConfig } from '../lib/horizon-config.js'
import { cachedRead, serialQueue } from '../lib/util.js'

async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'horizon-test-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(async () => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(root, { recursive: true, force: true })
  })
  return root
}

async function makeRun(root, i) {
  const dir = path.join(root, 'run-' + i)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({
    created_at: new Date(1700000000000 + i * 1000).toISOString(),
    fetch_report: { sources: [null, { source: 'RSS' }] },
  }))
  if (i === 0) await fs.writeFile(path.join(dir, 'summary-zh.md'), '### [测试](https://example.org) ⭐️ 9/10\n\n正文')
}

test('目录保留独立正文和同一行收尾的参考链接，非标准格式不丢失', () => {
  const doc = parseMarkdown('**新闻**\n1. [标题](https://example.org)\n\n## 新闻\n### [标题](https://example.org) ⭐️ 8.5/10\n<details><summary>链接</summary><ul><li>测试</li></ul></details>\n新段落')
  const outline = buildOutline(doc.blocks)
  assert.equal(outline.stories[0].title, '标题')
  assert.equal(outline.stories[0].score, '8.5')
  assert.equal(outline.stories[0].section, '新闻')
  assert.equal(doc.blocks.at(-1).spans[0].v, '新段落')
  assert.deepEqual(outline.omitted.sort(), [0, 1, 2])
  assert.equal(buildOutline(parseMarkdown('# 日记\n\n原文').blocks), null)
})

test('分页上限不影响全量计数、最近日报和保留清理', async t => {
  const root = await temp(t)
  for (let i = 0; i < 207; i++) await makeRun(root, i)
  assert.equal((await listRuns(root, { limit: 500 })).length, 200)
  const all = await scanRuns(root)
  assert.equal(all.length, 207)
  assert.equal(latestDigest(all).runId, 'run-0')
  assert.equal(all[0].sources.length, 1)
  assert.equal((await pruneRuns(root, 201, 'run-0')).removed.length, 5)
  assert.equal((await scanRuns(root)).length, 202)
  assert.equal((await readSummary(root, 'run-0', 'zh')).ok, true)
})

test('运行目录和正文符号链接不作为有效日报', async t => {
  const root = await temp(t)
  await makeRun(root, 0)
  await makeRun(root, 1)
  await fs.symlink(path.join(root, 'run-0'), path.join(root, 'run-link'), 'dir')
  await fs.symlink(path.join(root, 'run-0/summary-zh.md'), path.join(root, 'run-1/summary-zh.md'))
  assert.equal((await readSummary(root, 'run-link', 'zh')).ok, false)
  assert.equal((await readSummary(root, 'run-1', 'zh')).ok, false)
  assert.equal((await deleteRun(root, 'run-link')).ok, false)
})

test('并发偏好写入合并不同字段，损坏的 JSON 保留原文供修正', async t => {
  const root = await temp(t)
  const store = new SettingsStore()
  await Promise.all([store.save({ ui: { fontSize: 19 } }), store.setSeen('run-1'), store.save({ schedule: { time: '11:30' } })])
  const settings = await new SettingsStore().load()
  assert.equal(settings.ui.fontSize, 19)
  assert.equal(settings.lastSeenRunId, 'run-1')
  assert.equal(settings.schedule.time, '11:30')
  const file = path.join(root, 'config.json')
  await fs.writeFile(file, '{invalid')
  assert.equal((await readConfig(file)).text, '{invalid')
})

test('同一批读取合并，失效后慢请求不回写，队列失败后可继续', async () => {
  let calls = 0
  let release
  const load = cachedRead(async () => {
    if (++calls === 1) return new Promise(resolve => { release = resolve })
    return calls
  }, 1000)
  const first = load('a')
  assert.equal(first, load('a'))
  await Promise.resolve()
  load.invalidate()
  assert.equal(await load('a'), 2)
  release(1)
  assert.equal(await first, 1)
  assert.equal(await load('a'), 2)
  const queue = serialQueue()
  await assert.rejects(queue(async () => { throw Error('test') }))
  assert.equal(await queue(() => 123), 123)
})

test('任务准备阶段阻止重复启动，失败后释放锁', async () => {
  const runner = new JobRunner({ getEnv: async () => null })
  const concurrent = await Promise.allSettled([runner.start(), runner.start()])
  assert.equal(concurrent[0].reason.code, 'no-checkout')
  assert.equal(concurrent[1].reason.code, 'job-running')
  assert.equal(runner.running, false)
})

test('隔离的 Host 路由覆盖分页、已读、批量清理防误删、HEAD 与配置冲突', async t => {
  const root = await temp(t)
  const runsDir = path.join(root, 'runs')
  const configPath = path.join(root, 'config.json')
  await fs.writeFile(configPath, '{}')
  await fs.mkdir(path.join(root, 'src/mcp'), { recursive: true })
  await fs.writeFile(path.join(root, 'pyproject.toml'), '')
  await fs.writeFile(path.join(root, 'src/mcp/service.py'), '')
  const store = new SettingsStore()
  await store.save({ checkoutPath: root, runsDir, configPath })
  for (let i = 0; i < 35; i++) await makeRun(runsDir, i)
  const handlers = new Map()
  const dispose = createRuntime({
    webServer: { register({ path, handler }) { handlers.set(path, handler) } },
  }, { startProxy: async () => ({ ok: true, close: async () => {} }) })
  try {
    async function call(route, body, method = body ? 'POST' : 'GET') {
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
        url: '/api/dsh-horizon' + route, headers: {}, method,
      })
      const out = {}
      const response = {
        writeHead(status) { out.status = status },
        end(value) { if (value) Object.assign(out, JSON.parse(value)) },
      }
      await handlers.get(req.url.split('?')[0])(req, response)
      return out
    }
    const testKey = 'HORIZON_TEMP_TEST_KEY'
    const added = await call('/secrets', { name: testKey, value: 'fixture-only' })
    assert.equal(added.status, 200)
    assert.ok(added.state.config.secrets.includes(testKey))
    assert.ok(!JSON.stringify(added).includes('fixture-only'))
    const deleted = await call('/secrets/delete', { name: testKey })
    assert.equal(deleted.status, 200)
    assert.ok(!deleted.state.config.secrets.includes(testKey))
    const state = await call('/state')
    assert.equal(state.runs.count, 35)
    assert.equal(state.runs.latest.runId, 'run-34')
    assert.equal(state.runs.latestDigest.runId, 'run-0')
    assert.equal((await call('/runs?offset=33&limit=2')).runs[1].runId, 'run-0')
    assert.equal((await call('/digest')).doc.outline.stories[0].title, '测试')
    assert.equal((await call('/summary')).unseen, true)
    await call('/seen', { runId: 'run-0' })
    assert.equal((await call('/summary')).unseen, false)
    assert.equal((await call('/runs/delete', { runIds: ['run-0'] })).status, 409)
    assert.equal((await call('/runs/delete', { runIds: ['run-1', 'run-2'] })).state.runs.count, 33)
    const invalid = await call('/settings', { checkoutPath: path.join(root, 'does-not-exist') })
    assert.equal(invalid.status, 400)
    assert.equal((await call('/settings')).settings.checkoutPath, root)
    const stat = await fs.stat(store.file)
    assert.deepEqual(await call('/settings', null, 'HEAD'), { status: 200 })
    assert.equal((await fs.stat(store.file)).mtimeMs, stat.mtimeMs)
    assert.deepEqual(await call('/config', null, 'HEAD'), { status: 200 })
    assert.equal((await call('/config', { expectedMtime: -1, json: {} })).status, 409)
    assert.equal(await fs.readFile(configPath, 'utf8'), '{}')
  } finally { dispose() }
})

test('任务准备过程中取消不会再启动子进程', async () => {
  const runner = new JobRunner({ getEnv: async () => ({ checkout: 'mock', uv: 'mock' }) })
  const pending = runner.start()
  assert.equal((await runner.cancel()).ok, true)
  await assert.rejects(pending, { code: 'cancelled' })
  assert.equal(runner.snapshot(), null)
  assert.equal(runner.running, false)
})
