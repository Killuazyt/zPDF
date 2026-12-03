import CFI from "./vendor/epubcfi.mjs";
import { readPublication } from "./epub-archive.mjs";
import { readBookBytes } from "./book.mjs";
import { chapterText, rangeForMatch } from "./search-text.mjs";
export { getZip } from "./epub-archive.mjs";

const allowed = new Set(("a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup " +
  "dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li " +
  "main mark nav ol p pre q rb rp rt rtc ruby s samp section small span strong sub summary sup table tbody " +
  "td tfoot th thead time tr u ul var wbr").split(" "));
const dropped = new Set("script style link meta base iframe frame object embed form input button audio video source noscript template".split(" "));
const attrs = ["id","class","dir","lang","title","alt","colspan","rowspan","start","value"];
const safeFrame = `<!doctype html><html><head><meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; img-src blob: data:; style-src 'unsafe-inline'; font-src blob:; base-uri 'none'; form-action 'none'">
  </head><body></body></html>`;
const readStyle = `
  html { background:white; color:#202632; }
  body { box-sizing:border-box; max-width:48em; margin:0 auto; padding:2em clamp(1em,5vw,3em) 4em;
    font:1.1em/1.75 Georgia,"Microsoft YaHei",serif; overflow-wrap:break-word; }
  img, svg { max-width:100%; height:auto; } table { max-width:100%; }
  a { color:#28567c; } ::selection { background:#bddcef; }
  ::highlight(zpdf-search) { background:#ffcf68; color:#231b09; }
`;
function addStyle(doc, text) {
  const style = doc.createElement("style");
  style.textContent = text;
  doc.head.append(style);
}

// Construct fresh HTML from passive reading elements. Never navigate an iframe
// to an archive member or insert book-supplied markup as HTML in the host.
async function chapterContent(pub, section, urls) {
  const source = await pub.xml(section.path);
  const body = source.getElementsByTagNameNS("*","body")[0];
  if (!body) throw new Error("这章没有可显示的正文。");
  const doc = document.implementation.createHTMLDocument("");
  const cache = new Map();
  async function asset(ref, file) {
    if (/^data:image\/(png|gif|jpeg|webp|avif);base64,/i.test(ref || "")) return ref;
    const path = pub.resolveHref(ref, file).split("#")[0], item = pub.byPath.get(path);
    if (!item || !/^(image\/(jpeg|png|gif|webp|svg\+xml|avif|bmp)|font\/[\w-]+|application\/(vnd.ms-opentype|font-woff2?|x-font-ttf|x-font-otf|octet-stream))$/i.test(item.type)) return "";
    if (!cache.has(path)) cache.set(path, (async () => {
      const bytes = await pub.asset(path);
      const url = URL.createObjectURL(new Blob([bytes], {type:item.type}));
      urls.push(url);
      return url;
    })());
    return cache.get(path);
  }
  async function rewriteCss(css, file) {
    // @import stylesheets cannot fetch in the child CSP. Only declared local
    // image/font URLs get a blob URL, including assets relative to a CSS file.
    const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/gi;
    let out = "", from = 0;
    for (const match of css.matchAll(pattern)) {
      const ref = (match[1] ?? match[2] ?? match[3]).trim();
      const url = await asset(ref, file);
      out += css.slice(from, match.index) + (url ? 'url("' + url + '")' : "none");
      from = match.index + match[0].length;
    }
    return out + css.slice(from);
  }
  async function copy(input, parent) {
    if (input.nodeType === Node.TEXT_NODE || input.nodeType === Node.CDATA_SECTION_NODE) {
      parent.append(doc.createTextNode(input.nodeValue)); return;
    }
    if (input.nodeType !== Node.ELEMENT_NODE) return;
    let tag = input.localName.toLowerCase();
    if (dropped.has(tag)) return;
    if (tag === "svg") {
      const image = input.getElementsByTagNameNS("*", "image")[0];
      const img = doc.createElement("img");
      if (image) {
        const url = await asset(image.getAttribute("href") || image.getAttribute("xlink:href"), section.path);
        if (url) img.src = url;
      } else {
        // SVG rendered in image mode cannot execute scripts or navigate.
        const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(input)], {type:"image/svg+xml"}));
        urls.push(url); img.src = url;
      }
      parent.append(img); return;
    }
    const el = doc.createElement(allowed.has(tag) ? tag : "span");
    for (const name of attrs) if (input.hasAttribute(name)) el.setAttribute(name, input.getAttribute(name));
    if (input.hasAttribute("style")) el.style.cssText = await rewriteCss(input.getAttribute("style"), section.path);
    if (tag === "a") {
      const dest = pub.resolveHref(input.getAttribute("href"), section.path);
      if (dest) { el.dataset.chapterLink = dest; el.href = "#"; }
    }
    if (tag === "img") {
      const url = await asset(input.getAttribute("src"), section.path);
      if (url) el.src = url;
      for (const dim of ["width","height"]) if (/^\d{1,5}$/.test(input.getAttribute(dim))) el.setAttribute(dim,input.getAttribute(dim));
    }
    parent.append(el);
    for (const child of input.childNodes) await copy(child, el);
  }
  const styles = [];
  for (const el of source.querySelectorAll("style,link")) {
    if (el.localName === "style") styles.push(await rewriteCss(el.textContent, section.path));
    else if ((el.getAttribute("rel")||"").toLowerCase().split(/\s+/).includes("stylesheet")) {
      const file = pub.resolveHref(el.getAttribute("href"), section.path);
      if (pub.byPath.get(file)?.type === "text/css") styles.push(await rewriteCss(await pub.read(file), file));
    }
  }
  for (const child of body.childNodes) await copy(child, doc.body);
  return {body:doc.body, styles, lang:source.documentElement.getAttribute("xml:lang") || source.documentElement.getAttribute("lang") || "",
    className:body.getAttribute("class") || "", dir:body.getAttribute("dir") || source.documentElement.getAttribute("dir") || ""};
}

