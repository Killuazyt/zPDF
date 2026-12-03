import { addEntry, editEntry, listEntries, removeEntry } from "./annotation-store.mjs";
import { ebookSelection, paintEbook, pdfBookmark, pdfSelection, projectRect } from "./annotation-anchors.mjs";

const el = id => document.getElementById(id);
function make(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action) {
  const node = make("button", text);
  node.type = "button";
  node.onclick = action;
  return node;
}

export function initAnnotations({ viewer, bus, say, getBook, getEbook, getLocation }) {
  const panel = el("annotationsPanel"), toggle = el("annotationsToggle");
  const title = make("h2", "书签与批注");
  const heading = make("div", "", "annotationHeading");
  const close = button("×", () => { show(false); toggle.focus(); });
  close.setAttribute("aria-label", "关闭书签与批注");
  heading.append(title, close);
  const tools = make("div", "", "annotationTools");
  const bookmark = button("添加书签", () => save("bookmark"));
  const highlight = button("高亮选区", () => save("highlight"));
  highlight.title = "选中文字后保存高亮（Ctrl+Shift+H）";
  highlight.disabled = true;
  tools.append(bookmark, highlight);
  const list = make("div", "", "annotationList");
  const editor = make("form", "", "annotationEditor");
  const titleLabel = make("label", "名称"), noteLabel = make("label", "笔记");
  const name = make("input"), note = make("textarea");
  name.maxLength = 200; note.rows = 4;
  titleLabel.append(name); noteLabel.append(note);
  const actions = make("div", "", "annotationTools");
  const submit = make("button", "保存"); submit.type = "submit";
  const cancel = button("取消", () => { editing = null; renderList(); });
  actions.append(submit, cancel);
  editor.append(titleLabel, noteLabel, actions);
  editor.hidden = true;
  panel.replaceChildren(heading, tools, editor, list);

  let fingerprint = "", entries = [], candidate, editing, lastChapter = "";
  let loadSerial = 0, paintFrame = 0;
  const byPage = new Map();
  const changes = new BroadcastChannel("zpdf-annotation-changes");
  const frameDoc = () => el("ebookView").querySelector("iframe")?.contentDocument;
  const isPdf = () => getBook()?.format === "pdf";

  function show(visible) {
    if (visible && !fingerprint) return;
    if (visible) window.dispatchEvent(new CustomEvent("zpdf-panel", { detail: "annotations" }));
    panel.hidden = !visible;
    toggle.setAttribute("aria-expanded", String(visible));
  }
  toggle.onclick = () => show(panel.hidden);
  window.addEventListener("zpdf-panel", event => {
    if (event.detail !== "annotations") show(false);
  });
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape") { show(false); toggle.focus(); }
  });

  function setCandidate(value) {
    candidate = value;
    highlight.disabled = !value;
  }
  function capture(doc) {
    if (!fingerprint) return;
    const selection = doc.getSelection();
    const quote = selection?.toString().trim();
    if (!quote || !selection.rangeCount) { setCandidate(null); return; }
    const range = selection.getRangeAt(0);
    let anchor, label;
    if (doc === document) {
      if (!isPdf() || !el("viewer").contains(range.commonAncestorContainer)) return;
      anchor = pdfSelection(viewer, range);
      label = anchor && pageLabel(anchor);
    } else {
      if (isPdf() || doc !== frameDoc()) return;
      const loc = getLocation();
      anchor = ebookSelection(range, loc);
      label = loc?.chapter;
    }
    setCandidate(anchor ? { anchor, label, quote: quote.slice(0, 4000) } : null);
  }
  function bindReader(doc, surface) {
    surface.addEventListener("pointerdown", () => setCandidate(null));
    surface.addEventListener("pointerup", () => setTimeout(() => capture(doc)));
    surface.addEventListener("keyup", event => {
      if (event.shiftKey || event.key === "Shift" || (event.ctrlKey && event.key.toLowerCase() === "a")) capture(doc);
    });
  }
  function shortcut(event) {
    if (!fingerprint || event.defaultPrevented || event.altKey || document.querySelector("dialog[open]") ||
        event.target.closest?.("input,textarea,select,[contenteditable=true]")) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === "d" && !event.shiftKey) {
      event.preventDefault(); save("bookmark");
    } else if (key === "h" && event.shiftKey) {
      event.preventDefault();
      const owner = event.target.ownerDocument || event.currentTarget;
      if (owner.getSelection()?.toString().trim()) capture(owner);
      save("highlight");
    }
  }
  bindReader(document, el("viewer"));
  document.addEventListener("keydown", shortcut);

  function pageLabel(anchor) {
    const end = anchor.pages?.at(-1)?.page;
    return end && end !== anchor.page ? "第 " + anchor.page + "–" + end + " 页" : "第 " + anchor.page + " 页";
  }
  function currentBookmark() {
    if (isPdf()) {
      const anchor = pdfBookmark(viewer, el("scroll"));
      return anchor && { anchor, label: pageLabel(anchor) };
    }
    const loc = getLocation();
    if (!loc?.href) return null;
    // The location callback is throttled after a scroll. Sample a fresh CFI if
    // the user bookmarks immediately after moving to another paragraph.
    const doc = frameDoc();
    const bounds = doc?.body.getBoundingClientRect();
    const sample = bounds && doc.caretRangeFromPoint(bounds.left + bounds.width / 2, 3);
    const anchor = sample && doc.body.contains(sample.startContainer) && ebookSelection(sample, loc);
    return { anchor: anchor || { href: loc.href, cfi: loc.cfi }, label: loc.chapter };
  }

  async function changed(book) {
    changes.postMessage(book);
    if (book === fingerprint) await refresh();
  }
  async function save(kind) {
    const book = fingerprint;
    if (!book) return;
    try {
      const mark = kind === "highlight" ? candidate : currentBookmark();
      if (!mark) { say(kind === "highlight" ? "请先在正文中划选要高亮的文字。" : "请等书页加载后再添加书签。"); return; }
      const entry = {
        ...mark, book, id: crypto.randomUUID(), kind, created: Date.now(), note: "",
        title: kind === "highlight" ? mark.quote.slice(0, 70) : mark.label,
      };
      await addEntry(entry);
      await changed(book);
      if (book === fingerprint) say(kind === "highlight" ? "已保存高亮，可在批注中添加笔记。" : "已保存书签。");
    } catch (error) { say("保存失败：" + error.message); }
  }
  async function jump(entry) {
    try {
      if (entry.book !== fingerprint) return;
      if (isPdf()) {
        const doc = viewer.pdfDocument;
        const { page, point } = entry.anchor;
        const view = viewer.getPageView(page - 1);
        if (!view) return;
        if (!view.pdfPage) {
          const pdfPage = await doc.getPage(page);
          if (viewer.pdfDocument !== doc || entry.book !== fingerprint) return;
          if (!view.pdfPage) view.setPdfPage(pdfPage);
        }
        viewer.scrollPageIntoView({ pageNumber: page, destArray: [null, { name: "XYZ" }, ...point, null], allowNegativeOffset: false });
      } else {
        await getEbook()?.go(entry.anchor.href, entry.anchor.cfi);
      }
    } catch (error) { say("无法定位：" + error.message); }
  }
  function edit(entry) {
    editing = entry;
    editor.hidden = false; name.value = entry.title; note.value = entry.note;
    note.focus();
  }
  editor.onsubmit = async event => {
    event.preventDefault();
    const entry = editing;
    if (!entry) return;
    try {
      const exists = await editEntry(entry.book, entry.id, name.value.trim() || entry.label, note.value.trim());
      if (editing === entry) editing = null;
      await changed(entry.book);
      if (entry.book === fingerprint) say(exists ? "已保存修改。" : "这条记录已被移除。");
    } catch (error) { say("修改失败：" + error.message); }
  };
  async function remove(entry) {
    try {
      await removeEntry(entry.book, entry.id);
      await changed(entry.book);
      if (entry.book === fingerprint) say("已移除。");
    } catch (error) { say("移除失败：" + error.message); }
  }

  function renderList() {
    if (!entries.some(entry => entry.id === editing?.id)) editing = null;
    editor.hidden = !editing;
    list.replaceChildren();
    if (!entries.length) {
      list.append(make("p", "在当前位置添加书签，或选中正文后点击「高亮选区」。", "annotationEmpty"));
      return;
    }
    for (const entry of entries) {
      const row = make("article", "", "annotationItem");
      const meta = make("div", (entry.kind === "highlight" ? "高亮" : "书签") + " · " + entry.label, "annotationMeta");
      const go = button(entry.title, () => jump(entry));
      go.className = "annotationJump"; go.title = "定位到原文";
      row.append(meta, go);
      if (entry.quote && entry.title !== entry.quote.slice(0, 70)) row.append(make("blockquote", entry.quote));
      if (entry.note) row.append(make("p", entry.note));
      const controls = make("div", "", "annotationActions");
      controls.append(button("编辑", () => edit(entry)), button("移除", () => remove(entry)));
      row.append(controls); list.append(row);
    }
  }

  function paintPage(page) {
    const view = viewer.getPageView(page - 1);
    if (!view) return;
    view.div.querySelector(":scope > .savedHighlightLayer")?.remove();
    const rects = byPage.get(page);
    if (!rects || !view.canvas) return;
    const layer = make("div", "", "savedHighlightLayer");
    layer.setAttribute("aria-hidden", "true");
    for (const rect of rects) {
      const part = make("i");
      for (const [prop, value] of Object.entries(projectRect(view.viewport, rect))) part.style[prop] = value + "%";
      layer.append(part);
    }
    view.div.append(layer);
  }
  function paint() {
    if (!fingerprint) return;
    if (isPdf()) {
      for (const layer of el("viewer").querySelectorAll(".savedHighlightLayer")) layer.remove();
      for (const page of byPage.keys()) paintPage(page);
    } else {
      paintEbook(frameDoc(), entries, getLocation()?.href);
    }
  }
  function schedulePaint() {
    if (paintFrame) return;
    paintFrame = requestAnimationFrame(() => { paintFrame = 0; paint(); });
  }
  bus.on("pagerendered", ({ pageNumber }) => { if (isPdf() && byPage.has(pageNumber)) paintPage(pageNumber); });
  for (const event of ["rotationchanging", "scalechanging"]) bus.on(event, schedulePaint);

  async function refresh() {
    const serial = ++loadSerial, book = fingerprint;
    try {
      const values = await listEntries(book);
      if (serial !== loadSerial || book !== fingerprint) return;
      entries = values.sort((a,b) => b.created - a.created);
      byPage.clear();
      for (const entry of entries) {
        for (const {page, rects} of entry.anchor.pages || []) {
          if (!byPage.has(page)) byPage.set(page, []);
          for (const rect of rects) byPage.get(page).push(rect);
        }
      }
      renderList(); paint();
    } catch (error) { if (book === fingerprint) say("批注读取失败：" + error.message); }
  }
  changes.onmessage = event => { if (event.data === fingerprint && fingerprint) refresh(); };

  function reset() {
    loadSerial++; fingerprint = ""; lastChapter = ""; editing = null;
    entries = []; byPage.clear(); setCandidate(null);
    show(false); renderList();
  }
  return {
    open(info) { fingerprint = info.fingerprint; lastChapter = getLocation()?.href || ""; return refresh(); },
    reset,
    chapterChanged(location) {
      if (lastChapter === location.href) return;
      lastChapter = location.href; setCandidate(null); schedulePaint();
    },
    bindFrame(doc) {
      const style = doc.createElement("style");
      style.textContent = "::highlight(zpdf-annotation) {background-color:#f7d35b99;}";
      doc.head.append(style);
      bindReader(doc, doc);
      doc.addEventListener("keydown", shortcut);
    },
  };
}
