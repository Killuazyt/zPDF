import { getZip } from "./epub-archive.mjs";
import { MOBI } from "./vendor/foliate-js/mobi.js";

const xhtml = "http://www.w3.org/1999/xhtml";
const escapeXml = value => String(value ?? "")
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  .replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]);
const chapterPath = index => `chapter-${index + 1}.xhtml`;

function decodeText(bytes) {
  const little = bytes[0] === 255 && bytes[1] === 254;
  const big = bytes[0] === 254 && bytes[1] === 255;
  let encoding = little ? "utf-16le" : big ? "utf-16be" : "";
  if (!encoding) {
    const sample = bytes.subarray(0, 4096);
    let even = 0, odd = 0, littleLineEnd = false, bigLineEnd = false;
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) i % 2 ? odd++ : even++;
      if (i % 2 === 0 && i + 1 < sample.length) {
        littleLineEnd ||= (sample[i] === 10 || sample[i] === 13) && sample[i + 1] === 0;
        bigLineEnd ||= sample[i] === 0 && (sample[i + 1] === 10 || sample[i + 1] === 13);
      }
    }
    if (littleLineEnd !== bigLineEnd && bytes.length % 2 === 0) encoding = littleLineEnd ? "utf-16le" : "utf-16be";
    else if (odd > sample.length / 8 && even < odd / 4) encoding = "utf-16le";
    else if (even > sample.length / 8 && odd < even / 4) encoding = "utf-16be";
  }
  try {
    if (encoding) return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { return new TextDecoder("gb18030", { fatal: true }).decode(bytes); }
  } catch { throw new Error("无法识别文本编码，请将文件另存为 UTF-8 再打开。"); }
}

function textBook(bytes, title, signal) {
  const text = decodeText(bytes);
  if (!text.trim()) throw new Error("文本文件没有可阅读的内容。");
  if (text.includes("\0")) throw new Error("文件包含二进制数据，请检查文件格式或文本编码。");
  const heading = /^(?:第[零〇○一二两三四五六七八九十百千万亿\d０-９]+[章节卷篇回部集]|序章|楔子|引言|前言|后记|尾声|番外|(?:chapter|part|book)\s+[\w-]+\b|(?:preface|prologue|epilogue)\b)/i;
  const chapters = [];
  let label = title, paragraphs = [], size = 0;
  function flush() {
    if (paragraphs.length) chapters.push({ label, body: paragraphs.join("\n") });
    paragraphs = [];
    size = 0;
  }
  for (const line of text.split(/\r\n?|\n/)) {
    signal?.throwIfAborted();
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.length <= 96 && heading.test(trimmed)) {
      flush();
      label = trimmed;
      paragraphs.push(`<h1>${escapeXml(label)}</h1>`);
    } else {
      if (size > 64000) flush();
      paragraphs.push(`<p>${escapeXml(line)}</p>`);
    }
    size += line.length;
  }
  flush();
  return { title, language: /[\u3400-\u9fff]/u.test(text.slice(0, 8000)) ? "zh" : "und", chapters };
}

const allowedTags = new Set("p div section article blockquote h1 h2 h3 h4 h5 h6 span em b strong i u s small big code pre sub sup ruby rt rp ol ul li dl dt dd table caption thead tbody tfoot tr th td figure figcaption hr br a img".split(" "));
const ignoredTags = new Set("script style link meta base iframe object embed form input button textarea noscript head audio video source track template".split(" "));

function kindleHeader(bytes) {
  if (bytes.length < 86) throw new Error("Kindle 文件头不完整。");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(76);
  const signature = new TextDecoder().decode(bytes.subarray(60, 68));
  if (!count || 78 + count * 8 > bytes.length) throw new Error("Kindle 文件的记录表不完整。");
  let previous = 78 + count * 8;
  for (let i = 0; i < count; i++) {
    const offset = view.getUint32(78 + i * 8);
    if (offset < previous || offset > bytes.length) throw new Error("Kindle 文件的记录位置无效。");
    previous = offset;
  }
  const header = view.getUint32(78);
  if (header + 16 > bytes.length) throw new Error("Kindle 文档头不完整。");
  if (["BOOKMOBI", "TEXtREAd"].includes(signature) && view.getUint16(header + 12))
    throw new Error("这本 Kindle 图书受 DRM 保护，请选择无 DRM 的版本。");
  if (signature !== "BOOKMOBI") throw new Error("此文件不是支持的 MOBI 或 AZW3 图书。");
}

function imageFormat(bytes) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "png";
  const magic = String.fromCharCode(...bytes.subarray(0, 12));
  if (magic.startsWith("GIF87a") || magic.startsWith("GIF89a")) return "gif";
  if (magic.startsWith("RIFF") && magic.endsWith("WEBP")) return "webp";
}

