const cache = new Map();
export async function preload(d, api) {
  for (const ref of [d.coverPhoto, ...d.items.map((x) => x.photo)]) {
    if (ref && !cache.has(ref.key)) {
      const { base64 } = await api("asset", { key: ref.key });
      const bytes = Uint8Array.from(atob(base64), (x) => x.charCodeAt(0));
      cache.set(
        ref.key,
        await createImageBitmap(new Blob([bytes], { type: "image/jpeg" })),
      );
    }
  }
}
export async function importPhoto(file, api) {
  if (
    !file ||
    !/^image\/(png|jpeg|webp)$/.test(file.type) ||
    file.size > 12 * 1024 * 1024
  )
    throw Error("请选择 12 MB 内的 JPG、PNG 或 WebP 图片");
  const img = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  const ratio = Math.min(1, 1600 / Math.max(img.width, img.height));
  canvas.width = Math.max(1, Math.round(img.width * ratio));
  canvas.height = Math.max(1, Math.round(img.height * ratio));
  const c = canvas.getContext("2d");
  c.fillStyle = "#fff";
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.drawImage(img, 0, 0, canvas.width, canvas.height);
  img.close();
  const base64 = canvas.toDataURL("image/jpeg", 0.9).split(",")[1];
  const { key } = await api("asset", { base64 });
  const ref = { key, zoom: 1, x: 50, y: 50 };
  await preload({ coverPhoto: ref, items: [] }, api);
  return ref;
}
export function photo(c, ref, y, h) {
  const img = cache.get(ref.key);
  if (!img) throw Error("配图尚未加载，请重新选择图片");
  const scale = Math.max(920 / img.width, h / img.height) * ref.zoom;
  const w = 920 / scale,
    height = h / scale;
  c.drawImage(
    img,
    ((img.width - w) * ref.x) / 100,
    ((img.height - height) * ref.y) / 100,
    w,
    height,
    80,
    y,
    920,
    h,
  );
}
