let zipReady;
export function getZip() {
  if (!zipReady) zipReady = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("./vendor/jszip.min.js", import.meta.url).href;
    script.onload = () => resolve(window.JSZip);
    script.onerror = () => { zipReady = null; reject(new Error("未能加载本地电子书解压组件。")); };
    document.head.append(script);
  });
  return zipReady;
}

const base = "https://epub.invalid/";
function resolveHref(ref, relativeTo = "") {
  if (!ref || /^(?:[a-z][\w+.-]*:|\/\/)|[\\\u0000-\u001f]/i.test(ref.trim())) return "";
  try {
    const url = new URL(ref, new URL(relativeTo.split("/").map(encodeURIComponent).join("/"), base));
    if (url.origin !== new URL(base).origin) return "";
    return decodeURIComponent(url.pathname.slice(1)) + url.hash;
  } catch { return ""; }
}

const children = (node, tag) => Array.from(node?.children || []).filter(e => e.localName === tag);
const elements = (node, tag) => Array.from(node.getElementsByTagNameNS("*", tag));
const words = (el, attr) => (el?.getAttribute(attr) || "").split(/\s+/);
function parseXml(text) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagNameNS("*", "parsererror").length) throw new Error("EPUB 文档结构损坏，无法解析。");
  return doc;
}
const decode = buffer => {
  const bytes = new Uint8Array(buffer);
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" :
    bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding).decode(bytes);
};

// Limit actual inflated output as well as the size declared by the ZIP header.
function inflate(file, limit, signal) {
  if (!file || file.dir) throw new Error("EPUB 缺少所需文件。");
  signal?.throwIfAborted();
  if (file._data?.uncompressedSize > limit) throw new Error("EPUB 中的单个资源过大。");
  return new Promise((resolve, reject) => {
    const stream = file.internalStream("uint8array"), chunks = [];
    let length = 0;
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const abort = () => { stream.pause(); cleanup(); reject(signal.reason); };
    signal?.addEventListener("abort", abort, {once:true});
    stream.on("data", chunk => {
      length += chunk.length;
      if (length > limit) { stream.pause(); cleanup(); reject(new Error("EPUB 中的单个资源过大。")); }
      else chunks.push(chunk);
    }).on("error", error => { cleanup(); reject(error); }).on("end", () => {
      cleanup();
      const result = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
      resolve(result);
    }).resume();
  });
}

