import {snapshotEntries,restoreEntries} from "./annotation-store.mjs";
import {snapshotConversations,restoreConversations} from "./qa-store.mjs";

// Project both outgoing and incoming data onto the same allowlist. Never
// serialize localStorage wholesale, a WebView profile, or API configuration.
const fingerprint = /^[0-9A-F]{64}$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
function check(valid) {
  if (!valid) throw new Error("阅读数据中的格式或定位信息无效，请检查备份。");
}
function text(value, max = 16384) {
  check(typeof value === "string" && value.length <= max);
  return value;
}
function number(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}
function rows(value, limit = 100000) {
  check(Array.isArray(value) && value.length <= limit);
  return value;
}
function unique(items, key) {
  check(items.length === new Set(items.map(key)).size);
  return items;
}
function bookId(id) {
  check(fingerprint.test(text(id,64)));
  return id;
}
function identifier(id) {
  check(uuid.test(text(id,36)));
  return id;
}
function coords(array, size) {
  check(rows(array,size).length === size && array.every(n=>Number.isFinite(n) && Math.abs(n)<1e8));
  return [...array];
}
function chapter(raw) {
  const href = text(raw.href), cfi = text(raw.cfi ?? "");
  check(href && !/^(?:[a-z][a-z0-9+.-]*:|[/\\])|[\0\r\n]/i.test(href));
  check(!cfi || (cfi.startsWith("epubcfi(") && cfi.endsWith(")")));
  return {href,cfi};
}
function anchor(raw, highlight) {
  check(raw);
  if (raw.href !== undefined) return chapter(raw);
  const result = {page:number(raw.page,1),point:coords(raw.point,2)};
  if (highlight) {
    result.pages = rows(raw.pages,4096).map(item=>{
      const rects = rows(item.rects).map(rect=>coords(rect,4));
      check(rects.length);
      return {page:number(item.page,1),rects};
    });
    check(result.pages[0]?.page === result.page);
  }
  return result;
}
function annotation(raw) {
  const {id,kind} = raw;
  check(kind === "bookmark" || kind === "highlight");
  identifier(text(id,39).replace(/^qa-/,""));
  const result = {book:bookId(raw.book),id,kind,created:number(raw.created),
    label:text(raw.label),title:text(raw.title),note:text(raw.note,2_000_000),
    anchor:anchor(raw.anchor,kind === "highlight")};
  if (kind === "highlight") result.quote = text(raw.quote,2_000_000);
  return result;
}
function position(raw) {
  const book = bookId(raw.book), {kind,location:p} = raw;
  check(p && (kind === "pdf" || kind === "ebook"));
  if (kind === "pdf") {
    const page = number(p.page,1), count = p.count == null ? undefined : number(p.count,page);
    const [left,top] = coords([p.left ?? 0,p.top ?? 0],2);
    const zoom = p.zoom ?? "page-width", rotation = p.rotation ?? 0;
    check([0,90,180,270].includes(rotation) && (typeof zoom === "string" || typeof zoom === "number") &&
      (["auto","page-width","page-fit","page-actual","page-height"].includes(zoom) || (+zoom >= .1 && +zoom <= 10)));
    return {book,kind,originalColors:raw.originalColors === true,
      location:{page,count,activePage:number(p.activePage ?? page,1,count),left,top,zoom,rotation}};
  }
  const loc = chapter(p), layout = p.layout || {};
  if (p.within != null) check(Number.isFinite(p.within) && p.within>=0 && p.within<=1);
  if (p.count != null) loc.count = number(p.count,1);
  if (p.index != null) loc.index = number(p.index,0,loc.count ? loc.count-1 : undefined);
  loc.within = p.within;
  loc.chapter = text(p.chapter ?? "");
  loc.fontSize = number(p.fontSize ?? 100,70,200);
  loc.layout = {typeface:text(layout.typeface ?? "original",32),
    leading:text(layout.leading ?? "original",32),measure:text(layout.measure ?? "original",32)};
  return {book,kind,location:loc};
}
function thread(raw) {
  const book = bookId(raw.book), s = raw.source;
  check(s && s.fingerprint === book && ["epub","mobi","azw3","txt","pdf"].includes(s.format));
  const source = {fingerprint:book,format:s.format,anchor:anchor(s.anchor,true),
    text:text(s.text,200000),label:text(s.label),before:text(s.before ?? ""),after:text(s.after ?? "")};
  check((source.format === "pdf") === !!source.anchor.page);
  return {id:identifier(raw.id),book,source,title:text(raw.title),updated:number(raw.updated),count:number(raw.count,1)};
}
function turn(raw) {
  check(["complete","interrupted","stopped","failed"].includes(raw.status));
  return {id:identifier(raw.id),threadId:identifier(raw.threadId),sequence:number(raw.sequence),
    created:number(raw.created),question:text(raw.question,200000),context:raw.context===true,
    text:text(raw.text,2_000_000),status:raw.status,profileName:"已导入",model:"历史问答"};
}

export function validateReader(data) {
  try {
    const annotations = unique(rows(data.annotations).map(annotation),a=>a.book+"/"+a.id);
    const positions = unique(rows(data.positions).map(position),p=>p.book+"/"+p.kind);
    const threads = unique(rows(data.threads).map(thread),t=>t.id);
    const turns = unique(rows(data.turns).map(turn),t=>t.id);
    const counts = new Map(threads.map(t=>[t.id,t.count]));
    unique(turns,t=>t.threadId+"/"+t.sequence);
    check(turns.every(t=>t.sequence<counts.get(t.threadId)) &&
      threads.reduce((sum,t)=>sum+t.count,0) === turns.length);
    return {annotations,positions,threads,turns};
  } catch (error) {
    if (error instanceof TypeError) throw new Error("备份中的阅读记录不完整。");
    throw error;
  }
}

export async function snapshotReader(includeQa, storage = localStorage) {
  const positions = [];
  for (let i=0;i<storage.length;i++) {
    const key = storage.key(i);
    const match = /^(epub-)?position\/([0-9A-F]{64})$/.exec(key);
    if (!match) continue;
    const book = match[2], location = JSON.parse(storage.getItem(key));
    positions.push({book,location,kind:match[1]?"ebook":"pdf",originalColors:storage.getItem("original-colors/"+book)==="1"});
  }
  const annotations = await snapshotEntries();
  const qa = includeQa ? await snapshotConversations() : {threads:[],turns:[]};
  return validateReader({annotations,positions,...qa});
}

// Called only with the validated, previewed snapshot. Each store uses
// insert-if-missing so a retry after a disk-full error is safe.
export async function restoreReader(data, includeQa, storage = localStorage) {
  const annotations = await restoreEntries(data.annotations);
  const threads = includeQa && data.threads.length ? await restoreConversations(data.threads,data.turns) : 0;
  let positions = 0;
  for (const entry of data.positions) {
    const key = (entry.kind === "pdf" ? "position/" : "epub-position/")+entry.book;
    if (storage.getItem(key) !== null) continue;
    storage.setItem(key,JSON.stringify(entry.location));
    if (entry.originalColors) storage.setItem("original-colors/"+entry.book,"1");
    positions++;
  }
  return {annotations,threads,positions};
}
