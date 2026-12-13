import { rpc } from "./bridge.mjs";
import { wordSeparator } from "./ocr-text.mjs";
import { readingLines } from "./ocr-layout.mjs";

export function nativePageText(content) {
  let text = "";
  const parts = [];
  for (const item of content.items) {
    if (typeof item.str !== "string") continue;
    const start = text.length;
    text += item.str;
    if (item.str) parts.push({start,end:text.length,item,style:content.styles?.[item.fontName]});
    if (item.hasEOL) text += "\n";
  }
  return {text,parts};
}

export function ocrPageText(data) {
  let text = "";
  const parts = [];
  for (const line of readingLines(data)) {
    let last = "";
    for (const item of line.words) {
      if (!item.text) continue;
      text += wordSeparator(last, item);
      const start = text.length;
      text += item.text;
      parts.push({start,end:text.length,item});
      last = item.text;
    }
    text += "\n";
  }
  return {text,parts};
}

export function nativeIsReadable(text) {
  const bad = text.match(/[\uFFFD\uE000-\uF8FF]/g)?.length || 0;
  return (text.match(/[\p{L}\p{N}]/gu)?.length || 0) >= 12 && bad / text.length < .15;
}

// Keep geometry in PDF coordinates. PDF.js applies the page crop, zoom and
// rotation again when it paints the active result.
export function nativeQuad({item,style}, from, to) {
  const [a,b,c,d,x,y] = item.transform;
  const font = Math.hypot(c,d) || item.height || 1;
  const vertical = !!style?.vertical;
  const angle = Math.atan2(b,a) + (vertical ? Math.PI/2 : 0);
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const width = vertical ? item.height : item.width;
  if (item.dir === "rtl") [from,to] = [1-to,1-from];
  const ascent = font*(style?.ascent ?? .85);
  const pt = (fraction,height) => [x+dx*width*fraction-dy*height,y+dy*width*fraction+dx*height];
  return [pt(from,ascent),pt(to,ascent),pt(to,ascent-font),pt(from,ascent-font)];
}

export function createPdfSearch(doc, fingerprint, language) {
  const query = page => ({fingerprint,language,page});
  const cached = new Set(), missing = new Set(), unreadable = new Set();
  const textCache = new Map();
  let cacheLength = 0;
  let syncId = 0;
  async function syncCache() {
    const id = ++syncId;
    try {
      const pages = await rpc("ocr/cached-pages",{fingerprint,language});
      if (id !== syncId) return false;
      cached.clear();
      for (const page of pages) cached.add(page);
      return true;
    } catch { return false; } // Native text remains available without an OCR language pack.
  }
  async function read(page, forceOcr = false, source) {
    let ocr;
    if (source === "ocr" || (source !== "native" && cached.has(page))) {
      try { ocr = await rpc("ocr/cached",query(page)); } catch { /* Try native text below. */ }
    }
    if (!ocr && forceOcr) ocr = await rpc("ocr",query(page));
    if (ocr?.revision || ocr?.lines?.some(line => line.words.some(w => w.text))) {
      cached.add(page); missing.delete(page); unreadable.delete(page);
      return {...ocrPageText(ocr),ocr};
    }
    if (source === "ocr") throw new Error("识别缓存已变更，请重新查找。");
    const pdfPage = await doc.getPage(page);
    let native;
    try {native=nativePageText(await pdfPage.getTextContent());}
    catch(error) {missing.add(page); throw error;}
    unreadable.delete(page);
    if (nativeIsReadable(native.text)) missing.delete(page);
    else if (ocr || forceOcr) { unreadable.add(page); missing.delete(page); }
    else missing.add(page);
    return native;
  }
  async function quads(page,hit) {
    const data = await read(page,false,hit.source);
    const viewport = (await doc.getPage(page)).getViewport({scale:1});
    const result = [];
    for (const part of data.parts) {
      if (part.end <= hit.start || part.start >= hit.end) continue;
      const len = part.end-part.start;
      const from = Math.max(0,(hit.start-part.start)/len), to = Math.min(1,(hit.end-part.start)/len);
      let quad;
      if (data.ocr) {
        const {x,y,width,height} = part.item;
        const point = (fraction,row) => viewport.convertToPdfPoint(
          (x+width*fraction)*viewport.width/data.ocr.width,(y+height*row)*viewport.height/data.ocr.height);
        quad = [point(from,0),point(to,0),point(to,1),point(from,1)];
      } else quad = nativeQuad(part,from,to);
      quad.run = part.item.str ?? part.item.text;
      quad.from = Math.max(0,hit.start-part.start);
      quad.to = Math.min(len,hit.end-part.start);
      result.push(quad);
    }
    return result;
  }
  async function text(page, force) {
    const prior = textCache.get(page);
    if (!force && prior && prior.cached === cached.has(page)) return prior;
    const data = await read(page, force);
    const replaced = textCache.get(page);
    if (replaced) cacheLength -= replaced.text.length;
    textCache.delete(page);
    const entry={text:data.text,cached:cached.has(page),source:data.ocr ? "ocr" : "native"};
    if (data.text.length <= 4_000_000) {
      textCache.set(page,entry);
      cacheLength += data.text.length;
      while (cacheLength > 4_000_000 || textCache.size > 8000) {
        const first = textCache.keys().next().value;
        cacheLength -= textCache.get(first).text.length; textCache.delete(first);
      }
    }
    return entry;
  }
  return {text,quads,syncCache,cached,missing,unreadable};
}
