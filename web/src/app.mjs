import { getDocument, GlobalWorkerOptions, AnnotationMode, PasswordResponses } from "./vendor/pdf.min.mjs";
import { PDFViewer, EventBus } from "./vendor/pdf_viewer.mjs";
import { initSettings, settings, showSettings } from "./settings.mjs";
import { endpoint, rpc, onDocument, onError } from "./bridge.mjs";
import { bookSource, readBookBytes } from "./book.mjs";
import { initLibrary, readingProgress, displayTitle } from "./library.mjs";
import { initBackup } from "./backup-dialog.mjs";
import { cacheCover, ebookCover, pdfCover } from "./covers.mjs";
import { initAnnotations } from "./annotations.mjs";
import { initNavigation } from "./navigation.mjs";
import { createJumpHistory } from "./jump-history.mjs";
import { pdfBookmark } from "./annotation-anchors.mjs";
import { regionForDrag, selectedLines } from "./ocr-region.mjs";
import { sampleLineStrip } from "./ocr-strip.mjs";
import { bindOcrSelection } from "./ocr-selection.mjs";
import { readingLines } from "./ocr-layout.mjs";
import { correctionRows, joinOcrWords, wordSeparator } from "./ocr-text.mjs";
import { initCorrectionEditor } from "./ocr-correction.mjs";
import { initQaPanel } from "./qa-panel.mjs";
import { boxSource, pdfRangeSource, revealPdfSource } from "./qa-source.mjs";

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
let correctedPages = new Set(), correctionContext;
const layerData = new WeakMap(), wordData = new WeakMap();
let pageTimer, regionDrag, pendingTranslate, translationVersion = 0;
let regionVersion = 0, translated = "", savedPosition, selectionAnchor;
let cardSelection = "", cardSource;
let ebook, bookAbort, chapterLocation, lastLabel = "", parsed = false;
const quality = new Map();
const measure = document.createElement("canvas").getContext("2d");
const current = () => viewer.currentPageNumber;
const pageView = page => viewer.getPageView(page - 1);
const say = message => { el("status").textContent = message; };
const failure = err => err?.message || String(err);
const clamp = (x, low, high) => Math.max(low, Math.min(high, x));
const ocrKey = page => page + "/" + settings.ocrLanguage;
const refreshLibrary = initLibrary(say);
initBackup(() => !book, refreshLibrary);
function setMode(mode) {
  const choices = el("appearance").querySelectorAll("button");
  if (![...choices].some(b => b.dataset.mode === mode)) mode = "light";
  document.documentElement.dataset.mode = mode;
  for (const b of choices) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  ebook?.setMode(mode);
  updatePageColors();
}
function updatePageColors() {
  el("keepColors").hidden = book?.format !== "pdf" || document.documentElement.dataset.mode === "light";
  el("viewer").classList.toggle("originalColors",el("originalColors").checked);
}
el("originalColors").onchange = () => {
  updatePageColors();
  if (book?.format !== "pdf") return;
  const key = "original-colors/" + book.fingerprint;
  try {
    if (el("originalColors").checked) localStorage.setItem(key,"1");
    else localStorage.removeItem(key);
  } catch { say("本次页面颜色设置只在当前窗口生效。"); }
};
let initialMode;
try { initialMode = localStorage.getItem("reading-mode"); } catch { /* Use daylight. */ }
setMode(initialMode);
el("appearance").onclick = e => {
  const mode = e.target.closest("button")?.dataset.mode;
  if (!mode) return;
  setMode(mode);
  try { localStorage.setItem("reading-mode",mode); } catch { say("本次配色只在当前窗口生效。"); }
};
bindOcrSelection(el("viewer"), () => regionMode);
const jumps = createJumpHistory({
  capture() {
    if (!book) return null;
    const anchor = ebook ? ebook.currentAnchor() : viewer.pagesCount && pdfBookmark(viewer,scroll);
    if (!anchor) return null;
    const key = ebook ? JSON.stringify(anchor) : [anchor.page,...anchor.point.map(Math.round)].join("/");
    return {anchor,key,label:ebook ? chapterLocation?.chapter || "原章节" : "第 " + anchor.page + " 页"};
  },
  async restore({anchor},current) {
    closeCard(); endRestore();
    if (ebook) await ebook.go(anchor.href,anchor.cfi,current);
    else await revealPdfSource(viewer,anchor,current);
  },
  changed(back,next,busy) {
    const prev = el("jumpBack"), forward = el("jumpForward");
    prev.hidden = !back; forward.hidden = !next;
    prev.disabled = forward.disabled = busy;
    if (back) {
      prev.querySelector("span").textContent = "返回上一处";
      prev.title = "返回"+back.label+"（Alt+←）";
    }
    if (next) forward.title = "前进到"+next.label+"（Alt+→）";
  },
  report:say
});
el("jumpBack").onclick = jumps.back;
el("jumpForward").onclick = jumps.forward;
const readerContext = { viewer, bus, say, getBook: () => book, getEbook: () => ebook, beforeJump:jumps.remember };
const annotations = initAnnotations({ ...readerContext, getLocation: () => chapterLocation });
const qa = initQaPanel({ getBook: () => book, goToSource,
  saveNote: annotations.saveQaNote });