async function kindleBook(bytes, fallback, signal) {
  kindleHeader(bytes);
  const mobi = new MOBI({ unzlib: data => new Response(new Blob([data]).stream()
    .pipeThrough(new DecompressionStream("deflate"))).arrayBuffer() });
  let book;
  try {
    book = await mobi.open(new Blob([bytes]));
    if (book.rendition?.layout === "pre-paginated") throw new Error("暂不支持固定版式的 Kindle 图书。");
    const docs = new Map(), outputIndex = new Map();
    for (const [i, section] of book.sections.entries()) {
      signal?.throwIfAborted();
      if (!section.createDocument) continue;
      const doc = await section.createDocument();
      if (!doc.body || doc.querySelector("parsererror")) throw new Error("Kindle 章节内容损坏。");
      outputIndex.set(i, docs.size);
      docs.set(i, doc);
    }
    if (!docs.size) throw new Error("Kindle 图书没有可阅读的章节。");
    const targets = new Map(), labels = new Map();
    let anchorId = 0;
    async function target(href) {
      if (!targets.has(href)) {
        let path = "";
        if (/^(?:filepos:\d+|kindle:pos:fid:[0-9a-v]+:off:[0-9a-v]+)$/i.test(href)) {
          const dest = await book.resolveHref(href);
          if (dest && docs.has(dest.index)) {
            path = chapterPath(outputIndex.get(dest.index));
            const el = dest.anchor?.(docs.get(dest.index));
            if (el) {
              if (!el.id) el.id = `zpdf-anchor-${++anchorId}`;
              path += "#" + encodeURIComponent(el.id);
            }
          }
        }
        targets.set(href, path);
      }
      return targets.get(href);
    }
    async function navigation(items) {
      const entries = [];
      for (const item of items ?? []) {
        signal?.throwIfAborted();
        const href = await target(item.href);
        const children = item.subitems ? await navigation(item.subitems) : [];
        if (href && item.label?.trim()) {
          entries.push({ href, label: item.label.trim(), children });
          if (!labels.has(href.split("#")[0])) labels.set(href.split("#")[0], item.label.trim());
        } else entries.push(...children);
      }
      return entries;
    }
    const toc = await navigation(book.toc);
    // Resolve all targets before serializing: a later chapter can link back to an
    // earlier one and Foliate resolves these byte offsets to actual DOM elements.
    for (const doc of docs.values()) for (const a of doc.querySelectorAll("a[filepos], a[href]"))
      await target(a.hasAttribute("filepos") ? "filepos:" + a.getAttribute("filepos") : a.getAttribute("href"));

    const resources = [], assetPaths = new Map();
    async function illustration(ref, depth = 0) {
      if (!ref || depth > 2) return "";
      if (assetPaths.has(ref)) return assetPaths.get(ref);
      const match = /^kindle:(embed|flow):([0-9a-v]+)(?:\?mime=[\w.+/-]+)?$/i.exec(ref);
      if (!match) return "";
      assetPaths.set(ref, "");
      const index = parseInt(match[2], 32);
      const data = match[1] === "flow" ? await book.loadFlow(index) : await mobi.loadResource(index - 1);
      const binary = new Uint8Array(data);
      const format = imageFormat(binary);
      let path = "";
      if (format) {
        path = `images/image-${resources.length}.${format}`;
        resources.push({ path, type: "image/" + format, data: binary });
      } else if (/svg/i.test(ref)) {
        // KF8 often uses a one-image SVG wrapper. Extract its embedded bitmap
        // without importing executable markup or resolving remote references.
        const wrapper = new DOMParser().parseFromString(mobi.decode(binary), "image/svg+xml");
        const img = wrapper.getElementsByTagNameNS("http://www.w3.org/2000/svg", "image")[0];
        if (img) path = await illustration(img.getAttribute("href") || img.getAttribute("xlink:href"), depth + 1);
      }
      assetPaths.set(ref, path);
      return path;
    }

    const serializer = new XMLSerializer(), chapters = [];
    for (const [i, doc] of docs) {
      signal?.throwIfAborted();
      const label = labels.get(chapterPath(outputIndex.get(i))) || doc.querySelector("h1,h2,h3")?.textContent.trim() || `第 ${chapters.length + 1} 节`;
      const clean = document.implementation.createDocument(xhtml, "body", null);
      async function copy(node, parent) {
        if (node.nodeType === 3 || node.nodeType === 4) {
          parent.append(clean.createTextNode(node.textContent));
          return;
        }
        if (node.nodeType !== 1) return;
        let tag = node.localName.toLowerCase();
        if (ignoredTags.has(tag)) return;
        if (tag === "image") tag = "img"; // SVG cover with a bitmap.
        let dest = parent;
        if (allowedTags.has(tag)) {
          dest = clean.createElementNS(xhtml, tag);
          if (node.id || node.getAttribute("name")) dest.id = node.id || node.getAttribute("name");
          for (const attr of ["lang", "dir", "colspan", "rowspan", "alt", "title"])
            if (node.hasAttribute(attr)) dest.setAttribute(attr, node.getAttribute(attr));
          if (tag === "img") {
            const ref = node.hasAttribute("recindex")
              ? "kindle:embed:" + Number(node.getAttribute("recindex")).toString(32)
              : node.getAttribute("src") || node.getAttribute("href") || node.getAttribute("xlink:href");
            let path;
            try { path = await illustration(ref); } catch { /* Keep alternate text if one image is damaged. */ }
            if (!path) {
              if (dest.hasAttribute("alt")) parent.append(clean.createTextNode(dest.getAttribute("alt")));
              return;
            }
            dest.setAttribute("src", path);
          }
          if (tag === "a") {
            const ref = node.hasAttribute("filepos") ? "filepos:" + node.getAttribute("filepos") : node.getAttribute("href") || "";
            const href = ref.startsWith("#") ? ref : targets.get(ref);
            if (href) dest.setAttribute("href", href);
          }
          parent.append(dest);
        } else if (node.id) {
          const marker = clean.createElementNS(xhtml, "span");
          marker.id = node.id;
          parent.append(marker);
        }
        for (const child of node.childNodes) await copy(child, dest);
      }
      for (const child of doc.body.childNodes) await copy(child, clean.documentElement);
      chapters.push({ label, body: [...clean.documentElement.childNodes].map(node => serializer.serializeToString(node)).join("") });
      docs.delete(i);
    }
    signal?.throwIfAborted();
    // The Kindle cover may be a separate EXTH image that never appears in a
    // chapter. If it also appears inline, mark that same package resource.
    try {
      const cover = await book.getCover?.();
      if (cover) {
        const data = new Uint8Array(await cover.arrayBuffer());
        const format = imageFormat(data);
        if (format) {
          const existing = resources.find(resource => data.length === resource.data.length &&
            data.every((byte, index) => byte === resource.data[index]));
          if (existing) existing.cover = true;
          else resources.push({ path: `images/cover.${format}`, type: "image/" + format, data, cover: true });
        }
      }
    } catch { /* A missing cover record does not prevent reading the text. */ }
    return { chapters, toc, resources, title: book.metadata?.title || fallback, language: book.metadata?.language || "und" };
  } finally { book?.destroy?.(); }
}

