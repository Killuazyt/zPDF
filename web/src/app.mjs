import { getDocument, GlobalWorkerOptions, AnnotationMode, PasswordResponses } from "./vendor/pdf.min.mjs";
import { PDFViewer, EventBus } from "./vendor/pdf_viewer.mjs";
import { initSettings, settings, showSettings } from "./settings.mjs";
import { endpoint, rpc, onDocument, onError } from "./bridge.mjs";
import { bookSource } from "./book.mjs";

const el = id => document.getElementById(id);
const scroll = el("scroll");
const bus = new EventBus();
const vendor = new URL("./vendor/", import.meta.url);
GlobalWorkerOptions.workerSrc = new URL("pdf.worker.min.mjs", vendor).href;
const viewer = new PDFViewer({
  container: scroll, viewer: el("viewer"), eventBus: bus,
  annotationMode: AnnotationMode.DISABLE, removePageBorders: true,
  enableAutoLinking: false, enableSelectionRendering: false,
  enableDetailCanvas: false, maxCanvasPixels: 8_388_608,
});
let book, loadingTask, bookVersion = 0, regionMode = false;
let ocrCache = new Map(), ocrRequests = new Map(), autoAttempted = new Set();
let forcedOcr = new Set();
let pageTimer, regionDrag, pendingTranslate, translationVersion = 0;
let regionVersion = 0, translated = "", savedPosition, selectionAnchor;
const quality = new Map();
const measure = document.createElement("canvas").getContext("2d");
const current = () => viewer.currentPageNumber;
const pageView = page => viewer.getPageView(page - 1);
const say = message => { el("status").textContent = message; };
const failure = err => err?.message || String(err);
const clamp = (x, low, high) => Math.max(low, Math.min(high, x));
const ocrKey = page => page + "/" + settings.ocrLanguage;

function readPosition() {
  try { return JSON.parse(localStorage.getItem("position/" + book.fingerprint)); }
  catch { return null; }
}
let lastPosition = "";
let restoreObserver;
function endRestore() {
  restoreObserver?.disconnect();
  restoreObserver = null;
}
for (const event of ["pointerdown", "wheel", "keydown"]) {
  window.addEventListener(event, endRestore, { capture: true, passive: true });
}
bus.on("updateviewarea", ({ location }) => {
  if (!book || savedPosition || restoreObserver || !viewer.currentScaleValue) return;
  // PDF coordinates survive relayout, window resizing and changes in display DPI.
  const value = JSON.stringify({
    page: location.pageNumber, left: location.left, top: location.top,
    rotation: location.rotation, zoom: viewer.currentScaleValue,
  });
  if (value === lastPosition) return;
  try {
    localStorage.setItem("position/" + book.fingerprint, value);
    lastPosition = value;
  } catch { /* Reading works when local storage is unavailable. */ }
});
function closeCard() {
  translationVersion++;
  clearTimeout(pendingTranslate);
  translated = "";
  el("card").hidden = true;
  selectionAnchor = null;
}
function normalizeText(text) {
  return text.replace(/\u00ad/g, "").replace(/([A-Za-z])-[ \t]*\r?\n[ \t]*(?=[a-z])/g, "$1")
    .replace(/([\p{Script=Han}，。；：、！？])[ \t]*\r?\n[ \t]*(?=[\p{Script=Han}])/gu, "$1")
    .replace(/[ \t]*\r?\n[ \t]*/g, " ").replace(/[ \t]+/g, " ").trim();
}
function positionCard() {
  if (!selectionAnchor) return;
  const card = el("card"), rect = selectionAnchor;
  const left = clamp(rect.left, 10, innerWidth - card.offsetWidth - 10);
  const top = rect.bottom + 9 + card.offsetHeight < innerHeight
    ? rect.bottom + 9 : clamp(rect.top - card.offsetHeight - 9, 10, innerHeight - card.offsetHeight - 10);
  card.style.left = left + "px";
  card.style.top = top + "px";
}
function drawCard(text, rect, review = false) {
  const value = normalizeText(text);
  if (!value) return;
  closeCard();
  const card = el("card");
  el("result").textContent = "";
  el("source").value = value;
  el("copy").disabled = true;
  card.classList.toggle("compact", !review && !autoTranslationEnabled());
  card.hidden = false;
  selectionAnchor = rect;
  positionCard();
  scheduleTranslation();
}
const autoTranslationEnabled = () => settings.auto && settings.canTranslate;
function scheduleTranslation() {
  clearTimeout(pendingTranslate);
  if (autoTranslationEnabled()) pendingTranslate = setTimeout(() => {
    if (autoTranslationEnabled()) translate();
  }, 480);
}
async function translate() {
  clearTimeout(pendingTranslate);
  const text = el("source").value.trim();
  if (!text) return;
  const version = ++translationVersion;
  el("card").classList.remove("compact");
  el("result").textContent = "翻译中…";
  positionCard();
  translated = "";
  el("copy").disabled = true;
  try {
    const answer = await rpc("translate", { text, target: settings.target });
    if (version !== translationVersion) return;
    translated = answer.text;
    el("result").textContent = translated;
    el("copy").disabled = !translated;
  } catch (err) {
    if (version === translationVersion) el("result").textContent = failure(err);
  }
  if (!el("card").hidden) positionCard();
}
el("source").oninput = () => {
  translationVersion++;
  clearTimeout(pendingTranslate);
  el("result").textContent = translated = "";
  el("copy").disabled = true;
  if (el("source").value.trim()) scheduleTranslation();
};
el("translate").onclick = translate;
el("copy").onclick = async () => {
  try { await navigator.clipboard.writeText(translated); say("已复制译文"); }
  catch { say("无法访问剪贴板，请选中译文后复制。"); }
};
el("cardConfig").onclick = showSettings;
el("closeCard").onclick = closeCard;
el("settingsBtn").onclick = showSettings;
el("openMain").onclick = el("openTop").onclick = () => rpc("open").catch(err => say(failure(err)));

