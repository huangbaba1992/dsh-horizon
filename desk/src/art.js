import jpg from "./logo.jpg" with { type: "bytes" };
let original;
export async function loadLogo() {
  if (!original)
    original = await createImageBitmap(new Blob([jpg], { type: "image/jpeg" }));
}
export function logo(c, x, y, size) {
  if (!original) throw Error("公众号 Logo 尚未加载，请刷新面板");
  c.save();
  c.beginPath();
  c.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
  c.clip();
  c.imageSmoothingQuality = "high";
  c.drawImage(original, 42, 42, 1196, 1196, x, y, size, size);
  c.restore();
}
export function illustrate(c, story, y, h, teal, theme) {
  const topic = story.headline + " " + story.title;
  const motifs = [
    /黎曼|猜想/,
    /数学|证明|π/,
    /漏洞|安全|SSH|加密/i,
    /平板|电脑|手机|macOS/i,
    /代码|开发|编程|芯片|英伟达/,
    /胶片|相机|影像|视频/,
    /团队|智能体|协作/,
  ];
  let k = motifs.findIndex((re) => re.test(topic));
  if (k < 0) k = 7 + (story.id % 3);
  const palettes = [
    ["#1b1254", "#9046ca"],
    ["#082565", "#2664cf"],
    ["#002d3f", "#0d827e"],
    ["#26174c", "#ce5774"],
    ["#092b39", "#23805e"],
    ["#452043", "#cd643d"],
    ["#15205e", "#6255c4"],
  ];
  const press = theme === "press",
    neon = theme === "neon";
  const [base, end] = press
      ? ["#301812", "#cb3825"]
      : neon
        ? ["#0d1619", "#274739"]
        : palettes[teal ? 2 : k % 7],
    ice = press ? "#ffbc85" : neon ? "#c2ff41" : "#97ffe2",
    white = press ? "#fff3d7" : "#f9fcff",
    gold = "#ffd789";
  c.save();
  c.translate(80, y);
  c.beginPath();
  c.roundRect(0, 0, 920, h, press || neon ? 0 : 28);
  c.clip();
  const g = c.createLinearGradient(0, 0, 900, h);
  g.addColorStop(0, base);
  g.addColorStop(1, end);
  function rect(x, y, w, h, r, color) {
    c.fillStyle = color;
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fill();
  }
  function ring(x, y, a, b, angle, color, fill = false, width = 2) {
    c.beginPath();
    c.ellipse(x, y, a, b, angle, 0, Math.PI * 2);
    if (fill) {
      c.fillStyle = color;
      c.fill();
    } else {
      c.lineWidth = width;
      c.strokeStyle = color;
      c.stroke();
    }
  }
  function dot(x, y, r, color) {
    ring(x, y, r, r, 0, color, true);
  }
  function line(x, y, u, v, color, w = 2) {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(u, v);
    c.strokeStyle = color;
    c.lineWidth = w;
    c.stroke();
  }
  function text(t, x, y, s, col) {
    c.fillStyle = col;
    c.font = "bold " + s + "px Georgia,serif";
    c.textBaseline = "middle";
    c.textAlign = "center";
    c.fillText(t, x, y);
  }
  rect(0, 0, 920, h, 0, g);
  c.translate(460, h / 2);
  for (let x = -440; x <= 440; x += 24)
    for (let j = -180; j < 190; j += 24) dot(x, j, 1.5, "#ffffff34");
  for (let i = 0; i < 11; i++)
    ring(0, 0, 305 + i * 22, 85 + i * 10, -0.28, "#ffffff22");
  c.scale(h / 340, h / 340);
  for (const [x, j] of [
    [-345, -60],
    [237, 91],
    [335, -103],
    [-202, 105],
  ]) {
    line(x - 11, j, x + 11, j, white);
    line(x, j - 11, x, j + 11, white);
  }
  if (k === 0) {
    for (let i = 0; i < 42; i++) {
      c.beginPath();
      for (let x = -460; x <= 460; x += 4)
        c.lineTo(x, Math.sin(x / 53 + i * 0.09) * 88 + i - 22);
      c.strokeStyle = i % 5 ? "#ffffff60" : ice;
      c.stroke();
    }
    dot(0, 0, 124, base);
    text("ζ(s)", 0, 7, 110, white);
  } else if (k === 1) {
    for (let i = 0; i < 3; i++)
      ring(0, 0, 267, 72, (i - 1) * 0.45, ice, false, 3);
    dot(-80, 0, 100, white);
    dot(98, 6, 86, ice);
    text("π", -80, -4, 162, base);
    text("e", 97, -4, 147, base);
    dot(234, -111, 11, gold);
  } else if (k === 2) {
    for (let i = -2; i < 3; i++)
      for (const d of [-1, 1]) {
        line(0, 30 * i, d * 210, 30 * i, ice);
        line(d * 210, 30 * i, d * 294, 60 * i, ice);
        dot(d * 294, 60 * i, 7, ice);
      }
    c.fillStyle = ice;
    c.fill(new Path2D("M0 -140 L126 -94 Q128 79 0 144 Q-128 79 -126 -94 Z"));
    ring(0, -25, 38, 49, 0, base, false, 14);
    rect(-60, -23, 120, 87, 14, base);
    dot(0, 13, 11, ice);
    rect(-5, 14, 10, 26, 3, ice);
  } else if (k === 3) {
    c.rotate(-0.14);
    rect(-198, -125, 396, 257, 24, white);
    rect(-198, -131, 396, 257, 24, "#101426");
    rect(-185, -118, 370, 231, 16, end);
    dot(48, -32, 69, gold);
    for (let i = 0; i < 4; i++) {
      c.beginPath();
      c.moveTo(-185, 35 + i * 20);
      c.bezierCurveTo(-60, -139 + i * 50, 30, 140, 185, -66 + i * 42);
      c.lineTo(185, 105);
      c.lineTo(-185, 105);
      c.fillStyle = [ice, "#4190d5", "#5940ab", base][i];
      c.fill();
    }
  } else if (k === 4) {
    for (let j = -4; j <= 4; j++) {
      line(-300, j * 23, 300, j * 23, "#ffffff70", 4);
      dot(300, j * 23, 5, ice);
      dot(-300, j * 23, 5, ice);
    }
    for (let i = 2; i >= 0; i--)
      rect(
        -149 + i * 15,
        -126 + i * 12,
        285,
        235,
        25,
        [ice, "#45bf91", base][i],
      );
    text("</>", -6, 0, 121, base);
  } else if (k === 5) {
    c.rotate(-0.16);
    rect(-420, -76, 840, 152, 8, "#15162b");
    for (let i = -395; i < 400; i += 32)
      for (const j of [-65, 53]) rect(i, j, 16, 12, 2, white);
    for (let i = -3; i <= 3; i++) rect(i * 116 - 52, -44, 104, 88, 4, end);
    dot(0, 0, 143, base);
    dot(0, 0, 132, gold);
    dot(0, 0, 19, base);
    for (let i = 0; i < 5; i++) {
      c.rotate((Math.PI * 2) / 5);
      dot(0, -78, 38, base);
    }
  } else if (k === 6) {
    for (const x of [-227, 0, 227]) {
      line(x, 64, 0, -74, ice, 4);
      line(x, 64, 0, 64, ice, 4);
    }
    for (const [x, j] of [
      [-227, 64],
      [227, 64],
      [0, 64],
      [0, -74],
    ]) {
      rect(x - 64, j - 49, 128, 98, 36, j < 0 ? gold : ice);
      rect(x - 46, j - 29, 92, 58, 25, base);
      for (const d of [-18, 18]) rect(x + d - 5, j - 12, 10, 24, 5, white);
    }
  } else {
    const ball = c.createRadialGradient(-50, -70, 5, 8, 20, 155);
    ball.addColorStop(0, white);
    ball.addColorStop(0.4, ice);
    ball.addColorStop(1, base);
    dot(0, 0, 133, ball);
    for (let i = 0; i < 7; i++)
      ring(
        0,
        0,
        240 + i * 9,
        45 + i * 6,
        (k - 8) * 0.34 + i * 0.04,
        "#ffffffbb",
      );
    dot(-268, 6, 20, gold);
  }
  c.restore();
}
