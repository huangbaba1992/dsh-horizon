import { readPool } from "./src/pool.js";
import { articlePhoto } from "./src/article.js";
import { createHash } from "node:crypto";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { translate, rewrite, humanize } from "./src/editor.js";
import { wechat, Notice } from "./src/wechat.js";
export const inject = ["webServer", "llm", "credentials"];
const ref = (id) => "WECHAT_DAILY_" + id.toUpperCase();
export function runtime(
  ctx,
  dir = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "wechat-daily"),
  wx = wechat(),
) {
  const file = join(dir, "state.json");
  let queue = Promise.resolve();
  async function run(action, b) {
    if (action === "translate") {
      try {
        return await translate(ctx, b);
      } catch (e) {
        throw new Notice(e.message);
      }
    }
    if (action === "humanize") {
      let skill;
      try {
        skill = await readFile(
          join(dir, "..", "skills", "humanizer-zh", "SKILL.md"),
          "utf8",
        );
      } catch {
        throw new Notice("未找到 DSH 的 humanizer-zh 技能，已保留原稿。");
      }
      try {
        return await humanize(ctx, b, skill);
      } catch (e) {
        throw new Notice(e.message);
      }
    }
    if (action === "rewrite") {
      try {
        return await rewrite(ctx, b);
      } catch (e) {
        throw new Notice(e.message);
      }
    }
    let state;
    try {
      state = JSON.parse(await readFile(file, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      state = { config: {}, assets: {}, log: [], drafts: {} };
    }
    if (action === "pool") {
      try {
        const sent = new Set(
          state.log.filter((x) => x.status === "已写入").map((x) => x.runId),
        );
        const history = Object.values(state.drafts)
          .reverse()
          .filter(
            (d) =>
              d.runId !== b.runId &&
              (d.polished || d.titles?.length || sent.has(d.runId)),
          )
          .flatMap((d) => d.items.filter((x) => x.selected));
        const options = b.countsOnly
          ? undefined
          : { ctx, history, config: state.config, now: Date.now() };
        return await readPool(join(dir, ".."), b.runId, b.sections, options);
      } catch (e) {
        throw new Notice(e.message);
      }
    }
    const save = async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
      await rename(file + ".tmp", file);
    };
    const secret = async () =>
      state.config.appid
        ? (await ctx.credentials.resolve(ref(state.config.appid)))?.value
        : "";
    if (action === "article") {
      const item = state.drafts[b.runId]?.items.find((x) => x.id === b.id);
      if (!item?.url) throw new Notice("没有原文链接");
      return articlePhoto(item.url);
    }
    if (action === "asset") {
      const folder = join(dir, "images");
      if (b.base64) {
        const buf = Buffer.from(b.base64, "base64");
        if (
          buf.length > 5 * 1024 * 1024 ||
          buf.length < 4 ||
          buf.readUInt16BE(0) !== 0xffd8
        )
          throw new Notice("无效图片");
        const key = createHash("sha256").update(buf).digest("hex");
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await writeFile(join(folder, key + ".jpg"), buf, { mode: 0o600 });
        return { key };
      }
      if (!/^[a-f0-9]{64}$/.test(b.key)) throw new Notice("无效图片编号");
      return {
        base64: (await readFile(join(folder, b.key + ".jpg"))).toString(
          "base64",
        ),
      };
    }
    if (action === "state")
      return {
        deskVersion: 4,
        config: state.config,
        configured: !!(await secret()),
        log: state.log,
        drafts: Object.values(state.drafts).sort(
          (a, b) => b.updated - a.updated,
        ),
      };
    if (action === "config") {
      const { appid, account, brand, theme, provider, model, voice } = b;
      if (appid && !/^wx[a-z0-9]{16}$/.test(appid))
        throw new Notice("请填写 wx 开头的 18 位 AppID");
      if (!!provider !== !!model)
        throw new Notice("服务商和模型 ID 需同时填写或同时留空");
      if (b.secret) {
        if (!appid) throw new Notice("请先填写 AppID");
        await ctx.credentials.set(ref(appid), b.secret);
      }
      state.config = { appid, account, brand, theme, provider, model, voice };
      await save();
      return { configured: !!(await secret()) };
    }
    if (action === "save" || action === "create") {
      if (action === "create" && state.drafts[b.runId]) return { exists: true };
      if (!/^[a-zA-Z0-9_-]{1,120}$/.test(b.runId) || !Array.isArray(b.items))
        throw new Notice("无效日报");
      const key = b.sections?.length
        ? b.runId + "|" + [...b.sections].sort().join("|")
        : b.runId;
      state.drafts[key] = { ...b, updated: Date.now() };
      await save();
      return {};
    }
    if (action === "resolve") {
      const entry = state.log.find((x) => x.id === b.id && x.pending);
      if (entry) {
        entry.pending = false;
        entry.status = "已核对未创建";
        await save();
      }
      return {};
    }
    if (action === "check") return wx.check(state.config.appid, await secret());
    if (action === "send") {
      if (b.appid !== state.config.appid)
        throw new Notice("账号配置变化，请刷新面板");
      return wx.send(b, await secret(), state, save);
    }
    throw new Notice("未知操作");
  }
  return (action, b) => {
    if (
      action === "pool" ||
      action === "translate" ||
      action === "rewrite" ||
      action === "humanize"
    )
      return run(action, b);
    const next = queue.then(() => run(action, b));
    queue = next.catch(() => {});
    return next;
  };
}
export function mount(ctx, execute) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "exact",
        path: "/api/dsh-horizon/desk",
        async handler(req, res) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          try {
            const host = req.headers.host;
            // Electron validates dsh-app://app, strips Origin and forwards its own session cookie.
            const desktop =
              req.headers.origin === undefined && !!req.headers.cookie;
            if (
              req.headers["x-wechat-daily"] !== "1" ||
              req.method !== "POST" ||
              (!desktop &&
                !["http://" + host, "https://" + host].includes(
                  req.headers.origin,
                )) ||
              !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
              req.headers["content-type"] !== "application/json" ||
              !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
                req.socket.remoteAddress,
              )
            ) {
              res.statusCode = 403;
              throw new Notice("仅支持本机同源 DSH 页面");
            }
            let size = 0;
            const parts = [];
            for await (const part of req) {
              size += part.length;
              if (size > 32 * 1024 * 1024) throw new Notice("请求过大");
              parts.push(part);
            }
            const { action, data } = JSON.parse(
              Buffer.concat(parts).toString(),
            );
            const result = await execute(action, data);
            res.end(JSON.stringify({ ok: true, ...result }));
          } catch (e) {
            res.statusCode = res.statusCode === 403 ? 403 : 400;
            res.end(
              JSON.stringify({
                ok: false,
                error:
                  e instanceof Notice
                    ? e.message
                    : "操作失败，请检查 DSH 凭据服务和本地存储。",
              }),
            );
          }
        },
      }),
    "wechat-daily: api",
  );
}