function activeSelection() {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!el("viewer").contains(range.startContainer) || !el("viewer").contains(range.endContainer)) return;
  const rects = range.getClientRects();
  const rect = Array.from(rects).reverse().find(r => r.width > 0 && r.top < innerHeight && r.bottom > 0);
  if (rect) drawCard(selection.toString(), rect);
}
scroll.addEventListener("pointerup", () => { if (!regionMode) setTimeout(activeSelection, 0); });
scroll.addEventListener("keyup", e => { if (e.shiftKey) activeSelection(); });
scroll.addEventListener("pointerdown", () => { closeCard(); regionVersion++; });
scroll.addEventListener("scroll", () => { if (!el("card").hidden) closeCard(); }, { passive: true });

async function openBook(info) {
  if (viewer.pagesCount) viewer.update();
  endRestore();
  const version = ++bookVersion;
  closeCard(); setRegion(false); clearTimeout(pageTimer);
  const previous = loadingTask;
  loadingTask = null;
  viewer.setDocument(null);
  if (previous) previous.destroy().catch(() => {});
  ocrCache = new Map(); ocrRequests = new Map(); autoAttempted = new Set(); forcedOcr = new Set(); quality.clear();
  book = info;
  lastPosition = "";
  savedPosition = readPosition();
  el("docTitle").textContent = info.name;
  el("docTitle").title = info.name;
  document.title = info.name + " · zPDF";
  el("empty").hidden = true; el("toolbar").hidden = true; scroll.hidden = false;
  say("正在打开 " + info.name + "…");
  let task, readFailed = false;
  function showFailure(err) {
    if (version !== bookVersion) return;
    el("empty").hidden = false; el("toolbar").hidden = true; scroll.hidden = true;
    say("打开失败：" + failure(err));
  }
  try {
    const source = await bookSource(info, err => {
      if (version !== bookVersion) return;
      readFailed = true;
      viewer.setDocument(null);
      task?.destroy().catch(() => {});
      showFailure(err);
    });
    if (version !== bookVersion) return;
    task = loadingTask = getDocument({
      ...source, cMapUrl: new URL("cmaps/", vendor).href, cMapPacked: true,
      standardFontDataUrl: new URL("standard_fonts/", vendor).href,
      wasmUrl: new URL("wasm/", vendor).href, iccUrl: new URL("iccs/", vendor).href,
      disableStream: true, disableAutoFetch: true, isEvalSupported: false,
    });
    task.onPassword = (provide, reason) => {
      const password = prompt(reason === PasswordResponses.INCORRECT_PASSWORD ? "密码错误，请重试" : "请输入 PDF 打开密码");
      if (password !== null) provide(password);
      else { showFailure(new Error("已取消输入密码。")); task.destroy().catch(() => {}); }
    };
    const doc = await task.promise;
    if (version !== bookVersion) return;
    el("toolbar").hidden = false;
    el("pageCount").textContent = doc.numPages;
    el("page").max = String(doc.numPages);
    viewer.setDocument(doc);
  } catch (err) {
    if (!readFailed) showFailure(err);
  }
}
bus.on("pagesinit", async () => {
  const position = savedPosition;
  const page = clamp(Number(position?.page) || 1, 1, viewer.pagesCount);
  const view = pageView(page), doc = viewer.pdfDocument;
  if (position && view && !view.pdfPage) {
    // Until loaded, a later page has the dimensions of the first page.
    try {
      const pdfPage = await doc.getPage(page);
      if (doc !== viewer.pdfDocument) return;
      if (!view.pdfPage) view.setPdfPage(pdfPage);
    } catch { if (doc !== viewer.pdfDocument) return; }
  }
  viewer.pagesRotation = [0, 90, 180, 270].includes(position?.rotation) ? position.rotation : 0;
  viewer.currentPageNumber = page;
  viewer.currentScaleValue = position?.zoom || "page-width";
  const hasOffset = Number.isFinite(position?.left) && Number.isFinite(position?.top);
  const restore = () => viewer.scrollPageIntoView({
    pageNumber: page, allowNegativeOffset: true,
    destArray: hasOffset ? [null, { name: "XYZ" }, position.left, position.top, null] : null,
  });
  restore();
  if (hasOffset) {
    // Lazy loading can replace a cover-sized placeholder above the restored page.
    // Keep the same paragraph pinned through reflow until the reader interacts.
    const observer = new ResizeObserver(() => {
      if (restoreObserver === observer) restore();
    });
    restoreObserver = observer;
    observer.observe(el("viewer"));
  }
  savedPosition = null;
  viewer.update();
  updatePage(); updateScale();
});
function gotoPage(number) {
  if (viewer.pagesCount) viewer.currentPageNumber = clamp(Math.trunc(number) || 1, 1, viewer.pagesCount);
  el("page").value = current();
}
function updatePage() {
  el("page").value = current();
  el("prev").disabled = current() <= 1;
  el("next").disabled = current() >= viewer.pagesCount;
  refreshStatus();
  clearTimeout(pageTimer);
  pageTimer = setTimeout(considerAutoOcr, 650);
}
function updateScale() {
  const value = viewer.currentScaleValue;
  const select = el("scale");
  const found = [...select.options].find(o => o.value === value || Number(o.value) === Number(value));
  const custom = select.querySelector("[data-custom]");
  if (found) select.value = found.value;
  else if (value) {
    const option = custom || document.createElement("option");
    option.dataset.custom = "1";
    option.value = value; option.text = Math.round(viewer.currentScale * 100) + "%";
    if (!custom) select.append(option);
    select.value = value;
  }
}
bus.on("pagechanging", updatePage);
bus.on("scalechanging", () => queueMicrotask(updateScale));
function changeScale(factor) {
  viewer.currentScale = clamp(Math.round(viewer.currentScale * factor * 100) / 100, .2, 5);
}
scroll.addEventListener("wheel", event => {
  if (!event.ctrlKey || !viewer.pagesCount || !event.deltaY) return;
  event.preventDefault();
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientHeight : 1;
  const factor = 1.2 ** clamp(-event.deltaY * unit / 100, -3, 3);
  const next = clamp(viewer.currentScale * factor, .2, 5);
  const page = event.target.closest?.(".page") || pageView(current())?.div;
  if (!page || next === viewer.currentScale) return;
  const before = page.getBoundingClientRect();
  const x = (event.clientX - before.left) / before.width;
  const y = (event.clientY - before.top) / before.height;
  closeCard();
  viewer.updateScale({ scaleFactor: next / viewer.currentScale, drawingDelay: 120 });
  const after = page.getBoundingClientRect();
  scroll.scrollBy(after.left + x * after.width - event.clientX, after.top + y * after.height - event.clientY);
}, { passive: false });
el("scale").onchange = e => { viewer.currentScaleValue = e.target.value; };
el("zoomOut").onclick = () => changeScale(1 / 1.25);
el("zoomIn").onclick = () => changeScale(1.25);
el("rotate").onclick = () => {
  const page = current();
  closeCard();
  // Swapping every page's width and height changes the document offsets.
  // Restore the logical page after PDF.js has laid out the rotated pages.
  viewer.pagesRotation = (viewer.pagesRotation + 90) % 360;
  viewer.scrollPageIntoView({ pageNumber: page });
};
el("prev").onclick = () => gotoPage(current() - 1);
el("next").onclick = () => gotoPage(current() + 1);
el("page").onchange = e => gotoPage(Number(e.target.value));
el("page").onkeydown = e => { if (e.key === "Enter") { gotoPage(Number(e.target.value)); scroll.focus(); } };
document.addEventListener("keydown", e => {
  if (e.key === "Escape") { closeCard(); setRegion(false); return; }
  if (el("settings").open) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") { e.preventDefault(); el("openTop").click(); return; }
  if (!viewer.pagesCount || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) || e.shiftKey || e.ctrlKey) return;
  if (["ArrowLeft", "ArrowRight", "PageUp", "PageDown"].includes(e.key)) {
    e.preventDefault();
    gotoPage(current() + (["ArrowRight", "PageDown"].includes(e.key) ? 1 : -1));
  }
});

