import { readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { bundledEngine } from "../../lib/settings.js";
import { homedir } from "node:os";
import {topics,prefix} from '../../lib/topics.js'
import {needsChinese} from "./editor.js";
const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const text = (s) =>
  String(s || "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/(p|div|li)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(
      /&(?:nbsp|amp|quot|apos|lt|gt|#39);/g,
      (x) =>
        ({
          "&amp;": "&",
          "&quot;": '"',
          "&lt;": "<",
          "&gt;": ">",
          "&apos;": "'",
          "&#39;": "'",
        })[x] || " ",
    )
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
function canonical(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return "";
    u.hash = "";
    for (const k of [...u.searchParams.keys()])
      if (/^utm_|^(fbclid|gclid)$/i.test(k)) u.searchParams.delete(k);
    return u.href.replace(/\/$/, "");
  } catch {
    return "";
  }
}
function candidate(row, i) {
  const headline = text(row.title)
    .replace(/^[\p{Extended_Pictographic}\uFE0F\s]+/u, "")
    .slice(0, 220);
  const meta = row.metadata || {};
  const lines = text(row.content)
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(
      (s) =>
        s &&
        !/^(Article URL|Comments URL|Points:|# Comments:)|茶馆 · 投稿/i.test(
          s,
        ) &&
        norm(s) !== norm(headline) &&
        s.length > 14,
    );
  const original = lines.join(" ").slice(0, 1400);
  const thin =
    original.length < 35 ||
    (norm(original).startsWith(norm(headline)) &&
      original.length < headline.length + 18);
  const preview = original.slice(0, 180);
  const cut = Math.max(
    preview.lastIndexOf("。"),
    preview.lastIndexOf("！"),
    preview.lastIndexOf("？"),
    preview.lastIndexOf(". "),
  );
  const body =
    original.length <= 180
      ? original
      : cut > 35
        ? preview.slice(0, cut + 1)
        : preview + "…";
  const topic = headline + " " + original.slice(0, 220);
  const reasons = [];
  let score = 0;
  function add(n, label) {
    score += n;
    reasons.push(label);
  }
  const ai =
    /\bAI\b|人工智能|智能体|大模型|生成式|GPT|DeepSeek|Claude|Gemini|OpenAI|豆包|通义|千问|MiniMax|Qwen|Anthropic|无人驾驶|自动驾驶|机器人|\bLLM|agent[s]?\b|FSD/i;
  const section=topics.find(([name])=>meta.feed_name===prefix+name)?.[0]||topics.find(([,q,re])=>re.test(headline))?.[0]||topics.find(([name])=>name===meta.category)?.[0]
  if(section)add(14,section)
  else if (ai.test(headline)) add(14, "AI 主题");
  else if (ai.test(topic)) add(12, "AI 应用");
  if (
    /免费|开源|工具|教程|实测|省钱|降价|订阅|效率|成本|办公|剪辑|翻译|free\b|open.source|how to|tool[s]?\b|pricing|cost[s]?\b/i.test(
      topic,
    )
  )
    add(16, "实用价值");
  if (
    /手机|普通人|用户|工资|就业|收入|工作|教育|学生|隐私|生活|司机|乘客|家长|消费者|键盘|视频|拍照|打字|使用者|consumer|jobs?\b|workplace|video|privacy|viewers|students/i.test(
      topic,
    )
  )
    add(15, "生活关联");
  if (
    /争议|下线|停用|禁播|推迟|泄露|批评|意外|拦停|失败|猜出|挑战|反转|减少|取代|losing interest|worry|controvers|critici|delay|replace|surpris|cut[s]?\b/i.test(
      headline,
    )
  )
    add(16, "讨论性");
  if (
    /发布|上线|推出|新增|更新|首款|开售|开放|新规|官宣|宣布|launch|release|introduc|unveil/i.test(
      headline,
    )
  )
    add(8, "新动态");
  if (/\d+\s*(%|％|倍|元|美元|小时|分钟|seconds|hours)/i.test(topic))
    add(6, "具体数据");
  const interactions = Math.max(
    Number(meta.descendants) || 0,
    Number(meta.comment_count) || 0,
  );
  if (interactions >= 10)
    add(Math.min(10, Math.round(Math.log2(interactions))), "社区讨论");
  if (
    /峰会|合作协议|研讨会|论坛|智库|招商|广告|软文|战略合作|生态联盟|招聘|is hiring|founding product|日报 ·|早报｜/i.test(
      headline,
    )
  )
    add(-25, "汇总或宣传");
  if (/传闻|疑似|未经证实|rumou?r|被曝|尚未证实/i.test(headline))
    add(-9, "待核实");
  if (
    /\bCLI\b|command.line|terminal|命令行|内核|编译器|FreeBSD|BitTorrent|Vulkan|SSH|CVE-/i.test(
      topic,
    )
  )
    add(-18, "专业受众");
  if (/中国|国内|微信|支付宝|抖音|豆包|小红书|国产|中文/.test(headline))
    add(8, "国内关注");
  if (thin) add(-60, "材料不足");
  else if (original.length >= 80) add(8, "有正文");
  return {
    id: i + 1,
    section:section||(ai.test(headline)?"人工智能":"综合"),rawId: row.id,
    headline,
    title: headline,
    source: meta.feed_name || meta.source_name || row.source_type || "Horizon",
    url: canonical(row.url),
    original: original || headline,
    body: body || headline,
    score,
    reasons,
    thin,
    selected: false,
  };
}
function grams(s) {
  const t = norm(s);
  return new Set(
    Array.from({ length: Math.max(0, t.length - 2) }, (_, i) =>
      t.slice(i, i + 3),
    ),
  );
}
export function rankRaw(rows, sections=[]) {
  if (!Array.isArray(rows) || !rows.length)
    throw Error("本期原始新闻为空，请先运行地平线抓取。");
  const ranked = rows
    .map((r, i) => candidate(r || {}, i))
    .filter((x) => x.headline)
    .sort((a, b) => b.score - a.score || a.id - b.id);
  const countsByType=Object.fromEntries(['人工智能',...topics.map(([name])=>name),'综合'].map(n=>[n,0]))
  for(const x of ranked)if(!x.thin)countsByType[x.section]=(countsByType[x.section]||0)+1
  if(sections.length)ranked.splice(0,ranked.length,...ranked.filter(x=>sections.includes(x.section)))
  const chosen = [],
    remaining = [],
    known = new Set();
  const counts=new Map()
  const priority=new Map(ranked.map(x=>{
    const n=counts.get(x.section)||0
    if(!x.thin)counts.set(x.section,n+1)
    return [x,x.score-12*n]
  }))
  ranked.sort((a,b)=>Number(needsChinese(a))-Number(needsChinese(b))||priority.get(b)-priority.get(a))
  for (const x of ranked) {
    const key = norm(x.headline),
      tokens = grams(key);
    if (
      known.has(key) ||
      (x.url && known.has(x.url)) ||
      chosen.some((y) => {
        const ref = grams(y.headline);
        return (
          Math.min(tokens.size, ref.size) >= 9 &&
          [...tokens].filter((g) => ref.has(g)).length >=
            Math.min(tokens.size, ref.size) * 0.77
        );
      })
    )
      continue;
    known.add(key);
    if (x.url) known.add(x.url);
    if (!x.thin && chosen.length < 7) {
      x.selected = true;
      chosen.push(x);
    } else remaining.push(x);
  }
  if (!chosen.length) throw Error("本期没有可用正文，已保留原稿。");
  return { countsByType,total: rows.length, items: [...chosen, ...remaining] };
}
const expand = (s) => s.replace(/^~(?=\/|$)/, homedir());
export async function readPool(home, runId,sections) {
  if (!/^run-[a-zA-Z0-9_-]{1,110}$/.test(runId)) throw Error("无效运行编号");
  let settings = {};
  try {
    settings = JSON.parse(
      await readFile(join(home, "horizon", "settings.json"), "utf8"),
    );
  } catch (e) {
    if (e.code !== "ENOENT") throw Error("无法读取地平线设置");
  }
  const roots = settings.runsDir
    ? [expand(settings.runsDir)]
    : [
        settings.checkoutPath,
        bundledEngine,
        process.env.HORIZON_PATH,
        "~/Desktop/Horizon",
        "~/horizon",
        "~/Projects/Horizon",
        "~/code/Horizon",
        "~/Developer/Horizon",
      ]
        .filter(Boolean)
        .map((p) => join(expand(p), "data", "mcp-runs"));
  for (const root of new Set(roots)) {
    const folder = join(root, runId),
      file = join(folder, "raw_items.json");
    let stat;
    try {
      if (!(await lstat(folder)).isDirectory()) continue;
      stat = await lstat(file);
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw Error("无法读取地平线原始文件");
    }
    if (!stat.isFile() || stat.size > 128 * 1024 * 1024)
      throw Error("原始文件异常或大于128 MB");
    let rows;
    try {
      rows = JSON.parse(await readFile(file, "utf8"));
    } catch {
      throw Error("原始文件尚未写完或格式错误，请稍后重试。");
    }
    return rankRaw(rows,sections);
  }
  throw Error(
    "未找到这期的 raw_items.json，请检查地平线运行记录，未使用精选稿替代。",
  );
}
