import { photo } from "./photos.js";
export { loadLogo } from "./art.js";
import { logo, illustrate as artwork } from "./art.js";
const fonts = '"PingFang SC","Microsoft YaHei",sans-serif';
const pad = (n) => String(n).padStart(2, "0");
function lines(c, text, w) {
  const rows = [];
  for (const p of text.split("\n")) {
    let row = "";
    for (const ch of p) {
      if (c.measureText(row + ch).width > w && row) {
        let rest = "";
        if (/[。，、！？：；）”》％]/.test(ch) || /[（《“]$/.test(row))
          rest = Array.from(row).pop();
        else if (/[a-zA-Z0-9]/.test(ch))
          rest = row.match(/\b[a-zA-Z0-9]{1,20}$/)?.[0] || "";
        if (rest && row.length > rest.length) row = row.slice(0, -rest.length);
        else rest = "";
        rows.push(row.trim());
        row = rest;
      }
      row += ch;
    }
    rows.push(row.trim());
  }
  return rows;
}
const cleanBody = (story) =>
  story.body.replace(/^据\s*([^，。]{1,40}?)\s*报道[，,]/, (full, media) =>
    media.trim() === story.source?.trim() ? "据报道，" : full,
  );
export function draw(canvas, draft, cfg, index) {
  canvas.width = 1080;
  canvas.height = 1440;
  const c = canvas.getContext("2d");
  const list = draft.items.filter((x) => x.selected);
  const story = list[index - 1];
  if (!story && draft.coverTheme) cfg = { ...cfg, theme: draft.coverTheme };
  function illustrate(c, item, y, h, ...args) {
    const ref = story ? story.photo : draft.coverPhoto || item.photo;
    if (ref) photo(c, ref, y, h);
    else artwork(c, item, y, h, ...args);
  }
  const teal = cfg.theme === "teal",
    ink = "#0e1a32",
    accent = teal ? "#007462" : "#304cce",
    mint = teal ? "#d0ff9a" : "#91ffe6";
  const paper = "#f8f9fd";
  const issues = [];
  function box(x, y, w, h, color) {
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
  }
  const press = cfg.theme === "press",
    neon = cfg.theme === "neon";
  function font(s, b) {
    c.font =
      (b ? 650 : 400) +
      " " +
      s +
      "px " +
      (press && b ? '"Songti SC","STSong",serif' : fonts);
    c.textBaseline = "top";
  }
  function label(text, x, y, s, color, b = false, w = 930) {
    font(s, b);
    c.fillStyle = color;
    c.fillText(text, x, y, w);
  }
  function paragraph(text, y, max, min, h, ratio, color, b, name) {
    for (let s = max; s >= min; s -= 2) {
      font(s, b);
      const rows = lines(c, text, 920);
      if (b && s > min && rows.length > 1 && rows.at(-1).length < 3) continue;
      if (rows.length * s * ratio <= h) {
        rows.forEach((row, i) =>
          label(row, 80, y + s * ratio * i, s, color, b),
        );
        return y + rows.length * s * ratio;
      }
    }
    issues.push(name + "过长，请精简");
    label(name + "过长，请精简后再导出", 80, y, 44, "#ed704a", true);
    return y + 90;
  }
  const brand = cfg.brand || "科技早报",
    account = cfg.account || "AI-小字报";
  const stamp = draft.date.replaceAll("-", " / ");
  if (press || neon) {
    const fg = press ? "#231b15" : "#f4f6ef",
      pop = press ? "#be291c" : "#bcff38",
      bg = press ? "#fbf3df" : "#0c0f12";
    const page = pad(index) + " / " + pad(list.length);
    const title = draft.coverTitle || draft.title;
    box(0, 0, 1080, 1440, bg);
    if (press) {
      box(80, 40, 920, 7, fg);
      box(80, 55, 920, 2, fg);
      logo(c, 80, 72, 108);
      label(account, 204, 98, 50, fg, true, 447);
      label(stamp, 695, 110, 31, fg, false, 300);
      box(80, 197, 920, 3, fg);
      if (!story) {
        label(brand, 74, 226, 154, pop, true, 920);
        box(80, 418, 920, 4, fg);
        label("每 日 科 技  ·  速 读", 80, 445, 34, fg, true, 600);
        label(pad(list.length) + " 条精选", 817, 445, 34, pop, true, 180);
        if (list[0]) illustrate(c, list[0], 515, 420, false, cfg.theme);
        paragraph(title, 992, 100, 60, 316, 1.22, fg, true, "封面标题");
      } else {
        label(brand, 80, 223, 34, pop, true, 660);
        label(page, 860, 223, 32, fg, true, 140);
        const bottom = paragraph(
          story.title,
          299,
          62,
          40,
          204,
          1.23,
          fg,
          true,
          "新闻标题",
        );
        illustrate(c, story, bottom + 17, 302, false, cfg.theme);
        paragraph(
          cleanBody(story),
          bottom + 354,
          44,
          32,
          1310 - bottom - 354,
          1.46,
          fg,
          false,
          "正文",
        );
      }
      box(80, 1330, 920, 3, fg);
      box(80, 1340, 920, 6, fg);
      label("每 日 精 选", 80, 1362, 22, fg);
      box(930, 1362, 70, 20, pop);
    } else {
      logo(c, 80, 53, 106);
      label(account, 209, 82, 42, fg, true, 485);
      label(
        story ? page : stamp,
        story ? 846 : 690,
        87,
        32,
        pop,
        true,
        story ? 154 : 310,
      );
      box(80, 192, 920, 2, "#515958");
      if (!story) {
        label(brand, 70, 239, 138, pop, true, 930);
        paragraph(title, 465, 86, 56, 282, 1.22, fg, true, "封面标题");
        c.save();
        c.translate(-94, 0);
        c.scale(1.175, 1);
        if (list[0]) illustrate(c, list[0], 775, 442, false, cfg.theme);
        c.restore();
        label("科技日报", 80, 1289, 36, fg, true);
        label(pad(list.length) + " 条精选  ↗", 745, 1287, 38, pop, true, 255);
      } else {
        illustrate(c, story, 224, 310, false, cfg.theme);
        box(80, 568, 23, 58, pop);
        label(brand, 124, 578, 36, pop, true, 495);
        label(stamp, 705, 579, 30, "#adb8b9", false, 295);
        const bottom = paragraph(
          story.title,
          653,
          56,
          38,
          192,
          1.22,
          fg,
          true,
          "新闻标题",
        );
        paragraph(
          cleanBody(story),
          bottom + 23,
          42,
          30,
          1334 - bottom - 23,
          1.45,
          "#dce4e7",
          false,
          "正文",
        );
      }
      for (let i = 0; i < 46; i++)
        box(
          80 + i * 20,
          1368,
          14,
          17,
          i < Math.round((46 * index) / list.length) || !story
            ? pop
            : "#33403a",
        );
    }
    return issues;
  }
  if (!story) {
    const bg = c.createLinearGradient(0, 0, 800, 1440);
    bg.addColorStop(0, "#09142e");
    bg.addColorStop(0.53, teal ? "#003e47" : "#172661");
    bg.addColorStop(1, teal ? "#006961" : "#4d3aba");
    box(0, 0, 1080, 1440, bg);
    logo(c, 80, 20, 128);
    label(account, 231, 65, 44, "#fff", true, 450);
    if (list.length) illustrate(c, list[0], 826, 395, teal);
    label(stamp, 680, 82, 32, "white", false, 330);
    box(80, 161, 920, 2, "#ffffff55");
    label(brand, 72, 250, 136, "#fff", true);
    box(82, 473, 66, 9, mint);
    paragraph(
      draft.coverTitle || draft.title,
      530,
      80,
      48,
      275,
      1.34,
      "#fff",
      true,
      "标题",
    );
    label("科技日报", 80, 1300, 32, "#fff", true, 590);
    label(pad(list.length) + " 条精选   →", 740, 1300, 36, mint, true, 260);
  } else {
    box(0, 0, 1080, 1440, paper);
    box(0, 0, 1080, 16, accent);
    logo(c, 80, 31, 122);
    label(account, 225, 72, 41, ink, true, 500);
    label(
      pad(index) + "  /  " + pad(list.length),
      806,
      73,
      36,
      accent,
      true,
      190,
    );
    illustrate(c, story, 172, 342, teal);
    const bottom = paragraph(
      story.title,
      560,
      58,
      42,
      220,
      1.25,
      ink,
      true,
      "新闻标题",
    );
    box(80, bottom + 15, 76, 6, accent);
    paragraph(
      cleanBody(story),
      bottom + 59,
      44,
      32,
      1290 - bottom - 59,
      1.5,
      "#26334a",
      false,
      "正文",
    );
    box(80, 1310, 920, 2, "#ccd3e2");
    label(brand, 80, 1343, 32, accent, true, 530);
    label(stamp, 693, 1345, 30, "#58647c", false, 310);
  }
  return issues;
}
export function render(draft, cfg) {
  if (
    !(draft.coverTitle || draft.title)?.trim() ||
    (draft.coverTitle || draft.title).length > 22
  )
    throw Error("封面标题须为1–22字");
  const canvas = document.createElement("canvas");
  const count = draft.items.filter((x) => x.selected).length;
  if (!count || count > 19) throw Error("请选择 1 至 19 条新闻");
  return Array.from({ length: count + 1 }, (_, i) => {
    const errors = draw(canvas, draft, cfg, i);
    if (errors.length) throw Error("第 " + (i + 1) + " 张" + errors.join("、"));
    return canvas.toDataURL("image/jpeg", 0.94).split(",")[1];
  });
}
