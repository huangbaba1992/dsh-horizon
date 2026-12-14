import { countCopy, messageIssue } from "./editor.js";
const normalized = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
export function pick(items, limit = 7) {
  const seen = new Set(),
    ids = new Set();
  const score = (x) =>
    Number(x.score || 0) +
    Number(/发布|开源|免费|实测|突破|争议|降价|首次/.test(x.headline)) +
    Number(/\d+%|用户|成本|效率|普通人/.test(x.original)) -
    Number(/未经证实|无法核实/.test(x.original));
  const ranked = [...items].sort((a, b) => score(b) - score(a));
  for (const x of ranked) {
    const key = normalized(x.headline);
    if (!x.original.trim() || seen.has(key) || (x.url && seen.has(x.url)))
      continue;
    ids.add(x.id);
    seen.add(key);
    if (x.url) seen.add(x.url);
    if (ids.size === limit) break;
  }
  return ranked.map((x) => ({ ...x, selected: ids.has(x.id) }));
}
export function audit(d) {
  const issues = [],
    items = d.items.filter((x) => x.selected);
  const error = messageIssue(d.title, d.lead);
  if (error) issues.push(error);
  if (!d.coverTitle?.trim() || d.coverTitle.length > 22)
    issues.push("封面标题需为 1–22 字");
  if (items.length < 1 || items.length > 19) issues.push("请选择 1–19 条新闻");
  const seen = new Set();
  for (const [i, x] of items.entries()) {
    const key = normalized(x.title);
    if (!key || !x.body.trim())
      issues.push("第 " + (i + 1) + " 条缺少标题或正文");
    if (
      seen.has(key) ||
      seen.has(normalized(x.body)) ||
      (x.url && seen.has(x.url))
    )
      issues.push("第 " + (i + 1) + " 条与前文重复");
    seen.add(key);
    seen.add(normalized(x.body));
    if (x.url) seen.add(x.url);
  }
  return issues;
}
export function reminders(d) {
  const result = [];
  if (!d.polished) result.push("正文尚未经过 humanizer-zh");
  if (countCopy(d.lead) > 650) result.push("正文偏长，建议精简至 650 字以内");
  const paragraphs = d.lead.split(/\n+/).map(normalized).filter(Boolean);
  if (new Set(paragraphs).size !== paragraphs.length)
    result.push("正文中有重复段落");
  const all = [
    d.title,
    d.coverTitle,
    d.lead,
    ...d.items.filter((x) => x.selected).flatMap((x) => [x.title, x.body]),
  ].join("\n");
  const suspects = all.match(
    /的的|了了|是是|在在|截止目前|帐户|登陆网站|[，。]{2,}|undefined|待补充|\[占位[^\]]*\]/g,
  );
  if (suspects)
    result.push("请核对疑似错字或占位符：" + [...new Set(suspects)].join("、"));
  if (d.items.some((x) => x.selected && x.needsReview))
    result.push("有新闻需核对原文限定语");
  if (d.stale) result.push("选稿或卡片有变动，请核对正文是否同步");
  return result;
}
export function checkpoint(d) {
  const { versions, metrics, previousLead, ...copy } = d;
  return { ...copy, savedAt: Date.now() };
}
