import { rpc } from "./bridge.mjs";

const maxWidth = 280, maxHeight = 380;
function canvasFor(width, height) {
  if (!(width > 0 && height > 0)) throw new Error("封面尺寸不可用");
  const scale = Math.min(maxWidth / width, maxHeight / height, 1);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  return canvas;
}
export async function pdfCover(doc, signal) {
  const page = await doc.getPage(1);
  signal.throwIfAborted();
  const original = page.getViewport({ scale: 1 });
  const canvas = canvasFor(original.width, original.height);
  const viewport = page.getViewport({ scale: canvas.width / original.width });
  const render = page.render({ canvas, viewport, background: "#fff" });
  const cancel = () => render.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try { await render.promise; return canvas; }
  finally { signal.removeEventListener("abort", cancel); }
}
export async function ebookCover(reader, signal) {
  const blob = await reader.getCover();
  if (!blob) return null;
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    const canvas = canvasFor(image.naturalWidth, image.naturalHeight);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}
// A missing or damaged cover must not interrupt reading. The shelf always
// has a title-based cover to show while a thumbnail is unavailable.
export async function cacheCover(info, signal, make) {
  try {
    const canvas = await make();
    if (!canvas || signal.aborted) return;
    const base64 = canvas.toDataURL("image/jpeg", .78).split(",")[1];
    await rpc("book/cover", { fingerprint: info.fingerprint, base64 });
  } catch { /* An obsolete document or an unreadable cover uses the title design. */ }
}