const nav = initNavigation({ ...readerContext, getLanguage: () => settings.ocrLanguage });
function focusReading(on) {
  if (on && el("toolbar").hidden) return;
  closeCard();
  if (el("layoutOptions").matches(":popover-open")) el("layoutOptions").hidePopover();
  if (on) {
    setRegion(false);
    window.dispatchEvent(new CustomEvent("zpdf-panel",{detail:"focus"}));
  }
  document.body.classList.toggle("focusRead",on);
  if (on && ebook) el("ebookView").querySelector("iframe")?.focus();
  else if (on) scroll.focus();
}
el("focusRead").onclick = () => focusReading(true);
el("exitFocus").onclick = () => focusReading(false);
function readingShortcut(e) {
  if (e.defaultPrevented || e.isComposing || !book || document.querySelector("dialog[open]")) return;
  const focused = document.body.classList.contains("focusRead");
  if (e.altKey && !e.ctrlKey && !e.shiftKey && ["ArrowLeft","ArrowRight"].includes(e.key)) {
    e.preventDefault();
    if (e.key === "ArrowLeft") jumps.back(); else jumps.forward();
  } else if (e.key === "F11") {
    e.preventDefault();
    if (!e.repeat) focusReading(!focused);
  } else if (e.key === "Escape" && focused && el("card").hidden && !regionMode) {
    e.preventDefault(); focusReading(false);
  }
}
document.addEventListener("keydown",readingShortcut);
const correctionChannel = new BroadcastChannel("zpdf-ocr-changes");
const correctionEditor = initCorrectionEditor({
  getPageImage: n => ({canvas: pageView(n)?.div.querySelector(".canvasWrapper canvas"), rotation:viewer.pagesRotation}),
  isCurrent: s => book?.fingerprint === s.fingerprint && bookVersion === s.version && s.language === settings.ocrLanguage,
  onSaved: acceptCorrection,
});
el("correctOcr").onclick = () => {
  if (!correctionContext) return;
  const row = correctionContext.rows[0];
  // Carry a translation-card edit into the editor only when its source covers
  // precisely this full anchored fragment (a selected part of a word may not).
  const source = el("source").value;
  const draft = correctionContext.rows.length === 1 && source !== cardSelection && normalizeText(row.text) === cardSelection
    ? [source] : undefined;
  correctionEditor.open(correctionContext, draft);
};

