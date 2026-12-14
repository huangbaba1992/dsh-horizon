# dsh-horizon

把 [Horizon](https://github.com/Thysrael/Horizon)（AI 新闻雷达，MIT）接进 DeepSeek Harness：左侧栏多一个「地平线日报」，主面板里读日报、看历史、管来源、一键生成，agent 也能直接调用同一批能力。

**1.2.0 已内置 Horizon 引擎，包含本机的 Hacker News 和 Reddit 采集修复。** Horizon 的采集、评分、Profile、去重、成文全部还是它自己的 Python 代码；这个插件只做三件事：把它的 staged 服务包成 HTTP 接口、把日报渲染成面板、把同一批操作暴露成 agent 工具。

```
DSH Web UI ── sidebar.panellist / main
   │  同源 HTTP  /api/dsh-horizon/*
   ▼
dsh-horizon（Host 插件，纯 ESM，无构建、零依赖）
   ├─ 任务状态机：抓取 → 评分 → 筛选 → 富化 → 成文（单任务锁 / 超时 / 取消 / 日志环）
   ├─ spawn: uv run python <checkout>/skills/horizon/scripts/horizon_ops.py <op> --params '{…}'
   └─ 读/写 <checkout>/data/{config.json, mcp-secrets.json, mcp-runs/}
插件自己的状态：$DSH_HOME/horizon/{settings.json, last-job.json}
```

## 安装

仓库当前为私有仓库，本机需要能访问它的 GitHub 账号（以后若改为公开仓库，可跳过下面的 `gh auth` 两步）。需要可用的 DeepSeek Harness，并且当前会话能使用 `plugin_manager` 工具（标准、PTC、Creator 预设默认启用）。

先在终端配置 Git 凭据，让 pnpm 能克隆私有仓库：

```bash
gh auth login
gh auth setup-git
```

然后在 DSH 里直接说：

> 用 plugin_manager 的 install_bundle 安装 github:huangbaba1992/dsh-horizon

对应的工具参数是：

```json
{ "action": "install_bundle", "target": "github:huangbaba1992/dsh-horizon" }
```

也可以用本机的 `dsh` 命令行（把 `desktop` 换成你的 profile 名）：

```bash
dsh plugin --profile desktop add github:huangbaba1992/dsh-horizon
```

从本地源码目录安装（开发时）：

```bash
git clone https://github.com/huangbaba1992/dsh-horizon.git
```

然后在 DSH 里说：用 plugin_manager 的 install_bundle 安装 `/绝对路径/dsh-horizon`。

安装完成后，如果左侧栏没有出现「地平线日报」，重启 DSH 桌面端或刷新页面。

## 运行前提

- 本机有 [uv](https://docs.astral.sh/uv/)（找不到时插件会去 `~/.local/bin/uv`、Homebrew 和 `PATH` 里找）
- 引擎随插件安装在 `engine/`，首次使用由 uv 准备 Python 环境。引擎数据位于 `$DSH_HOME/horizon/data/`，通过 `engine/data` 链接访问。公众号草稿保存在 `$DSH_HOME/wechat-daily/`。升级时保留这两个数据目录。
- 模型 Key（DeepSeek / OpenAI / 通义千问 / 豆包 / Gemini / MiniMax / Ollama 任一）。抓取阶段不需要 Key，评分与成文需要。

## 用法

### 第一次使用

面板的「日报」页在环境没就绪时会给出三步引导：

1. **环境** — 自动找到 Horizon 检出与 uv，点「初始化环境（uv sync）」。
2. **配置** — 勾几个关心的领域（来自 Horizon 内置 `data/presets.json`），选模型服务，点「创建配置」；Host 会生成 `data/config.json` 并先用 Horizon 自己的 pydantic 模型校验，不合法不会落盘。
3. **生成** — 「只抓取」不花模型额度，用来确认信息源通不通；「生成日报」跑完整流程。

模型 Key 写在 `<checkout>/data/mcp-secrets.json`（权限 0600，只写不回显），也可以在「设置 · 模型」里点「测试模型」确认能不能用。Key 变量名与 `data/config.json` 的 `ai.api_key_env` 对应。

### 面板

| 页 | 内容 |
| --- | --- |
| 日报 | 渲染后的日报（标题、引用、列表、链接、参考链接折叠），运行中显示阶段胶囊 + 计时 + 日志抽屉 + 取消，支持字号与语言切换、导出 Markdown |
| 历史 | 每次运行的时间、抓取→保留条数、语言、状态；点开即读；可清理旧运行（保留最近 N 次） |
| 来源 | RSS 增删改（启用、分类、Profile、全文提取），其他来源只读概览 + 「完整配置（JSON）」编辑器 |
| 设置 | 本地引擎路径与状态、初始化/校验/测试模型、模型与生成参数、每日定时、存储与保留 |

### agent 工具

| 工具 | 用途 |
| --- | --- |
| `horizon_status` | 引擎/环境/配置/模型 Key/最近一次运行/当前任务 |
| `horizon_digest` | 读某次运行（默认最新）的日报正文，可指定语言与字数上限 |
| `horizon_run` | 后台启动 `full` / `fetch` / `setup`，立即返回 job id |
| `horizon_job` | 读任务阶段、耗时、错误、日志尾，可等最多 60 秒 |
| `horizon_sources` | 列出启用的信息源与阈值 |

面板按钮、定时器、agent 工具调用的是同一批 Host 函数，不存在两套逻辑。

## 模型服务商

面板「设置 · 模型」里的服务商来自 Horizon 的 provider 枚举（DeepSeek / OpenAI / Anthropic / Gemini / 通义千问 / 豆包 / MiniMax / Azure / Ollama），外加一个 **opencode（Go 网关）**。

opencode 的网关是 OpenAI 兼容的，但每个请求必须带 `x-opencode-session` 头，而 Horizon 的客户端发不了自定义头。所以插件在本机起了一个只监听回环地址的转发（默认 `127.0.0.1:47915/v1`）补上这个头，Horizon 的 `base_url` 指向它即可。要点：

- 转发只在 DSH 运行期间存在；DSH 关掉后 Horizon CLI 直接跑会连不上。
- `OPENCODE_API_KEY` 存在 DSH 的 `~/.dsh/.credentials.yaml` 里，不在进程环境变量中；插件只把配置里 `ai.api_key_env` 指定的那一个名字取出来注入 Horizon 子进程，不落盘、不回显。
- 面板会显示转发状态；端口被占用时会明确报错，不会静默失败。

## 数据与安全

- 只写两处：`<checkout>/data/`（上游自己在 `.gitignore` 里忽略）与 `$DSH_HOME/horizon/`。
- `data/config.json` 写盘前先落到 `data/config.candidate.json` 跑上游校验，通过才原子替换；旧版本备份在 `$DSH_HOME/horizon/backups/`（保留 5 份），不往检出里丢未跟踪文件。
- `data/mcp-secrets.json` 以 0600 写入；接口只回答「有没有」，永不回显值。模型探测的错误信息里出现的 Key 会被替换成 `<redacted>`。
- `run_id` / 语言标签 / 路径都做白名单校验，读文件前确认解析结果仍在 `mcp-runs` 内。
- POST 要求同源（校验 `Origin`），请求体上限 256 KB。

## 限制

- 定时只在 DSH 运行期间生效；错过的时刻在 DSH 启动后补跑一次。
- 同一时刻只允许一个任务。
- 富化失败不算整体失败：会用「筛选」阶段的产物出报，并在日志里说明。
- 「来源」页只做 RSS 的增删改；Hacker News / GitHub / Reddit / Telegram 走完整配置编辑器。
- 面板只为 Web 端提供；不做 iframe、不改动宿主 DOM。

## 界面说明（0.2.0）

- 日报顶部显示生成时间、抓取量和精选篇数。在本期目录搜索标题或正文，回车跳转到第一条匹配的文章。窗口宽度不超过 850px 时，点击工具栏的「目录」打开列表。
- 点击 A− 或 A+ 调整字号，范围为 12 到 22 像素。偏好保存在本地。切换语言和导出 Markdown 都针对当前打开的这期日报。
- 只抓取时，阅读页保留上一份有正文的日报。历史页支持按日期、来源、运行编号搜索已加载记录，展开箭头查看处理阶段与来源统计。查看往期不会改变最新日报的未读状态。
- 「来源」可以按启用状态、订阅名、分类和地址筛选 RSS。校验失败时弹窗保留输入。编辑完整配置时会检查文件是否已被其他操作更新。
- 「设置」中的生成参数保存后会同步时间窗和语言到插件默认值。技术新闻阈值由 Horizon 的 Profile 配置决定。
- 未安装独立引擎时，首页展示检测结果和设置入口。指定目录应包含 pyproject.toml 和 src/mcp/service.py。

界面沿用 DSH 主题色，并为浅色与深色模式分别设置阅读强调色。日出插画使用内联 SVG。图标来自 Lucide，许可声明保留在 client.js 中。插件无新增运行依赖。

## 升级上游

```
cd <checkout> && git pull && uv sync
```

插件不依赖 Horizon 的 Python 内部结构，只依赖 `skills/horizon/scripts/horizon_ops.py` 的 staged 契约与 `data/mcp-runs/` 的产物布局。上游若改这两处，`test/` 与面板的「校验配置」会先暴露出来。

## 开发

```
for file in index.js client.js lib/*.js; do node --check "$file" || exit 1; done
npm test
```

没有浏览器控制时，验证只能到：JS 语法、清单、slot 注册、主题 token 使用、面板接口的 JSON 形状。滚动、命中区、浅色/深色观感需要在真页面里看。

## 上游版本

本插件针对 `Thysrael/Horizon` 的提交 `3239500`（2026-11-11）开发。
