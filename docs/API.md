# dsh-horizon Host/Client 契约

Base：`/api/dsh-horizon`。除 `GET /export` 外都是 JSON（`application/json; charset=utf-8`）。
所有 POST 要求同源 `Origin`（Host 拒绝跨域，403）；请求体上限 256 KB。

成功：`{ "ok": true, ... }`；失败：`{ "ok": false, "code": "…", "error": "人话", "details": … }`。
`code` 是稳定标识，Client 用它做本地化；`error` 是服务端消息，作为未知 code 的兜底。

## 状态与运行

### `GET /state`

面板与 agent 工具的主数据。字段：

```jsonc
{
  "ok": true,
  "env": { "checkout": "…", "checkoutExists": true, "serviceExists": true, "commit": "3239500",
           "uv": "…", "uvOk": true, "venvReady": true,
           "configPath": "…", "configExists": true, "runsDir": "…" },
  "config": { "exists": true, "valid": true, "provider": "ali", "model": "qwen-plus",
              "baseUrl": "…", "apiKeyEnv": "DASHSCOPE_API_KEY", "languages": ["zh"], "hours": 24,
              "profiles": [{ "name": "tech-news", "threshold": 7 }],
              "sources": { "rss": [...], "hackernews": {...}, "github": [...], "reddit": {...}, "telegram": {...} },
              "key": { "name": "DASHSCOPE_API_KEY", "present": true, "viaEnv": true, "viaSecret": false, "viaCredential": false } },
  "job": null,                       // 或 Job（见下）
  "schedule": { "enabled": false, "time": "08:00", "nextAt": "" },
  "runs": { "count": 3, "latest": Run | null, "latestDigest": Run | null, "bytes": 123456, "bytesText": "120.6 KB" },
  "routes": { "degraded": false, "conflicts": [] },
  "defaults": { "hours": 24, "languages": ["zh"], "enrich": true, "threshold": null },
  "retention": { "keepRuns": 20 },
  "ui": { "fontSize": 15 },
  "providers": [ { "id": "opencode-go", "provider": "openai", "model": "deepseek-v4.1-flash",
                   "apiKeyEnv": "OPENCODE_API_KEY", "baseUrl": "http://127.0.0.1:47915/v1",
                   "label": "opencode（Go 网关）", "local": true } ],
  "llmProxy": { "ok": true, "port": 47915, "baseUrl": "http://127.0.0.1:47915/v1", "error": "" }
}
```

`Run`：

```jsonc
{ "runId": "run-20261112T044320Z-c186d48b", "createdAt": "…", "updatedAt": "…", "hours": 24,
  "fetched": 47, "fetchedBeforeMerge": 61, "scored": 47, "selected": 22, "kept": 20, "enriched": 20,
  "enrichmentStatus": "success", "fetchStatus": "success",
  "summaryLanguages": ["zh"], "summaryLanguage": "zh",
  "stages": { "raw": true, "scored": true, "filtered": true, "enriched": true },
  "sources": [{ "source": "RSS Feeds", "status": "success", "itemCount": 43 }] }
```

`Job`：

```jsonc
{ "id": "job-mwd2bgq6-65f36b", "mode": "full", "status": "running",
  "stage": "enrich", "stageLabel": "富化",
  "stages": [{ "key": "fetch", "label": "抓取", "status": "done", "durationMs": 5818, "error": null }],
  "runId": "…", "startedAt": "…", "finishedAt": "", "durationMs": 88000,
  "error": null, "result": { "fetched": 47, "kept": 20, "languages": [] },
  "log": ["[12:43:25] 抓取完成：47 条（跨源去重前 61 条）"], "cancellable": true }
```

`status`：`running` / `done` / `failed` / `cancelled` / `interrupted`。
阶段 `status`：`pending` / `running` / `done` / `failed` / `skipped` / `cancelled`。

### `GET /summary`

角标用的轻量载荷：`{ok, running, stage, status, unseen, latestRunId, latestAt, latestLanguages, lastJobStatus}`。

角标的 latestRunId 取最近一份有正文的日报，对应 /state 的 runs.latestDigest。runs.latest 仍是最近一次运行，可能只有抓取产物。

### `GET /runs?limit=1..200&offset=0`

`{ ok: true, runs: Run[], total, offset }`，按更新时间倒序。默认每页 30 条，总数包含全部有效运行。

### `GET /digest?runId=&lang=`

`{ ok, runId, language, requested, fallback, available: ["zh","en"], markdown, doc, run }`。
`doc` 是 Host 解析好的渲染树：

```jsonc
{ "blocks": [
  { "type": "heading", "level": 3, "spans": [{ "t": "link", "v": [...], "href": "https://…" }] },
  { "type": "para", "spans": [{ "t": "text", "v": "…" }, { "t": "strong", "v": [...] }] },
  { "type": "list", "ordered": false, "items": [[…spans], …] },
  { "type": "quote", "spans": […] },
  { "type": "code", "lang": "js", "text": "…" },
  { "type": "hr" },
  { "type": "details", "title": "参考链接", "items": [{ "text": "…", "href": "https://…" }] }
] }
```