export async function readPublication(data, signal) {
  const Zip = await getZip();
  let zip;
  try { zip = await Zip.loadAsync(data); }
  catch { throw new Error("无法解压电子书，文件可能已损坏或受到保护。"); }
  const read = async (file, limit = 12*1024*1024) => decode(await inflate(zip.file(file), limit, signal));
  const xml = async file => parseXml(await read(file));
  if (zip.file("META-INF/encryption.xml")) {
    const enc = await xml("META-INF/encryption.xml");
    const allowedFonts = new Set(["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"]);
    if (elements(enc, "EncryptedData").some(el =>
      !allowedFonts.has(elements(el, "EncryptionMethod")[0]?.getAttribute("Algorithm"))))
      throw new Error("这本 EPUB 受 DRM 保护，请打开无 DRM 的版本。");
  }
  const container = await xml("META-INF/container.xml");
  const packagePath = elements(container, "rootfile")[0]?.getAttribute("full-path");
  if (!packagePath) throw new Error("EPUB 缺少书目文件。");
  const opf = await xml(packagePath);
  const spine = elements(opf, "spine")[0];
  if (!spine) throw new Error("EPUB 缺少阅读顺序。");
  if (elements(opf, "meta").some(el => el.getAttribute("property") === "rendition:layout" &&
      el.textContent.trim() === "pre-paginated" || el.getAttribute("name") === "fixed-layout" &&
      el.getAttribute("content") === "true") ||
      children(spine, "itemref").some(el => words(el,"properties").includes("rendition:layout-pre-paginated")))
    throw new Error("这本 EPUB 使用固定版式，目前支持可调整字号的流式 EPUB。");
  const byId = new Map(), byPath = new Map();
  for (const el of elements(opf, "item")) {
    const item = { path:resolveHref(el.getAttribute("href"), packagePath),
      type:el.getAttribute("media-type") || "", properties:words(el, "properties") };
    if (item.path) { byId.set(el.id || el.getAttribute("id"), item); byPath.set(item.path, item); }
  }
  const spineIndex = [...spine.parentElement.children].indexOf(spine);
  const sections = children(spine, "itemref").map((el, i) => {
    const item = byId.get(el.getAttribute("idref"));
    if (!item || !/^(application\/xhtml\+xml|text\/html)$/.test(item.type)) return null;
    return { ...item, cfiBase:"/" + 2*(spineIndex+1) + "/" + 2*(i+1) };
  }).filter(Boolean);
  if (!sections.length) throw new Error("EPUB 未包含可阅读的章节。");
  const paths = new Set(sections.map(section => section.path));
  const chapters = [];
  function addChapter(label, ref, file, depth) {
    const href = resolveHref(ref, file);
    if (label?.trim() && paths.has(href.split("#")[0])) chapters.push({label:label.trim(),href,depth});
  }
  const navFile = [...byId.values()].find(el => el.properties.includes("nav"));
  const ncx = byId.get(spine.getAttribute("toc")) || [...byId.values()].find(el => el.type === "application/x-dtbncx+xml");
  if (navFile && zip.file(navFile.path)) {
    const navXml = await xml(navFile.path);
    const nav = elements(navXml, "nav").find(el =>
      words(el,"epub:type").includes("toc") || words(el,"role").includes("doc-toc"));
    for (const a of nav ? elements(nav, "a") : []) {
      let depth = 0;
      for (let p = a.parentElement; p && p !== nav; p = p.parentElement) if (p.localName === "ol") depth++;
      addChapter(a.textContent, a.getAttribute("href"), navFile.path, Math.max(0,depth-1));
    }
  }
  if (!chapters.length && ncx && zip.file(ncx.path)) {
    for (const point of elements(await xml(ncx.path), "navPoint")) {
      let depth = 0;
      for (let p=point.parentElement; p; p=p.parentElement) if (p.localName === "navPoint") depth++;
      addChapter(children(point,"navLabel")[0]?.textContent, children(point,"content")[0]?.getAttribute("src"), ncx.path, depth);
    }
  }
  for (const [i,section] of sections.entries()) {
    section.label = chapters.find(ch => ch.href.split("#")[0] === section.path)?.label || "第 " + (i+1) + " 节";
  }
  if (!chapters.length) chapters.push(...sections.map(s => ({href:s.path,label:s.label,depth:0})));
  const title = elements(opf, "title")[0]?.textContent.trim();
  const asset = path => inflate(zip.file(path), 48*1024*1024, signal);
  const coverId = elements(opf,"meta").find(el => el.getAttribute("name")?.toLowerCase() === "cover")?.getAttribute("content");
  const guide = elements(opf,"reference").find(el => words(el,"type").includes("cover"));
  const coverCandidates = new Set([
    [...byId.values()].find(item => item.properties.includes("cover-image")),
    byId.get(coverId),
    byPath.get(resolveHref(guide?.getAttribute("href"),packagePath).split("#")[0]),
    byId.get("cover"), byId.get("cover-image"),
    /(?:^|\/)(?:cover|titlepage)(?:[_-]?page)?\.(?:x?html|svg)$/i.test(sections[0].path) ? sections[0] : null,
  ].filter(Boolean));

  async function coverBlob(item, depth = 0) {
    if (!item || depth > 2) return null;
    if (/^image\/(?:jpeg|png|gif|bmp|webp|avif)$/.test(item.type))
      return new Blob([await asset(item.path)],{type:item.type});
    const svg = item.type === "image/svg+xml";
    if (!svg && !/^(?:application\/xhtml\+xml|text\/html)$/.test(item.type)) return null;
    const doc = await xml(item.path);
    // EPUB 2 commonly wraps its cover bitmap in a standalone SVG or a
    // cover.xhtml containing svg:image. All references resolve inside the ZIP.
    for (const el of doc.querySelectorAll("img,image")) {
      const ref = el.getAttribute("src") || el.getAttribute("href") || el.getAttribute("xlink:href");
      const target = byPath.get(resolveHref(ref,item.path).split("#")[0]);
      if (target && target !== item) {
        const blob = await coverBlob(target, depth + 1);
        if (blob) return blob;
      }
    }
    const graphic = svg ? doc.documentElement : elements(doc,"svg")[0];
    if (graphic?.localName === "svg")
      return new Blob([new XMLSerializer().serializeToString(graphic)],{type:"image/svg+xml"});
    return null;
  }
  async function getCover() {
    for (const item of coverCandidates) {
      try {
        const image = await coverBlob(item);
        if (image) return image;
      } catch (error) { if (signal?.aborted) throw error; }
    }
    return null;
  }
  return { sections, chapters, title, xml, read, resolveHref, byPath, asset, getCover };
}
