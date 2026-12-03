import { rpc } from "./bridge.mjs";
import { selectedLines } from "./ocr-region.mjs";
import { joinOcrWords } from "./ocr-text.mjs";

// Windows OCR anchors use the page's upright coordinates. The PDF.js canvas
// includes user rotation, so rotate the crop back for reading in the editor.
function preview(canvas, rotation, region) {
  if (!canvas?.width || !canvas.height) return null;
  const sideways = rotation % 180 !== 0;
  const width = sideways ? canvas.height : canvas.width, height = sideways ? canvas.width : canvas.height;
  const margin = region.height * height * .12;
  const x = Math.max(0, region.x * width - margin), y = Math.max(0, region.y * height - margin);
  const w = Math.min(width-x,(region.x+region.width)*width+margin-x);
  const h = Math.min(height-y,(region.y+region.height)*height+margin-y);
  if (w < 1 || h < 1) return null;
  const output = document.createElement("canvas");
  const scale = Math.min(1, 1350 / w, 160 / h);
  output.width = Math.max(1,Math.round(w*scale)); output.height = Math.max(1,Math.round(h*scale));
  output.className = "correctionPreview"; output.setAttribute("aria-label","对应的扫描原文");
  const ctx = output.getContext("2d");
  ctx.scale(scale, scale); ctx.translate(-x,-y);
  if (rotation === 90) ctx.transform(0,-1,1,0,0,height);
  else if (rotation === 180) ctx.transform(-1,0,0,-1,width,height);
  else if (rotation === 270) ctx.transform(0,1,-1,0,width,0);
  ctx.drawImage(canvas,0,0);
  return output;
}

export function initCorrectionEditor({ isCurrent, onSaved, getPageImage }) {
  const el = id => document.getElementById(id);
  const dialog = el("ocrCorrection"), form = el("ocrCorrectionForm"), fields = el("correctionRows");
  const status = el("correctionStatus"), save = el("saveOcrCorrection"), retry = el("retryOcrSelection");
  let session = null, busy = false;
  function active(s) { return session === s && dialog.open && isCurrent(s); }
  function inputs() { return [...fields.querySelectorAll("input")]; }
  function update() {
    for (const input of inputs()) input.disabled = busy;
    save.disabled = busy || !inputs().some((e,i) => e.value.trim() !== session.rows[i].text);
    retry.disabled = busy;
  }
  function open(context, draft) {
    if (!context || !isCurrent(context)) return;
    session = context;
    fields.replaceChildren();
    const image = getPageImage(context.page);
    context.rows.forEach(({text,region}, i) => {
      const label = document.createElement("label"), input = document.createElement("input");
      label.textContent = context.rows.length > 1 ? "第 " + (i+1) + " 行" : "所选文字";
      const crop = image && preview(image.canvas,image.rotation,region);
      if (crop) label.append(crop);
      input.type = "text"; input.value = draft?.[i] ?? text; input.maxLength = 4000; input.spellcheck = false;
      label.append(input); fields.append(label);
    });
    status.textContent = ""; busy = false; update();
    dialog.showModal(); inputs()[0]?.focus();
  }
  form.addEventListener("input", update);
  el("closeOcrCorrection").onclick = () => dialog.close();
  dialog.addEventListener("close", () => { session = null; });
  retry.onclick = async () => {
    const s = session;
    if (!s || busy) return;
    busy = true; update(); status.textContent = "正在重新识别所选文字…";
    try {
      // Limit each fresh recognition to its own row, including on multi-column pages.
      const values = [];
      for (const row of s.rows) {
        const result = await rpc("ocr/region", { fingerprint:s.fingerprint, page:s.page, language:s.language,
          region:row.region, force:true });
        if (!active(s)) return;
        values.push(selectedLines(result, row.region).map(joinOcrWords).join(" ").trim());
      }
      let filled = 0;
      for (const [i, input] of inputs().entries()) {
        if (values[i]) { input.value = values[i]; filled++; }
      }
      status.textContent = filled ? "已填入重新识别的文字，请核对后保存。" : "未识别出文字，可以手动填写。";
    } catch (e) { if (active(s)) status.textContent = e.message; }
    finally { if (active(s)) { busy = false; update(); } }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const s = session;
    if (!s || busy || !isCurrent(s)) return;
    const rows = inputs().map((input,i) => ({ region:s.rows[i].region, text:input.value.trim() }));
    const edits = rows.filter((r,i) => r.text !== s.rows[i].text);
    if (!edits.length) return;
    busy = true; update(); status.textContent = "正在保存并更新本页文字…";
    try {
      const page = await rpc("ocr/correct", { fingerprint:s.fingerprint, page:s.page, language:s.language,
        expectedRevision:s.revision, edits });
      const visible = active(s);
      if (visible) dialog.close();
      onSaved(s, page, rows, visible);
    } catch (e) { if (active(s)) status.textContent = e.message; }
    finally { if (active(s)) { busy = false; update(); } }
  };
  return { open, close() { if (dialog.open) dialog.close(); } };
}
