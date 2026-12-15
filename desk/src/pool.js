import { readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { bundledEngine } from "../../lib/settings.js";
import { homedir } from "node:os";
import { topics, prefix } from "../../lib/topics.js";
import { rank, choose, review } from "./ranking.js";
import { articleText } from "./article.js";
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
  const ai =
    /\bAI\b|人工智能|智能体|大模型|生成式|GPT|DeepSeek|Claude|Gemini|OpenAI|豆包|通义|千问|MiniMax|Qwen|Anthropic|无人驾驶|自动驾驶|机器人|\bLLM|agent[s]?\b|FSD/i;
  const section =
    topics.find(([name]) => meta.feed_name === prefix + name)?.[0] ||
    topics.find(([, q, re]) => re.test(headline))?.[0] ||
    topics.find(([name]) => name === meta.category)?.[0];
  const publisher =
    (/news[.]google[.]com/.test(row.url || "") &&
      headline.match(/ - ([^-]+)$/)?.[1]) ||
    meta.feed_name ||
    meta.channel ||
    meta.source_name ||
    row.source_type ||
    "未知";
  return {
    id: i + 1,
    section: section || (ai.test(headline) ? "人工智能" : "综合"),
    rawId: row.id,
    headline,
    title: headline,
    source: meta.feed_name || meta.source_name || row.source_type || "Horizon",
    url: canonical(row.url),
    original: original || headline,
    body: body || headline,
    publisher,
    publishedAt: row.published_at || null,
    comments: Math.max(
      0,
      Number(meta.descendants) || 0,
      Number(meta.comment_count) || 0,
    ),
    thin,
    selected: false,
  };
}
export function rankRaw(rows, sections = [], options = {}) {
  if (!Array.isArray(rows) || !rows.length)
    throw Error("本期原始新闻为空，请先运行地平线抓取。");
  const all = rows
    .map((r, i) => candidate(r || {}, i))
    .filter((x) => x.headline);
  const countsByType = Object.fromEntries(
    ["人工智能", ...topics.map(([name]) => name), "综合"].map((n) => [n, 0]),
  );
  for (const x of all)
    if (!x.thin) countsByType[x.section] = (countsByType[x.section] || 0) + 1;
  const items = rank(all, sections, options);
  if (!items.length) throw Error("本期没有可用正文，已保留原稿。");
  return { countsByType, total: rows.length, items: choose(items) };
}
export async function selectPool(rows, sections, options) {
  const { ctx, config, history, now, fetchText = articleText } = options;
  let pool = rankRaw(rows, sections, options);
  const targets = pool.items
    .filter(
      (x) =>
        x.thin &&
        !x.repeat &&
        x.breakdown.时效 > 0 &&
        x.url.startsWith("https://") &&
        !x.reasons.includes("汇总稿"),
    )
    .slice(0, 6);
  const enriched = rows.slice();
  await Promise.allSettled(
    targets.map(async (x) => {
      const body = await fetchText(x.url);
      const row = { ...rows[x.id - 1], content: body };
      if (!candidate(row, x.id - 1).thin) enriched[x.id - 1] = row;
    }),
  );
  if (targets.length) {
    pool = rankRaw(enriched, sections, options);
    for (const x of pool.items)
      if (enriched[x.id - 1] !== rows[x.id - 1]) x.reasons.push("已补抓");
  }
  if (!pool.items.some((x) => !x.thin))
    throw Error("本期没有可用正文，已保留原稿。");
  return review(pool, ctx, config, history, now);
}
const expand = (s) => s.replace(/^~(?=\/|$)/, homedir());
export async function readPool(home, runId, sections, options) {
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
    return options
      ? selectPool(rows, sections || [], options)
      : rankRaw(rows, sections);
  }
  throw Error(
    "未找到这期的 raw_items.json，请检查地平线运行记录，未使用精选稿替代。",
  );
}