function progress(label) {
  if (!parsed || !label || !book || label === lastLabel) return;
  const currentBook = book;
  lastLabel = label;
  rpc("book/progress", { fingerprint: book.fingerprint, position: label }).catch(() => {
    if (book === currentBook && lastLabel === label) lastLabel = "";
  });
}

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
  if (book?.format !== "pdf" || savedPosition || restoreObserver || !viewer.currentScaleValue) return;
  // PDF coordinates survive relayout, window resizing and changes in display DPI.
  const value = JSON.stringify({
    // The top edge may still contain a sliver of the previous page. Keep its
    // coordinates for restoration and the active page for the shelf label.
    page: location.pageNumber, activePage:current(), count: viewer.pagesCount, left: location.left, top: location.top,
    rotation: location.rotation, zoom: viewer.currentScaleValue,
  });
  if (value === lastPosition) return;
  try {
    localStorage.setItem("position/" + book.fingerprint, value);
    lastPosition = value;
  } catch { /* Reading works when local storage is unavailable. */ }
});
function closeCard() {
  cardSource = null;
  correctionContext = null;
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
  const compact = card.classList.contains("compact");
  const left = clamp(compact ? (rect.left + rect.right - card.offsetWidth)/2 : rect.left, 10, innerWidth - card.offsetWidth - 10);
  const above = rect.top - card.offsetHeight - 9;
  const top = (compact && above > 10) || rect.bottom + 9 + card.offsetHeight >= innerHeight
    ? clamp(above, 10, innerHeight - card.offsetHeight - 10) : rect.bottom + 9;
  card.style.left = left + "px";
  card.style.top = top + "px";
}
function drawCard(text, rect, review = false, correction = null, source = null) {
  if (!book) return;
  const value = normalizeText(text);
  if (!value) return;
  // Shift releases and mouseup may both report an unchanged selection. Keep
  // the visible answer (and any edited source) when its anchors haven't moved.
  if (!review && value === cardSelection && selectionAnchor &&
      rect.left === selectionAnchor.left && rect.top === selectionAnchor.top &&
      rect.right === selectionAnchor.right && rect.bottom === selectionAnchor.bottom) {
    if (source) cardSource = source;
    correctionContext = correction;
    el("correctOcr").hidden = !correction;
    return;
  }
  closeCard();
  cardSelection = value;
  const card = el("card");
  correctionContext = correction;
  cardSource = source || (correction && (() => sourceForRegion(correction, text)));
  el("askSelection").hidden = !cardSource;
  el("correctOcr").hidden = !correction;
  el("result").textContent = "";
  el("source").value = value;
  el("copy").disabled = true;
  const enabled = book.translationEnabled;
  el("cardTitle").textContent = enabled ? "划词翻译" : correction ? "识别原文" : "所选原文";
  el("translationHead").hidden = el("translate").hidden = el("cardConfig").hidden = !enabled;
  el("highlightSelection").hidden = !cardSource;
  card.classList.toggle("compact", !review && !autoTranslationEnabled());
  card.hidden = false;
  selectionAnchor = rect;
  positionCard();
  scheduleTranslation();
}
async function sourceForRegion(s, text) {
  const cached = ocrCache.get(s.page + "/" + s.language) ??
    await rpc("ocr/cached", {page:s.page, fingerprint:s.fingerprint, language:s.language}).catch(() => null);
  if (bookVersion !== s.version || book?.fingerprint !== s.fingerprint) return null;
  return boxSource(pageView(s.page), s.page, s.rows, text, cached);
}
async function useSelection(action) {
  const capture = cardSource, currentBook = book;
  if (!capture || !currentBook) return;
  try {
    const source = await capture();
    if (capture !== cardSource || currentBook !== book) return;
    if (!source) { say("无法定位选段，请重新选择原文。"); return; }
    const edited = el("source").value.trim();
    if (edited !== cardSelection && action === "ask") {
      if (!edited) { say("请填写要提问的原文。"); return; }
      source.text = edited;
    }
    const selected = {...source, fingerprint:currentBook.fingerprint, format:currentBook.format};
    if (action === "highlight") {
      await annotations.highlight(selected);
      if (capture === cardSource) closeCard();
    } else {
      closeCard();
      qa.openSelection(selected);
    }
  } catch (err) { if (capture === cardSource) say(failure(err)); }
}
for (const id of ["askSelection","highlightSelection","copySource"]) el(id).onpointerdown = event => event.preventDefault();
el("askSelection").onclick = () => useSelection("ask");
el("highlightSelection").onclick = () => useSelection("highlight");
function goToSource(source) {
  const version = bookVersion;
  if (!book || source.fingerprint !== book.fingerprint) throw Error("请先打开选段所属的书。");
  closeCard(); jumps.remember();
  return book.format === "pdf" ? revealPdfSource(viewer,source.anchor,() => version === bookVersion) :
    ebook.revealSource(source.anchor,() => version === bookVersion);
}
const autoTranslationEnabled = () => book?.translationEnabled && settings.auto && settings.canTranslate;
function scheduleTranslation() {
  clearTimeout(pendingTranslate);
  if (autoTranslationEnabled()) pendingTranslate = setTimeout(() => {
    if (autoTranslationEnabled()) translate();
  }, 480);
}
async function translate() {
  clearTimeout(pendingTranslate);
  const text = el("source").value.trim();
  if (!text || !book?.translationEnabled) return;
  const version = ++translationVersion;
  el("card").classList.remove("compact");
  el("result").textContent = "翻译中…";
  positionCard();
  translated = "";
  el("copy").disabled = true;
  try {
    const answer = await rpc("translate", { text, target: settings.target, fingerprint: book.fingerprint });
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
el("copySource").onclick = async () => {
  try { await navigator.clipboard.writeText(el("source").value); say("已复制原文"); }
  catch { el("card").classList.remove("compact"); positionCard(); el("source").select(); say("请按 Ctrl+C 复制原文"); }
};
el("copy").onclick = async () => {
  try { await navigator.clipboard.writeText(translated); say("已复制译文"); }
  catch { say("无法访问剪贴板，请选中译文后复制。"); }
};
el("cardConfig").onclick = showSettings;
el("closeCard").onclick = closeCard;
el("settingsBtn").onclick = showSettings;
el("aboutBtn").onclick = () => { closeCard(); el("about").showModal(); };
el("closeAbout").onclick = () => el("about").close();
el("releasePage").onclick = () => rpc("app/releases").catch(err => { el("updateStatus").textContent = failure(err); });
el("checkUpdate").onclick = async () => {
  const button = el("checkUpdate"), status = el("updateStatus");
  button.disabled = true;
  status.textContent = "正在查询 GitHub…";
  try {
    const { latest, newer } = await rpc("app/check-update");
    status.textContent = newer ? "发现新版本 " + latest + "，可在 GitHub 发布页下载。" : "已是最新版本。";
  } catch { status.textContent = "暂时无法连接 GitHub，请稍后重试。"; }
  finally { button.disabled = false; }
};
el("openMain").onclick = el("openTop").onclick = () => rpc("open").catch(err => say(failure(err)));
el("enableTranslation").onchange = async event => {
  const active = book;
  if (!active) return;
  const checkbox = event.target, previous = active.translationEnabled;
  closeCard();
  checkbox.disabled = true;
  active.translationEnabled = checkbox.checked;
  try { await rpc("book/translation", { fingerprint: active.fingerprint, enabled: checkbox.checked }); }
  catch (err) {
    if (book === active) { active.translationEnabled = checkbox.checked = previous; say(failure(err)); }
    return;
  } finally { if (book === active) checkbox.disabled = false; }
  if (book === active) {
    if (active.translationEnabled && !settings.canTranslate) say("已启用翻译，请在设置中配置翻译服务。");
    else say(active.translationEnabled ? "已为这本书启用翻译" : "已为这本书关闭翻译");
  }
};

function activeSelection() {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!el("viewer").contains(range.startContainer) || !el("viewer").contains(range.endContainer)) return;
  const rects = range.getClientRects();
  const rect = Array.from(rects).reverse().find(r => r.width > 0 && r.top < innerHeight && r.bottom > 0);
  if (rect) {
    const text = ocrSelection(range) ?? selection.toString(), copy = range.cloneRange();
    drawCard(text, rect, false, correctionFromRange(range), () => pdfRangeSource(viewer,copy,text));
  }
}
function correctionFromRange(range) {
  const layer = range.startContainer.parentElement?.closest(".ocrLayer");
  if (!layer?.contains(range.endContainer) || !layerData.has(layer)) return null;
  const lines = [...layer.children].map(row => [...row.querySelectorAll(".ocrWord")].filter(span => {
    const node = span.firstChild;
    if (node === range.startContainer && range.startOffset === node.length) return false;
    if (node === range.endContainer && range.endOffset === 0) return false;
    return range.intersectsNode(node);
  }).map(span => wordData.get(span))).filter(words => words.length);
  return correctionFor(Number(layer.closest(".page").dataset.pageNumber), layerData.get(layer), lines);
}
function correctionFor(page, data, lines) {
  const rows = correctionRows(data, lines);
  return rows.length ? { fingerprint: book.fingerprint, page, version: bookVersion, language: settings.ocrLanguage,
    revision: data.revision ?? 0, rows } : null;
}
function ocrSelection(range) {
  const layer = range.startContainer.parentElement?.closest(".ocrLayer");
  if (layer?.contains(range.endContainer)) return normalizeText(range.toString());
}
document.addEventListener("copy", event => {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return;
  const text = ocrSelection(selection.getRangeAt(0));
  if (text == null) return;
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
});
scroll.addEventListener("pointerup", () => { if (!regionMode) setTimeout(activeSelection, 0); });
scroll.addEventListener("keyup", e => {
  if (e.shiftKey || e.key === "Shift" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a")) activeSelection();
});
scroll.addEventListener("pointerdown", () => { closeCard(); regionVersion++; });
scroll.addEventListener("scroll", () => { if (!el("card").hidden) closeCard(); }, { passive: true });

function releaseView() {
  jumps.reset();
  if (document.body.classList.contains("focusRead")) focusReading(false);
  if (el("layoutOptions").matches(":popover-open")) el("layoutOptions").hidePopover();
  qa.setBook(null);
  correctionEditor.close();
  correctedPages = new Set();
  nav.reset();
  if (viewer.pagesCount) viewer.update();
  endRestore();
  ++bookVersion;
  bookAbort?.abort();
  ebook?.destroy();
  ebook = null; parsed = false; chapterLocation = null; lastLabel = "";
  closeCard(); setRegion(false); clearTimeout(pageTimer);
  const previous = loadingTask;
  loadingTask = null;
  viewer.setDocument(null);
  if (previous) previous.destroy().catch(() => {});
  ocrCache = new Map(); ocrRequests = new Map(); autoAttempted = new Set(); forcedOcr = new Set(); quality.clear();
  book = null;
  updatePageColors();
  annotations.reset();
}

async function goHome(message = "本地阅读") {
  const previous = book;
  releaseView();
  if (previous) rpc("book/close", { fingerprint: previous.fingerprint }).catch(() => {});
  el("empty").hidden = false;
  el("toolbar").hidden = scroll.hidden = el("ebookView").hidden = true;
  el("docTitle").textContent = "我的书架";
  el("readingProgress").textContent = "";
  el("shelfFilter").value = "";
  el("home").hidden = true;
  el("docTitle").removeAttribute("title");
  document.title = "zPDF 阅读器";
  say(message);
  await refreshLibrary();
}
el("home").onclick = () => goHome();

function updateChapter(location) {
  chapterLocation = location;
  el("readingProgress").textContent = readingProgress(book,location.index + 1,location.count,location.within)?.label || "";
  annotations.chapterChanged(location);
  const picker = el("chapters");
  const options = Array.from(picker.options);
  const selected = options.find(o => o.value === (location.tocHref || location.href)) ||
    options.find(o => o.value.split("#")[0] === location.href?.split("#")[0]);
  if (selected) picker.value = selected.value;
  else if (location.href) {
    const fallback = picker.querySelector("[data-spine]") || new Option();
    fallback.dataset.spine = "1";
    fallback.text = location.chapter;
    fallback.value = location.href;
    if (!fallback.parentElement) picker.append(fallback);
    picker.value = location.href;
  }
  el("fontSize").value = location.fontSize + "%";
  for (const [id,value] of Object.entries(location.layout)) el(id).value = value;
  el("chapterPrev").disabled = location.index <= 0;
  el("chapterNext").disabled = location.index >= location.count - 1;
  progress(location.chapter);
  say(location.chapter || "本地阅读");
}
function chapterAction(run) {
  const active = ebook;
  if (!active) return;
  closeCard();
  Promise.resolve().then(() => run(active)).catch(err => { if (ebook === active) say(failure(err)); });
}
el("chapterPrev").onclick = () => chapterAction(reader => reader.previous());
el("chapterNext").onclick = () => chapterAction(reader => reader.next());
el("chapters").onchange = e => {
  const href = e.target.value;
  jumps.remember();
  chapterAction(reader => reader.go(href));
};
el("fontSize").onchange = e => chapterAction(reader => reader.setFontSize(parseInt(e.target.value, 10)));
function positionLayout() {
  const box = el("layoutOptions"), bounds = el("textLayout").getBoundingClientRect();
  box.style.left = clamp(bounds.right-box.offsetWidth, 8, innerWidth-box.offsetWidth-8)+"px";
  box.style.top = clamp(bounds.bottom+8, 8, innerHeight-box.offsetHeight-8)+"px";
}
el("layoutOptions").ontoggle = positionLayout;
window.addEventListener("resize", () => {
  if (el("layoutOptions").matches(":popover-open")) positionLayout();
});
el("layoutOptions").onchange = () => chapterAction(reader => reader.setLayout({
  typeface:el("typeface").value, leading:el("leading").value, measure:el("measure").value
}));
el("layoutReset").onclick = () => chapterAction(reader => reader.setLayout({}));

async function openBook(info) {
  releaseView();
  const version = bookVersion;
  const signal = (bookAbort = new AbortController()).signal;
  book = info;
  const isPdf = info.format === "pdf";
  el("originalColors").checked = false;
  try { el("originalColors").checked = isPdf && localStorage.getItem("original-colors/" + book.fingerprint) === "1"; }
  catch { /* The default follows the chosen theme. */ }
  updatePageColors();
  el("enableTranslation").checked = !!info.translationEnabled;
  el("enableTranslation").disabled = false;
  el("toolbar").classList.toggle("ebook", !isPdf);
  lastPosition = "";
  savedPosition = isPdf ? readPosition() : null;
  el("readingProgress").textContent = "";
  el("docTitle").textContent = displayTitle(info.name);
  el("home").hidden = false;
  el("docTitle").title = info.name;
  document.title = info.name + " · zPDF";
  el("empty").hidden = el("toolbar").hidden = true;
  scroll.hidden = !isPdf; el("ebookView").hidden = isPdf;
  say("正在打开 " + info.name + "…");
  let task, readFailed = false;
  function showFailure(err) {
    if (version !== bookVersion) return;
    goHome("打开失败：" + failure(err));
  }
  try {
    if (!isPdf) {
      const { openEpub } = await import("./epub.mjs");
      let data;
      if (info.format !== "epub") {
        const { asEpub } = await import("./other-books.mjs");
        data = await asEpub(info, await readBookBytes(info, signal), signal);
      }
      signal.throwIfAborted();
      const reader = await openEpub({ info, data, container: el("ebookView"), signal, beforeJump:jumps.remember,
        mode:document.documentElement.dataset.mode,
        onFrame: doc => {
          bindFileDrops(doc);
          nav.bindFrame(doc);
          annotations.bindFrame(doc);
          doc.addEventListener("keydown",readingShortcut);
          doc.addEventListener("keydown", e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") { e.preventDefault(); el("openTop").click(); }
            if (e.key === "Escape") closeCard();
          });
        },
        onSelection: (text, rect, source) => { if (!signal.aborted) { if (text && rect) drawCard(text, rect, false, null, source); else closeCard(); } },
        onLocation: loc => { if (!signal.aborted) updateChapter(loc); },
        onError: msg => { if (!signal.aborted) say(msg); },
      });
      if (signal.aborted) { reader.destroy(); return; }
      ebook = reader;
      reader.setMode(document.documentElement.dataset.mode);
      annotations.open(info);
      el("chapters").replaceChildren(...reader.chapters.map(({ label, href, depth }) => new Option("　".repeat(Math.min(depth || 0, 5)) + label, href)));
      el("toolbar").hidden = false;
      const title = reader.title || info.name;
      el("docTitle").textContent = displayTitle(title);
      el("docTitle").title = title;
      document.title = title + " · zPDF";
      const stored = await rpc("book/parsed", { fingerprint: info.fingerprint, title, position: chapterLocation?.chapter || "" });
      if (signal.aborted) return;
      parsed = true;
      qa.setBook(info);
      if (!stored?.hasCover && info.format !== "txt") cacheCover(info, signal, () => ebookCover(reader, signal));
      if (chapterLocation) updateChapter(chapterLocation);
      return;
    }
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
    rpc("ocr/corrected-pages", { fingerprint: info.fingerprint }).then(pages => {
      if (version !== bookVersion) return;
      for (const page of pages) correctedPages.add(page);
      for (const canvas of el("viewer").querySelectorAll(".page canvas")) {
        const page = Number(canvas.closest(".page").dataset.pageNumber);
        if (correctedPages.has(page)) performPageOcr(page);
      }
    }).catch(err => { if (version === bookVersion) say("无法读取纠错记录：" + failure(err)); });
    annotations.open(info);
    const stored = await rpc("book/parsed", { fingerprint: info.fingerprint, title: info.name, position: "第 " + (savedPosition?.activePage || savedPosition?.page || current() || 1) + " 页" });
    if (version === bookVersion) {
      parsed = true;
      qa.setBook(info);
      progress("第 " + (savedPosition?.activePage || savedPosition?.page || current() || 1) + " 页");
      if (!stored?.hasCover) cacheCover(info, signal, () => pdfCover(doc, signal));
    }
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
  if (book?.format !== "pdf" || !viewer.pagesCount) return;
  if (document.activeElement !== el("page")) el("page").value = current();
  el("readingProgress").textContent = readingProgress(book,current(),viewer.pagesCount)?.label || "";
  el("prev").disabled = current() <= 1;
  el("next").disabled = current() >= viewer.pagesCount;
  if (!savedPosition) progress("第 " + current() + " 页");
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
// PDF.js keeps its container metrics on resize. Reapply fit presets so opening a
// sidebar or resizing the window also keeps the entire page within the viewport.
const fitObserver = new ResizeObserver(() => {
  const scale = viewer.currentScaleValue;
  if (!scroll.hidden && viewer.pagesCount && (scale === "page-width" || scale === "page-fit"))
    viewer.currentScaleValue = scale;
});
fitObserver.observe(scroll);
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
function jumpToPage(value) {
  const page = Number(value);
  if (page !== current()) jumps.remember();
  gotoPage(page);
}
el("page").onchange = e => jumpToPage(e.target.value);
el("page").onblur = e => { e.target.value = current(); };
el("page").onkeydown = e => {
  if (e.key === "Escape") { e.target.value = current(); e.stopPropagation(); scroll.focus(); }
  if (e.key === "Enter") { jumpToPage(e.target.value); scroll.focus(); }
};
document.addEventListener("keydown", e => {
  if (el("ocrCorrection").open) return;
  if (e.key === "Escape") { closeCard(); setRegion(false); return; }
  if (document.querySelector("dialog[open]") || e.defaultPrevented) return;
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
  el("ocrPageLabel").textContent = ocrCache.has(key) ? "重新识别本页" : "识别本页";
  el("ocrPage").setAttribute("aria-label", el("ocrPageLabel").textContent);
  if (regionMode) say("拖动鼠标，框住要识别的文字（Esc 退出）");
  else if (ocrRequests.has(key)) say("正在识别第 " + current() + " 页…");
  else if (ocrCache.has(key)) say("第 " + current() + " 页 · 本地识别完成，可拖选文字");
  else if (quality.get(current()) === false) say("第 " + current() + " 页 · 可框选识别，或识别整页后划词");
  else say("第 " + current() + " 页 · " + (book?.translationEnabled ? (settings.auto ? "划选翻译已开启" : "手动翻译已开启") : "可划选、复制文字"));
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
  if (correctedPages.has(pageNumber) && !ocrCache.has(ocrKey(pageNumber))) performPageOcr(pageNumber);
  if (error && pageNumber === current()) say("页图渲染失败：" + failure(error));
});
function considerAutoOcr() {
  if (book?.format !== "pdf" || regionMode) return;
  const key = ocrKey(current());
  if (quality.get(current()) !== false && !forcedOcr.has(key) && !correctedPages.has(current())) return;
  if (autoAttempted.has(key) || ocrCache.has(key)) return;
  autoAttempted.add(key);
  performPageOcr(current());
}
function mountOcr(n) {
  const view = pageView(n);
  if (!view?.div) return;
  const result = ocrCache.get(ocrKey(n));
  const old = view.div.querySelector(":scope > .ocrLayer");
  if (!result || !view.div.querySelector(".canvasWrapper canvas")) {
    old?.remove();
    view.div.classList.remove("hasOcr");
    return;
  }
  const w = view.div.clientWidth, h = view.div.clientHeight, rot = viewer.pagesRotation;
  if (old && layerData.get(old) === result && old.dataset.key === [w, h, rot, settings.ocrLanguage].join("/")) return;
  old?.remove();
  const layer = document.createElement("div");
  layer.className = "ocrLayer";
  layerData.set(layer, result);
  layer.dataset.key = [w, h, rot, settings.ocrLanguage].join("/");
  const baseW = rot % 180 ? h : w, baseH = rot % 180 ? w : h;
  layer.style.width = baseW + "px"; layer.style.height = baseH + "px";
  const offsetX = rot === 90 || rot === 180 ? w : 0, offsetY = rot === 180 || rot === 270 ? h : 0;
  layer.style.transform = "translate(" + offsetX + "px," + offsetY + "px) rotate(" + rot + "deg)";
  const sx = baseW / result.width, sy = baseH / result.height;
  for (const line of readingLines(result)) {
    const words = line.words.filter(word => word.text && word.width > 0 && word.height > 0);
    if (!words.length) continue;
    const row = document.createElement("span");
    // Provide a continuous hit area between glyphs, including blanks between English words.
    // Each word still has its own measured width so drags can start or end inside a word.
    const left = Math.min(...words.map(word => word.x));
    const top = Math.min(...words.map(word => word.y));
    const right = Math.max(...words.map(word => word.x + word.width));
    const bottom = Math.max(...words.map(word => word.y + word.height));
    Object.assign(row.style, { position: "absolute", left: left * sx + "px", top: top * sy + "px",
      width: (right - left) * sx + "px", height: (bottom - top) * sy + "px" });
    let previous = "";
    let previousRight = left;
    for (const word of words) {
      const separator = wordSeparator(previous, word);
      if (separator) {
        const gap = document.createElement("span");
        gap.className = "ocrGap";
        gap.textContent = separator;
        Object.assign(gap.style, { position: "absolute", left: (previousRight - left) * sx + "px",
          top: "0", width: Math.max(0, word.x - previousRight) * sx + "px", height: "100%" });
        row.append(gap);
      }
      const span = document.createElement("span");
      span.className = "ocrWord"; span.textContent = word.text;
      wordData.set(span, word);
      const size = Math.max(1, word.height * sy);
      measure.font = size + 'px Arial, "Microsoft YaHei", sans-serif';
      const natural = Math.max(.1, measure.measureText(word.text).width);
      span.style.left = (word.x - left) * sx + "px"; span.style.top = (word.y - top) * sy + "px";
      span.style.fontSize = size + "px";
      span.style.transform = "scaleX(" + (word.width * sx / natural) + ")";
      row.append(span); previous = word.text; previousRight = word.x + word.width;
    }
    layer.append(row, document.createTextNode("\n"));
  }
  view.div.append(layer);
  view.div.classList.add("hasOcr");
}
function keepPage(key, data) {
  ocrCache.set(key, data);
  if (ocrCache.size > 24) {
    const oldest = ocrCache.keys().next().value;
    ocrCache.delete(oldest);
    autoAttempted.delete(oldest);
  }
}
function forgetPage(n) {
  for (const map of [ocrCache, ocrRequests, autoAttempted]) {
    for (const key of map.keys()) if (key.startsWith(n + "/")) map.delete(key);
  }
}
function acceptCorrection(s, data, rows, showCard) {
  correctionChannel.postMessage({ fingerprint:s.fingerprint, page:s.page, corrected:true });
  if (book?.fingerprint !== s.fingerprint) return;
  correctedPages.add(s.page);
  forgetPage(s.page);
  keepPage(s.page + "/" + s.language, data);
  if (s.language === settings.ocrLanguage) mountOcr(s.page);
  else performPageOcr(s.page);
  nav.invalidateOcr();
  if (!showCard) return;
  getSelection()?.removeAllRanges();
  const remaining = rows.filter(r => r.text);
  const anchor = s.anchor ?? selectionAnchor;
  if (remaining.length && anchor) {
    drawCard(remaining.map(r => r.text).join("\n"), anchor, true,
      {...s, rows:remaining, revision:data.revision ?? 0});
  } else closeCard();
  say("纠正已保存，本页划词和搜索已更新。");
}
correctionChannel.onmessage = ({data}) => {
  if (data.fingerprint !== book?.fingerprint || !Number.isSafeInteger(data.page)) return;
  if (data.corrected) correctedPages.add(data.page);
  forgetPage(data.page);
  const view = pageView(data.page);
  if (view?.div.querySelector("canvas")) performPageOcr(data.page);
  nav.invalidateOcr();
};
async function performPageOcr(n, force = false) {
  const key = ocrKey(n);
  if (ocrRequests.has(key) && (!force || ocrRequests.get(key).force)) return;
  if (!force && ocrCache.has(key)) { mountOcr(n); refreshStatus(); return; }
  const requests = ocrRequests, version = bookVersion;
  const params = { page:n, fingerprint:book.fingerprint, language:settings.ocrLanguage, force };
  requests.set(key, params);
  refreshStatus();
  try {
    const effective = !force && correctedPages.has(n) ? await rpc("ocr/cached", params) : null;
    const data = effective ?? await rpc("ocr", params);
    if (version !== bookVersion || requests.get(key) !== params) return;
    if (!data.width || !data.height || (!data.revision && !data.lines?.some(line => line.words.some(word => word.text?.trim())))) {
      if (force) {
        ocrCache.delete(key); mountOcr(n); nav.invalidateOcr();
        correctionChannel.postMessage({ fingerprint:params.fingerprint, page:n });
      }
      throw new Error("未识别到文字，可以改用框选识别或调整识别语言。");
    }
    keepPage(key, data);
    if (force) {
      nav.invalidateOcr();
      correctionChannel.postMessage({ fingerprint:params.fingerprint, page:n });
    } else nav.ocrReady(n,params.language);
    mountOcr(n); requests.delete(key);
    if (n === current()) refreshStatus();
  } catch (err) {
    if (version === bookVersion && n === current() && requests.get(key) === params) say(failure(err));
  } finally { if (requests.get(key) === params) requests.delete(key); }
}
el("ocrPage").onclick = () => {
  closeCard();
  forcedOcr.add(ocrKey(current()));
  performPageOcr(current(), true);
};

function setRegion(enabled) {
  regionDrag?.box.remove();
  regionDrag = null;
  regionVersion++;
  regionMode = enabled;
  scroll.classList.toggle("regionMode", enabled);
  el("boxMode").setAttribute("aria-pressed", String(enabled));
  el("selectMode").setAttribute("aria-pressed", String(!enabled));
  el("ocrPage").disabled = enabled;
  if (enabled) { clearTimeout(pageTimer); getSelection()?.removeAllRanges(); closeCard(); }
  refreshStatus();
}
el("selectMode").onclick = () => setRegion(false);
el("boxMode").onclick = () => setRegion(true);
function pagePoint(event, rect) {
  return [clamp((event.clientX - rect.left) / rect.width, 0, 1), clamp((event.clientY - rect.top) / rect.height, 0, 1)];
}
scroll.addEventListener("pointerdown", event => {
  if (!regionMode || event.button !== 0 || !event.isPrimary) return;
  const page = event.target.closest(".page");
  if (!page) return;
  event.preventDefault();
  const rect = page.getBoundingClientRect(), box = document.createElement("div");
  box.className = "regionBox"; page.append(box);
  const n = Number(page.dataset.pageNumber);
  const pageHeight = pageView(n)?.pdfPage?.getViewport({scale:1}).height || 792;
  const start = pagePoint(event,rect), rotation = viewer.pagesRotation;
  const uprightY = rotation === 90 ? 1-start[0] : rotation === 270 ? start[0] : rotation === 180 ? 1-start[1] : start[1];
  const scan = sampleLineStrip(page.querySelector(".canvasWrapper canvas"),rotation,uprightY,pageHeight);
  regionDrag = { start, page, box, rect, pointer: event.pointerId,
    metrics: { rotation, screen: rect, pageHeight, cached: ocrCache.get(ocrKey(n)), scan } };
  scroll.setPointerCapture(event.pointerId);
});
scroll.addEventListener("pointermove", event => {
  if (!regionDrag || regionDrag.pointer !== event.pointerId) return;
  const { start, rect, box, metrics } = regionDrag;
  const region = regionForDrag(start, pagePoint(event, rect), metrics)?.preview;
  if (!region) { box.hidden = true; return; }
  box.hidden = false;
  Object.assign(box.style, { left: 100 * region.x + "%", top: 100 * region.y + "%", width: 100 * region.width + "%", height: 100 * region.height + "%" });
});
scroll.addEventListener("pointercancel", () => { regionDrag?.box.remove(); regionDrag = null; });
scroll.addEventListener("pointerup", async event => {
  if (!regionDrag || regionDrag.pointer !== event.pointerId) return;
  const { start, rect, page, box, metrics } = regionDrag;
  regionDrag = null;
  box.remove();
  const end = pagePoint(event, rect);
  const region = regionForDrag(start, end, metrics)?.region;
  if (!region) { say("请沿文字拖过一行，或用矩形框住多行。"); return; }
  const version = ++regionVersion, documentVersion = bookVersion;
  say("正在识别框选区域…");
  try {
    const result = await rpc("ocr/region", { page: Number(page.dataset.pageNumber), fingerprint: book.fingerprint, language: settings.ocrLanguage, region });
    if (version !== regionVersion || documentVersion !== bookVersion) return;
    const selected = selectedLines(result, region);
    const text = selected.map(joinOcrWords).join("\n");
    const pageNumber = Number(page.dataset.pageNumber);
    const context = correctionFor(pageNumber, result, selected);
    const anchor = { left:event.clientX, top:event.clientY, bottom:event.clientY };
    if (!context) {
      say("框选区域中未识别到文字，可填写选区原文。");
      correctionEditor.open({ fingerprint:book.fingerprint, page:pageNumber, version:bookVersion, anchor,
        language:settings.ocrLanguage, revision:result.revision ?? 0, rows:[{region, text:""}] });
      return;
    }
    drawCard(text, anchor, true, context);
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
function bindFileDrops(target) {
  target.addEventListener("dragenter", event => {
    if (!handlesFileDrag(event)) return;
    dragDepth++;
    document.body.classList.add("dragging");
  }, true);
  target.addEventListener("dragover", event => {
    if (handlesFileDrag(event)) event.dataTransfer.dropEffect = "copy";
  }, true);
  target.addEventListener("dragleave", event => {
    if (handlesFileDrag(event) && --dragDepth <= 0) resetFileDrag();
  }, true);
  target.addEventListener("dragend", resetFileDrag, true);
  target.addEventListener("drop", event => {
    if (!handlesFileDrag(event)) return;
    resetFileDrag();
    const file = Array.from(event.dataTransfer.files).find(item => /\.(pdf|epub|txt|mobi|azw3)$/i.test(item.name));
    if (!file) { say("请拖入 PDF、EPUB、TXT、MOBI 或 AZW3 文件"); return; }
    try { endpoint.postMessageWithAdditionalObjects("drop", [file]); }
    catch { say("当前环境不支持文件拖入，请使用“打开文件”。"); }
  }, true);
}
bindFileDrops(window);

onDocument(openBook);
onError(say);
let searchLanguage = settings.ocrLanguage;
initSettings(translationChanged => {
  if (searchLanguage !== settings.ocrLanguage) {
    searchLanguage = settings.ocrLanguage;
    nav.invalidateOcr();
  }
  if (translationChanged) closeCard();
  for (const div of el("viewer").querySelectorAll(".page.hasOcr")) mountOcr(Number(div.dataset.pageNumber));
  refreshStatus(); considerAutoOcr();
});
rpc("ready").catch(err => say(failure(err)));
refreshLibrary();