function locate(doc, base) {
  const bounds = doc.body.getBoundingClientRect();
  const x = Math.max(1,Math.min(doc.documentElement.clientWidth/2, bounds.left + bounds.width/2));
  // Chrome snaps a caret in the margin to the nearest text on the same line.
  const r = doc.caretRangeFromPoint(x, 3);
  if (!r || !doc.body.contains(r.startContainer)) return "";
  return new CFI(r,base).toString();
}
function restore(doc, cfi) {
  if (!cfi) return;
  try {
    const r = new CFI(cfi).toRange(doc);
    if (!r) return;
    const rect = r.getBoundingClientRect();
    if (rect.height) doc.defaultView.scrollBy(0, rect.top-3);
    else (r.startContainer.parentElement || doc.body).scrollIntoView();
  } catch { /* A changed or obsolete locator falls back to the chapter start. */ }
}
const clampSize = value => Math.min(200,Math.max(70, Number(value) || 100));

export async function openEpub({info, data, container, signal, onFrame = () => {}, onLocation = () => {}, onSelection = () => {}, onError = () => {}}) {
  const key = "epub-position/" + info.fingerprint;
  let prior = {};
  try { prior = JSON.parse(localStorage.getItem(key)) || {}; } catch { /* Storage may be unavailable. */ }
  const pub = await readPublication(data ?? await readBookBytes(info, signal), signal);
  signal?.throwIfAborted();
  let size = clampSize(prior.fontSize), index = -1, frame, urls = [], renderId = 0, closed = false, scrollTimer;
  const release = list => list.forEach(url => URL.revokeObjectURL(url));
  function save() {
    const doc = frame?.contentDocument, section = pub.sections[index];
    if (!doc || !section) return;
    const cfi = locate(doc, section.cfiBase);
    const entries = pub.chapters.filter(ch => ch.href.split("#")[0] === section.path);
    let active = entries.find(ch => ch.href === section.path);
    for (const entry of entries) {
      const hash = entry.href.indexOf("#");
      if (hash < 0) continue;
      let fragment = entry.href.slice(hash + 1);
      try { fragment = decodeURIComponent(fragment); } catch { /* Literal fragment. */ }
      const target = doc.getElementById(fragment);
      if (target && target.getBoundingClientRect().top < 12) active = entry;
    }
    const loc = {chapter:active?.label || section.label, href:section.path,
      tocHref:active?.href || section.path, cfi,cfiBase:section.cfiBase,fontSize:size,index,count:pub.sections.length};
    try { localStorage.setItem(key,JSON.stringify(loc)); } catch { /* Read-only profile. */ }
    onLocation(loc);
    return cfi;
  }
  function clearFrame() {
    clearTimeout(scrollTimer);
    frame?.remove();
    frame = null;
    release(urls); urls = [];
  }
  function destroy() {
    if (closed) return;
    closed = true; renderId++;
    save(); clearFrame();
    signal?.removeEventListener("abort", destroy);
    window.removeEventListener("pagehide", save);
  }
  signal?.addEventListener("abort", destroy, {once:true});
  window.addEventListener("pagehide", save);

  async function go(target, cfi = "", isCurrent = () => true) {
    if (closed) return;
    const hash = target.indexOf("#");
    const path = hash < 0 ? target : target.slice(0,hash);
    const idx = pub.sections.findIndex(s => s.path === path);
    if (idx < 0) return;
    const id = ++renderId, section = pub.sections[idx], freshUrls = [];
    const superseded = () => closed || id !== renderId || !isCurrent();
    let nextFrame;
    try {
      if (idx !== index || !frame) {
        const content = await chapterContent(pub,section,freshUrls);
        if (superseded()) return;
        nextFrame = document.createElement("iframe");
        nextFrame.title = section.label;
        nextFrame.setAttribute("sandbox","allow-same-origin");
        nextFrame.style.cssText = "border:0;width:100%;height:100%;display:block;background:white";
        const loaded = new Promise(resolve => nextFrame.addEventListener("load",resolve,{once:true}));
        nextFrame.srcdoc = safeFrame;
        container.append(nextFrame);
        await loaded;
        if (superseded()) return;
        clearFrame();
        frame = nextFrame; nextFrame = null; urls = freshUrls; index = idx;
        const doc = frame.contentDocument;
        onFrame(doc);
        doc.title = section.label;
        doc.documentElement.lang = content.lang;
        if (content.dir === "ltr" || content.dir === "rtl") doc.documentElement.dir = content.dir;
        addStyle(doc,readStyle);
        for (const css of content.styles) addStyle(doc,css);
        doc.body.className = content.className;
        doc.body.append(...Array.from(content.body.childNodes, node => doc.importNode(node,true)));
        addStyle(doc,"html {overflow-y:auto !important} body {max-width:48em} img {max-width:100%;object-fit:contain}");
        doc.documentElement.style.zoom = size + "%";
        const ownFrame = frame;
        const report = () => {
          if (closed || frame !== ownFrame) return;
          const sel = doc.getSelection();
          const text = sel?.toString().trim();
          if (!text || !sel.rangeCount) { onSelection("",null); return; }
          const rect = sel.getRangeAt(0).getBoundingClientRect(), host = ownFrame.getBoundingClientRect();
          onSelection(text,new DOMRect(host.left+rect.left,host.top+rect.top,rect.width,rect.height));
        };
        doc.addEventListener("pointerup", () => setTimeout(report));
        doc.addEventListener("keyup", event => {
          if (event.shiftKey || event.key === "Shift" ||
              ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")) report();
        });
        doc.addEventListener("selectionchange", () => { if (doc.getSelection()?.isCollapsed) report(); });
        doc.addEventListener("click", event => {
          const link = event.target.closest?.("a[data-chapter-link]");
          if (link) { event.preventDefault(); go(link.dataset.chapterLink).catch(e => onError(e.message)); }
        });
        doc.addEventListener("scroll", () => {
          onSelection("",null);
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(save,120);
        });
        // Image geometry and embedded fonts may settle after DOM insertion.
        if (cfi || hash >= 0) await Promise.all([
          doc.fonts.ready, ...Array.from(doc.images, img => img.decode().catch(() => {}))]);
        if (superseded()) return;
        onSelection("",null);
      }
      const doc = frame.contentDocument;
      if (cfi) restore(doc,cfi);
      else if (hash >= 0) {
        let anchor = target.slice(hash+1);
        try { anchor = decodeURIComponent(anchor); } catch { /* Literal fragment. */ }
        doc.getElementById(anchor)?.scrollIntoView();
      } else doc.defaultView.scrollTo(0,0);
      save();
    } finally {
      nextFrame?.remove();
      if (freshUrls !== urls) release(freshUrls);
    }
  }
  try {
    const first = pub.sections.find(s => s.path === prior.href) || pub.sections[0];
    await go(first.path, prior.href === first.path ? prior.cfi : "");
    signal?.throwIfAborted();
  } catch (error) { destroy(); throw error; }
  return {title:pub.title || info.name, chapters:pub.chapters, getCover:pub.getCover, go, destroy,
    sections: pub.sections.map(({path,label}) => ({path,label})),
    async searchText(sectionIndex) {
      const source = await pub.xml(pub.sections[sectionIndex].path);
      return chapterText(source.getElementsByTagNameNS("*","body")[0]).text;
    },
    clearSearchHit() { frame?.contentWindow.CSS.highlights.delete("zpdf-search"); },
    async showSearchHit(sectionIndex, hit, isCurrent) {
      if (sectionIndex !== index) await go(pub.sections[sectionIndex].path,"",isCurrent);
      else renderId++;
      if (closed || index !== sectionIndex || !isCurrent()) return;
      const doc = frame.contentDocument;
      const range = rangeForMatch(doc, chapterText(doc.body,true).nodes, hit);
      if (!range) return;
      const win = frame.contentWindow;
      win.CSS.highlights.set("zpdf-search",new win.Highlight(range));
      win.scrollBy(0,range.getBoundingClientRect().top - win.innerHeight*.32);
    },
    previous:() => index > 0 && go(pub.sections[index-1].path),
    next:() => index < pub.sections.length-1 && go(pub.sections[index+1].path),
    setFontSize(value) {
      if (!frame) return;
      const doc = frame.contentDocument, cfi = locate(doc,pub.sections[index].cfiBase);
      size = clampSize(value);
      doc.documentElement.style.zoom = size+"%";
      restore(doc,cfi); save();
    }
  };
}
