import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { Notice } from "./wechat.js";
// Only fetch public HTTPS pages at the user's request. Pin each lookup, including redirects.
export function publicIP(ip) {
  return (
    !/^(0|10|127|224|169\.254|192\.(168|0|88)|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.(1[89]|51)|203\.0\.113)\./.test(
      ip,
    ) && Number(ip.split(".")[0]) < 224
  );
}
async function read(url, image, hops = 0) {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.port || u.username || u.password || hops > 3)
    throw Error();
  const { address } = await lookup(u.hostname, { family: 4 });
  if (!publicIP(address)) throw Error();
  const res = await new Promise((ok, fail) =>
    get(
      u,
      {
        family: 4,
        lookup: (_, opts, done) => done(null, address, 4),
        signal: AbortSignal.timeout(9000),
      },
      ok,
    ).on("error", fail),
  );
  if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
    res.destroy();
    return read(new URL(res.headers.location, u), image, hops + 1);
  }
  const type = res.headers["content-type"]?.split(";")[0];
  if (
    res.statusCode !== 200 ||
    !(image
      ? ["image/jpeg", "image/png", "image/webp"].includes(type)
      : type === "text/html")
  ) {
    res.destroy();
    throw Error();
  }
  const chunks = [];
  let size = 0;
  for await (const part of res) {
    size += part.length;
    if (size > (image ? 8 : 3) * 1024 * 1024) throw Error();
    chunks.push(part);
  }
  return { u, bytes: Buffer.concat(chunks), type };
}
export async function articlePhoto(url) {
  try {
    const { u, bytes } = await read(url, false);
    const tags = bytes.toString().match(/<meta\b[^>]*>/gi) || [];
    const tag = tags.find((t) =>
      /(?:property|name)=["'](?:og:image|twitter:image)["']/i.test(t),
    );
    const src = tag?.match(/content=["']([^"']+)["']/i)?.[1];
    if (!src) throw Error();
    const img = await read(new URL(src.replaceAll("&amp;", "&"), u), true);
    return { type: img.type, base64: img.bytes.toString("base64") };
  } catch {
    throw new Notice("无法提取公开题图，请从原文确认授权后手动上传。");
  }
}

// Reuse the public HTTPS resolver, redirect checks and size limits for text.
export async function articleText(url) {
  const { bytes } = await read(url, false);
  const html = bytes.toString("utf8");
  const main = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  const desc = (html.match(/<meta\b[^>]*>/gi) || [])
    .find((t) => /(name|property)=["'](?:og:)?description["']/i.test(t))
    ?.match(/content=["']([^"']+)["']/i)?.[1];
  const paragraphs = (main || "").match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || [];
  return paragraphs.length ? paragraphs.slice(0, 12).join("\n") : desc || "";
}
