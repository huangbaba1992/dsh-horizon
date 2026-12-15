import test from "node:test";
import assert from "node:assert/strict";
import { rankRaw, selectPool } from "../desk/src/pool.js";
const now = Date.parse("2026-12-15T05:00Z");
const content =
  "手机用户可以在桌面使用此项功能，部分用户需要订阅，具体开放范围仍以官方消息为准。";
const row = (title, h = 1) => ({
  title,
  content,
  published_at: new Date(now - h * 3600000).toISOString(),
});
const config = { provider: "test", model: "mock" };
const options = { now, history: [], config, ctx: {} };
test("重磅优先、上海时间、过期与未来时间、往期和汇总稿排除", () => {
  const rows = [
    row("最新免费工具上手实测"),
    row("OpenAI 正式发布语音助手", 15),
    row("Claude 发布旧产品", 25),
    row("Gemini 上线功能", -3),
    row("苹果发布智能工具"),
    row("大模型日报"),
  ];
  const p = rankRaw(rows, [], { now, history: [{ headline: rows[4].title }] });
  assert.equal(p.items[0].id, 2);
  assert.equal(p.items[0].breakdown.时效, 8);
  assert.deepEqual(
    p.items.filter((x) => x.selected).map((x) => x.id),
    [2, 1],
  );
  for (const x of p.items) assert.ok(x.score <= 100 && x.score >= 0);
});
test("同一事件多源计数，中文优先、不重复，版本区分", () => {
  const a = row("OpenAI 发布语音助手 2.0"),
    b = { ...a, metadata: { feed_name: "第二家" } };
  const p = rankRaw([a, b, b, row("OpenAI 发布语音助手 3.0")], [], { now });
  assert.equal(p.items.length, 2);
  assert.equal(p.items[0].reports, 2);
});
test("补抓不改原始记录，模型失败时回退", async () => {
  const r = {
    ...row("Claude 更新桌面版"),
    url: "https://example.org/story",
    content: "",
  };
  const p = await selectPool([r], [], {
    ...options,
    fetchText: async () => content,
  });
  assert.equal(r.content, "");
  assert.ok(p.items[0].reasons.includes("已补抓"));
  assert.ok(p.items[0].selected);
  assert.match(p.selectionMode, /本地评分/);
});
test("模型换入第八条时仍勾选七条，保留全部候选，错误编号回退", async () => {
  const rows = [
    "旅行",
    "烘焙",
    "跑步",
    "收纳",
    "编织",
    "家具",
    "花艺",
    "化妆",
  ].map((t) => row(t));
  for (const last of [8, 99, 2]) {
    const ctx = {
      llm: {
        async *stream() {
          yield {
            type: "text-delta",
            index: 0,
            text: JSON.stringify({
              picks: [2, 3, 4, 5, 6, 7, last].map((id) => ({
                id,
                reason: "读者关心",
              })),
            }),
          };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    };
    const p = await selectPool(rows, [], { ...options, ctx });
    assert.equal(new Set(p.items.map((x) => x.id)).size, 8);
    assert.deepEqual(
      p.items.filter((x) => x.selected).map((x) => x.id),
      last === 8 ? [2, 3, 4, 5, 6, 7, 8] : [1, 2, 3, 4, 5, 6, 7],
    );
  }
});
