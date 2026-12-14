import { messageIssue } from "./editor.js";
import { createHash } from "node:crypto";
const hash = (x) => createHash("sha256").update(x).digest("hex");
const hints = {
  40164: "请将本机访问微信的公网出口 IP 加入 IP 白名单",
  48001: "缺少接口权限，请检查公众号权限",
  40013: "AppID 错误",
  40125: "AppSecret 错误",
  40001: "凭据无效，请检查 AppSecret 后重试",
  40007: "素材失效，请重试上传",
  45009: "微信接口调用额度已用完",
  42001: "访问令牌已过期，请重新尝试",
};
export class Notice extends Error {}
export function wechat(request = fetch) {
  let cached;
  async function call(path, data, token) {
    const endpoint =
      "https://api.weixin.qq.com/cgi-bin/" +
      path +
      (token
        ? (path.includes("?") ? "&" : "?") +
          "access_token=" +
          encodeURIComponent(token)
        : "");
    const form = data instanceof FormData;
    let json;
    try {
      const response = await request(endpoint, {
        method: data ? "POST" : "GET",
        signal: AbortSignal.timeout(35000),
        redirect: "error",
        headers: form ? {} : { "Content-Type": "application/json" },
        body: form ? data : JSON.stringify(data),
      });
      if (!response.ok) throw Error();
      json = await response.json();
    } catch {
      throw new Notice("微信连接异常，请检查网络。");
    }
    if (json.errcode) {
      const code = Number(json.errcode);
      if ([40001, 42001, 40014].includes(code)) cached = null;
      const ip =
        code === 40164
          ? String(json.errmsg).match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0]
          : "";
      const err = new Notice(
        "微信 " +
          code +
          " · " +
          (hints[code] || "请按错误码检查公众号配置或内容") +
          (ip ? " · " + ip : ""),
      );
      err.code = code;
      throw err;
    }
    return json;
  }
  async function auth(appid, secret) {
    if (!appid || !secret)
      throw new Notice("请先在设置中保存 AppID 和 AppSecret。");
    const key = hash(appid + secret);
    if (cached?.key === key && cached.until > Date.now()) return cached.token;
    const { access_token: token, expires_in } = await call("stable_token", {
      grant_type: "client_credential",
      appid,
      secret,
      force_refresh: false,
    });
    if (!token) throw new Notice("微信未返回令牌");
    cached = { token, key, until: Date.now() + (expires_in - 300) * 1000 };
    return token;
  }
  return {
    async check(appid, secret) {
      cached = null;
      const token = await auth(appid, secret);
      await call("draft/count", undefined, token);
      await call("material/get_materialcount", undefined, token);
      return {
        message: "连接成功，草稿和素材查询可用。写入权限在首次提交时验证。",
      };
    },
    async send({ title, lead, images, runId, appid }, secret, state, save) {
      const issue = messageIssue(title, lead);
      if (issue) throw new Notice(issue);
      if (!Array.isArray(images) || images.length < 2 || images.length > 20)
        throw new Notice("请检查图片数量（2–20 张）");
      const buffers = images.map((x) => {
        const b = Buffer.from(x, "base64");
        if (b.length > 10 * 1024 * 1024 || b.readUInt16BE(0) !== 0xffd8)
          throw new Notice("需要 10 MB 以内的 JPEG 图片");
        return b;
      });
      const keys = buffers.map((b) => appid + "-" + hash(b));
      const id = hash(JSON.stringify([appid, title, lead, keys]));
      const existing = state.log.find((entry) => entry.id === id);
      if (existing?.media_id) return { ...existing, reused: true };
      if (existing?.pending)
        throw new Notice(
          "该草稿提交结果未知，请先在微信后台核对，避免重复写入。",
        );
      const token = await auth(appid, secret);
      const entry = existing || { id, appid, runId, title };
      if (!existing) state.log.unshift(entry);
      Object.assign(entry, { time: Date.now(), status: "上传中" });
      await save();
      const list = [];
      try {
        for (const [i, key] of keys.entries()) {
          if (!state.assets[key]) {
            const form = new FormData();
            form.append(
              "media",
              new Blob([buffers[i]], { type: "image/jpeg" }),
              "page-" + i + ".jpg",
            );
            const result = await call(
              "material/add_material?type=image",
              form,
              token,
            );
            if (!result.media_id) throw new Notice("微信未返回图片素材编号");
            state.assets[key] = result.media_id;
            await save();
          }
          list.push({ image_media_id: state.assets[key] });
        }
        entry.pending = true;
        entry.status = "待核对";
        await save();
        const result = await call(
          "draft/add",
          {
            articles: [
              {
                article_type: "newspic",
                title,
                content: lead,
                image_info: { image_list: list },
              },
            ],
          },
          token,
        );
        if (!result.media_id) throw new Notice("未收到草稿编号");
        Object.assign(entry, {
          media_id: result.media_id,
          status: "已写入",
          pending: false,
        });
        await save();
        return entry;
      } catch (error) {
        if (error.code === 40007)
          for (const key of keys) delete state.assets[key];
        if (error instanceof Notice && error.code) entry.pending = false;
        if (!entry.pending && !entry.media_id) entry.status = "失败";
        await save();
        if (entry.pending)
          throw new Notice("提交结果未知，请到公众号后台核对后再操作。");
        throw error;
      }
    },
  };
}