function refreshStatus() {
  if (!viewer.pagesCount) return;
  const key = ocrKey(current());
  if (regionMode) say("拖动鼠标，框住要识别的文字（Esc 退出）");
  else if (ocrRequests.has(key)) say("正在识别第 " + current() + " 页…");
  else if (ocrCache.has(key)) say("第 " + current() + " 页 · 本地识别完成，可拖选文字");
  else if (quality.get(current()) === false) say("第 " + current() + " 页 · 可框选识别，或识别整页后划词");
  else say("第 " + current() + " 页 · 拖选文字即可翻译");
}
function readLayerQuality(n) {
  const div = pageView(n)?.textLayer?.div;
  if (!div) return;
  const content = div.textContent.trim();
  const letters = (content.match(/[\p{L}\p{N}]/gu) || []).length;
  const bad = (content.match(/[\uFFFD\uE000-\uF8FF]/g) || []).length;
  quality.set(n, letters >= 12 && bad / Math.max(1, content.length) < .15);
}
bus.on("textlayerrendered", ({ pageNumber }) => {
  readLayerQuality(pageNumber);
  mountOcr(pageNumber);
  if (pageNumber === current()) updatePage();
});
bus.on("pagerendered", ({ pageNumber, error }) => {
  mountOcr(pageNumber);
  if (error && pageNumber === current()) say("页图渲染失败：" + failure(error));
});
function considerAutoOcr() {
  if (!book || regionMode) return;
  const key = ocrKey(current());
  if (quality.get(current()) !== false && !forcedOcr.has(key)) return;
  if (autoAttempted.has(key) || ocrCache.has(key)) return;
  autoAttempted.add(key);
  performPageOcr(current());
}
function joinWords(words) {
  let value = "";
  for (const word of words) {
    if (value && needsSpace(value, word.text)) value += " ";
    value += word.text;
  }
  return value;
}
function needsSpace(left, right) {
  if (!left || !right || /^\s|^[,.;:!?，。；：、！？)\]”’]/u.test(right)) return false;
  if (/[\p{Script=Han}，。；：、！？]$/u.test(left) && /^\p{Script=Han}/u.test(right)) return false;
  return !/[\s([“‘]$/u.test(left);
}
function mountOcr(n) {
  const view = pageView(n);
  if (!view?.div) return;
  const result = ocrCache.get(ocrKey(n));
  const old = view.div.querySelector(":scope > .ocrLayer");
  if (!result || !view.canvas) {
    old?.remove();
    view.div.classList.remove("hasOcr");
    return;
  }
  const w = view.div.clientWidth, h = view.div.clientHeight, rot = viewer.pagesRotation;
  if (old && old.dataset.key === [w, h, rot, settings.ocrLanguage].join("/")) return;
  old?.remove();
  const layer = document.createElement("div");
  layer.className = "ocrLayer";
  layer.dataset.key = [w, h, rot, settings.ocrLanguage].join("/");
  const baseW = rot % 180 ? h : w, baseH = rot % 180 ? w : h;
  layer.style.width = baseW + "px"; layer.style.height = baseH + "px";
  const offsetX = rot === 90 || rot === 180 ? w : 0, offsetY = rot === 180 || rot === 270 ? h : 0;
  layer.style.transform = "translate(" + offsetX + "px," + offsetY + "px) rotate(" + rot + "deg)";
  const sx = baseW / result.width, sy = baseH / result.height;
  for (const line of result.lines) {
    const row = document.createElement("span");
    let previous = "";
    for (const word of line.words) {
      if (!word.text || !word.width || !word.height) continue;
      if (needsSpace(previous, word.text)) row.append(" ");
      const span = document.createElement("span");
      span.className = "ocrWord"; span.textContent = word.text;
      const size = Math.max(1, word.height * sy);
      measure.font = size + 'px Arial, "Microsoft YaHei", sans-serif';
      const natural = Math.max(.1, measure.measureText(word.text).width);
      span.style.left = word.x * sx + "px"; span.style.top = word.y * sy + "px";
      span.style.fontSize = size + "px";
      span.style.transform = "scaleX(" + (word.width * sx / natural) + ")";
      row.append(span); previous = word.text;
    }
    layer.append(row, document.createTextNode("\n"));
  }
  view.div.append(layer);
  view.div.classList.add("hasOcr");
}
async function performPageOcr(n) {
  const key = ocrKey(n);
  if (ocrRequests.has(key)) return;
  if (ocrCache.has(key)) { mountOcr(n); refreshStatus(); return; }
  const requests = ocrRequests, version = bookVersion;
  requests.set(key, true);
  refreshStatus();
  try {
    const data = await rpc("ocr", { page: n, fingerprint: book.fingerprint, language: settings.ocrLanguage });
    if (version !== bookVersion) return;
    if (!data.width || !data.height || !data.lines?.some(line => line.words.some(word => word.text?.trim()))) {
      throw new Error("未识别到文字，可以改用框选识别或调整识别语言。");
    }
    ocrCache.set(key, data);
    if (ocrCache.size > 24) {
      const oldest = ocrCache.keys().next().value;
      ocrCache.delete(oldest);
      autoAttempted.delete(oldest);
    }
    mountOcr(n); requests.delete(key);
    if (n === current()) refreshStatus();
  } catch (err) {
    if (version === bookVersion && n === current()) say(failure(err));
  } finally { requests.delete(key); }
}
el("ocrPage").onclick = () => {
  forcedOcr.add(ocrKey(current()));
  performPageOcr(current());
};

function setRegion(enabled) {
  regionDrag?.box.remove();
  regionDrag = null;
  regionVersion++;
  regionMode = enabled;
  scroll.classList.toggle("regionMode", enabled);
  el("boxMode").setAttribute("aria-pressed", String(enabled));
  el("selectMode").setAttribute("aria-pressed", String(!enabled));
  if (enabled) { getSelection()?.removeAllRanges(); closeCard(); }
  refreshStatus();
}
el("selectMode").onclick = () => setRegion(false);
el("boxMode").onclick = () => setRegion(!regionMode);
function pagePoint(event, rect) {
  return [clamp((event.clientX - rect.left) / rect.width, 0, 1), clamp((event.clientY - rect.top) / rect.height, 0, 1)];
}
function unrotate([x, y], angle) {
  if (angle === 90) return [y, 1 - x];
  if (angle === 180) return [1 - x, 1 - y];
  if (angle === 270) return [1 - y, x];
  return [x, y];
}
function rectangle(a, b) {
  return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), width: Math.abs(a[0] - b[0]), height: Math.abs(a[1] - b[1]) };
}
scroll.addEventListener("pointerdown", event => {
  if (!regionMode || event.button !== 0 || !event.isPrimary) return;
  const page = event.target.closest(".page");
  if (!page) return;
  event.preventDefault();
  const rect = page.getBoundingClientRect(), box = document.createElement("div");
  box.className = "regionBox"; page.append(box);
  regionDrag = { start: pagePoint(event, rect), page, box, rect, pointer: event.pointerId };
  scroll.setPointerCapture(event.pointerId);
});
scroll.addEventListener("pointermove", event => {
  if (!regionDrag || regionDrag.pointer !== event.pointerId) return;
  const { start, rect, box } = regionDrag, region = rectangle(start, pagePoint(event, rect));
  Object.assign(box.style, { left: 100 * region.x + "%", top: 100 * region.y + "%", width: 100 * region.width + "%", height: 100 * region.height + "%" });
});
scroll.addEventListener("pointercancel", () => { regionDrag?.box.remove(); regionDrag = null; });
scroll.addEventListener("pointerup", async event => {
  if (!regionDrag || regionDrag.pointer !== event.pointerId) return;
  const { start, rect, page, box } = regionDrag;
  regionDrag = null;
  box.remove();
  const end = pagePoint(event, rect);
  if (Math.abs(end[0] - start[0]) * rect.width < 4 || Math.abs(end[1] - start[1]) * rect.height < 4) return;
  const region = rectangle(unrotate(start, viewer.pagesRotation), unrotate(end, viewer.pagesRotation));
  const version = ++regionVersion, documentVersion = bookVersion;
  say("正在识别框选区域…");
  try {
    const result = await rpc("ocr", { page: Number(page.dataset.pageNumber), fingerprint: book.fingerprint, language: settings.ocrLanguage, region });
    if (version !== regionVersion || documentVersion !== bookVersion) return;
    const text = result.lines.map(line => joinWords(line.words)).join("\n");
    if (!text.trim()) { say("框选区域中未识别到文字"); return; }
    drawCard(text, { left: event.clientX, top: event.clientY, bottom: event.clientY }, true);
    say("区域识别完成");
  } catch (err) {
    if (version === regionVersion) say(failure(err));
  }
});