// Use the same offline rendering and CFI persistence as EPUB. The generated
// archive exists only in memory; names and identifiers are stable across opens.
export async function asEpub(info, input, signal) {
  signal?.throwIfAborted();
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const format = (info.format || info.name.split(".").pop()).toLowerCase();
  const title = info.name.replace(/\.[^.]+$/, "") || info.name;
  let book;
  if (format === "txt") book = textBook(bytes, title, signal);
  else if (["mobi", "azw3"].includes(format)) {
    try { book = await kindleBook(bytes, title, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if (/[\u3400-\u9fff]/u.test(error.message)) throw error;
      throw new Error("无法读取 Kindle 图书，文件可能损坏或采用了不支持的格式。", { cause: error });
    }
  } else throw new Error("不支持此图书格式。");

  const Zip = await getZip(), zip = new Zip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const ns = `xmlns="${xhtml}"`;
  const manifest = [], spine = [];
  for (const [index, chapter] of book.chapters.entries()) {
    signal?.throwIfAborted();
    const path = chapterPath(index);
    zip.file("OEBPS/" + path, `<html ${ns}><head><title>${escapeXml(chapter.label)}</title></head><body>${chapter.body}</body></html>`);
    manifest.push(`<item id="c${index}" href="${path}" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="c${index}"/>`);
  }
  for (const [index, resource] of (book.resources ?? []).entries()) {
    zip.file("OEBPS/" + resource.path, resource.data);
    manifest.push(`<item id="r${index}" href="${resource.path}" media-type="${resource.type}"${resource.cover ? ' properties="cover-image"' : ""}/>`);
  }
  const toc = book.toc?.length ? book.toc : book.chapters.map((chapter, index) => ({ label: chapter.label, href: chapterPath(index) }));
  function list(items) {
    return "<ol>" + items.map(item => `<li><a href="${escapeXml(item.href)}">${escapeXml(item.label)}</a>${item.children?.length ? list(item.children) : ""}</li>`).join("") + "</ol>";
  }
  zip.file("OEBPS/nav.xhtml", `<html ${ns} xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目录</title></head><body><nav epub:type="toc">${list(toc)}</nav></body></html>`);
  zip.file("OEBPS/book.opf", `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${escapeXml(info.fingerprint || title)}</dc:identifier><dc:title>${escapeXml(book.title)}</dc:title><dc:language>${escapeXml(book.language)}</dc:language><meta property="dcterms:modified">2000-01-01T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>${manifest.join("")}</manifest><spine>${spine.join("")}</spine></package>`);
  signal?.throwIfAborted();
  const result = await zip.generateAsync({ type: "uint8array" });
  signal?.throwIfAborted();
  return result;
}