`span.t`：`text` / `strong` / `em` / `code` / `link`（带 `href`）。只放行 `http(s)`。

doc.outline 可为 null。识别到日报文章时，stories 包含标题、所在栏目、外链、评分和首块下标 start。omitted 列出阅读模式下可省略的重复目录等块的下标。完整 blocks 和导出原文不受影响。

请求的语言不可用时回退：优先 `zh`，否则第一个已有语言，`fallback: true`。

### `GET /export?runId=&lang=`

`text/markdown` 附件下载。

### `GET /job`

`{ ok, job: Job | null }`。

### `POST /run`

Body：`{ mode: "full" | "fetch" | "setup", hours?, languages?, enrich?, threshold? }`。
立即返回 `{ ok, job }`；已有任务时 409 `{ok:false, code:"job-running", job}`。

### `POST /cancel`

`{ ok, ... , job }`；没有运行中的任务时 `code: "no-job"`。

## 配置

### `GET /config`

`{ ok, path, exists, valid, text, json, mtimeMs, reason, message }`。`text` 给 JSON 编辑器用。

### `POST /config`

Body：`{ json }`（整体替换）或 `{ patch }`（深合并，数组整体替换）。
可传 expectedMtime 对照读取时的 mtimeMs，冲突时返回 409。保存模型参数时传 syncDefaults 为 true 同步时间窗和语言，清除插件阈值覆盖以使用各 Profile 阈值。
先写 `config.candidate.json` 跑 `validate_config`，通过才备份 + 原子替换：
`{ ok, report, state }`；不通过 400，`details` 里带上游的校验错误。

### `POST /config/create`

Body：`{ domains: ["ai-ml"], provider, model, languages, hours, overwrite? }`。
用 `data/presets.json` 的领域生成完整配置（等价于 `horizon-wizard` 的 `build_config`，不调用 AI），校验后写入。
已存在配置且未 `overwrite: true` 时 409 `config-exists`。

### `GET /presets`

`{ ok, domains: [{ id, name, nameZh, keywords, sourceCount, types }] }`。

### `POST /sources`

Body：`{ action: "add" | "update" | "remove", url?, name?, category?, profile?, patch? }`。
只操作 `sources.rss`，写入前照例整份校验。

### `POST /secrets` / `POST /secrets/delete`

Body：`{ name, value }` / `{ name }`。写入 `<checkout>/data/mcp-secrets.json`（0600），只返回变量名列表。

### `GET /env`

`{ ok, vars: [{ name, present }] }` —— 只回答「有没有」，不返回值。

### `POST /validate` / `POST /probe` / `POST /setup`

- `/validate`：跑上游 `validate_config`（`check_env: true`），返回 `{ok, report, seconds}` 或 `{ok:false, code, error, details}`。
- `/probe`：用当前配置真实调用一次极短 completion，返回 `{ok, reply, seconds}` 或 `{ok:false, code, error}`；错误信息里的 Key 会被替换成 `<redacted>`。
- `/setup`：后台跑 `uv sync`，返回 `{ok, job}`。

### `POST /settings` / `POST /refresh` / `POST /prune` / `POST /seen`

- `/settings`：合并写 `$DSH_HOME/horizon/settings.json`（`checkoutPath`、`uvPath`、`defaults`、`schedule`、`retention`、`ui`、`lastSeenRunId`）。
- `/refresh`：清空环境/配置缓存并重新探测，返回 `{ok, state}`。
- `/prune`：`{ keepRuns }`，删除最旧的运行产物，返回 `{ok, removed, kept, state}`。
- `/runs/delete`：`{ runId }`，删掉指定的一次运行，返回 `{ok, runId, removed, runs, state}`。批量传 `{runIds}` 最多 500 个，只允许删除仍无正文的记录。运行中禁止批量清理。部分失败时请刷新列表。
  只接受 `mcp-runs/` 下的合法 run 目录（防路径穿越）；正在跑的那次返回 409 `run-busy`；不存在返回 404 `not-found`。
- `/seen`：`{ runId }`，面板打开日报后调用，用于侧栏未读点。

## 错误码

`no-checkout` · `no-uv` · `no-venv` · `no-config` · `config-exists` · `config-invalid` ·
`invalid-input` · `invalid-url` · `duplicate` · `not-found` · `no-run` · `no-summary` ·
`job-running` · `no-job` · `stage-failed` · `timeout` · `cancelled` · `model-error` ·
`secret-invalid` · `path-denied` · `body-too-large` · `invalid-json` · `cross-origin` ·
`storage-corrupt` · `upstream-error`