let dragDepth = 0;
function resetFileDrag() {
  dragDepth = 0;
  document.body.classList.remove("dragging");
}
function handlesFileDrag(event) {
  if (!event.dataTransfer?.types.includes("Files")) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}
// Capture file drops before controls in the page can consume them. Plain
// text drags still reach their normal target, including the editable source.
window.addEventListener("dragenter", event => {
  if (!handlesFileDrag(event)) return;
  dragDepth++;
  document.body.classList.add("dragging");
}, true);
window.addEventListener("dragover", event => {
  if (handlesFileDrag(event)) event.dataTransfer.dropEffect = "copy";
}, true);
window.addEventListener("dragleave", event => {
  if (handlesFileDrag(event) && --dragDepth <= 0) resetFileDrag();
}, true);
window.addEventListener("dragend", resetFileDrag, true);
window.addEventListener("drop", event => {
  if (!handlesFileDrag(event)) return;
  resetFileDrag();
  const file = Array.from(event.dataTransfer.files).find(item => item.name.toLowerCase().endsWith(".pdf"));
  if (!file) { say("请拖入本地 PDF 文件"); return; }
  try { endpoint.postMessageWithAdditionalObjects("drop", [file]); }
  catch { say("当前环境不支持文件拖入，请使用“打开文件”。"); }
}, true);

onDocument(openBook);
onError(say);
initSettings(() => {
  for (const div of el("viewer").querySelectorAll(".page.hasOcr")) mountOcr(Number(div.dataset.pageNumber));
  refreshStatus(); considerAutoOcr();
});
rpc("ready").catch(err => say(failure(err)));
