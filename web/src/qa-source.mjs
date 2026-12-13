import { pdfSelection, projectRect } from "./annotation-anchors.mjs";
import { joinOcrWords } from "./ocr-text.mjs";

const contextLimit = 1000;
function clipped(text, before) {
  const value = text.trim();
  // Two UTF-16 units per character also cover supplementary characters.
  const chars = Array.from(before ? value.slice(-2*contextLimit) : value.slice(0,2*contextLimit));
  return chars.slice(before ? -contextLimit : 0, before ? undefined : contextLimit).join("");
}

// A chapter can contain nested sections, lists, and inline formatting. Find the
// closest readable block without including a whole enclosing chapter in a prompt.
const block = "p,li,dt,dd,pre,h1,h2,h3,h4,h5,h6,td,th,blockquote,div";
export function ebookContext(doc, range) {
  function adjacent(before) {
    const end = before ? range.startContainer : range.endContainer;
    const el = end.nodeType === 1 ? end : end.parentElement;
    const paragraph = el?.closest(block);
    if (!paragraph || !doc.body.contains(paragraph)) return "";
    const piece = doc.createRange();
    piece.selectNodeContents(paragraph);
    if (before) piece.setEnd(end, range.startOffset);
    else piece.setStart(end, range.endOffset);
    const partial = piece.toString().trim();
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    walker.currentNode = paragraph;
    if (!before) while (walker.lastChild()) { /* start after the final child */ }
    let node;
    while ((node = before ? walker.previousNode() : walker.nextNode())) {
      if (!node.textContent.trim() || paragraph.contains(node)) continue;
      const neighbor = node.parentElement.closest(block);
      if (!neighbor || neighbor.contains(paragraph) || !neighbor.getClientRects().length) continue;
      const text = neighbor.innerText.trim();
      if (!text) continue;
      return clipped((before ? [text,partial] : [partial,text]).filter(Boolean).join("\n"),before);
    }
    return clipped(partial,before);
  }
  return {before:adjacent(true), after:adjacent(false)};
}

function uprightBox(view, upright, node, page) {
  const rect = node.getBoundingClientRect();
  const corner = (x,y) => upright.convertToViewportPoint(...view.viewport.convertToPdfPoint(
    (x-page.left)*view.viewport.width/page.width,(y-page.top)*view.viewport.height/page.height));
  const [x1,y1] = corner(rect.left,rect.top), [x2,y2] = corner(rect.right,rect.bottom);
  return {left:Math.min(x1,x2),right:Math.max(x1,x2),top:Math.min(y1,y2),bottom:Math.max(y1,y2)};
}

function domWords(view, range) {
  if (!view.pdfPage) return [];
  const upright = view.pdfPage.getViewport({scale:1}), page = view.div.getBoundingClientRect();
  const ocr = view.div.classList.contains("hasOcr");
  const words = [];
  for (const el of view.div.querySelectorAll(ocr ? ".ocrWord" : '.textLayer span[role="presentation"]')) {
    const node = el.firstChild;
    if (node?.nodeType !== 3 || !node.length || !el.getClientRects().length) continue;
    const w = {...uprightBox(view,upright,el,page),text:node.data};
    if (w.bottom <= w.top || w.left >= w.right) continue;
    if (range.intersectsNode(node)) {
      const start = range.startContainer === node ? range.startOffset : 0;
      const end = range.endContainer === node ? range.endOffset : node.length;
      if (end>start) Object.assign(w,{selected:true, prefix:w.text.slice(0,start),suffix:w.text.slice(end)});
    }
    words.push(w);
  }
  return words;
}

// Split every physical row at a wide gutter before picking surrounding lines.
// A merged OCR line can contain both columns even if the selection covers one.
export function pdfContext(words, scanned) {
  const physical = [];
  for (const w of [...words].sort((a,b)=>(a.top+a.bottom)-(b.top+b.bottom))) {
    const mid = (w.top+w.bottom)/2, height = w.bottom-w.top;
    let row = physical.at(-1);
    if (!row || mid-row.mid > Math.min(height,row.height)*.55) {
      row = {mid,height,words:[]}; physical.push(row);
    }
    row.words.push(w);
  }
  const lines = [];
  for (const row of physical) {
    let line;
    for (const w of row.words.sort((a,b)=>a.left-b.left)) {
      if (!line || w.left-line.right > row.height*1.6) {
        line = {left:w.left,right:w.left,mid:row.mid,height:row.height,words:[]}; lines.push(line);
      }
      line.words.push(w); line.right = Math.max(line.right,w.right);
    }
  }
  const first = words.find(w => w.selected), last = words.findLast(w => w.selected);
  if (!first) return {before:"",after:""};
  function adjacent(before) {
    const boundary = before ? first : last;
    let line = lines.find(row => row.words.includes(boundary));
    const pos = line.words.indexOf(boundary);
    const side = before ? line.words.slice(0,pos) : line.words.slice(pos+1);
    const partial = before ? boundary.prefix : boundary.suffix;
    if (partial) {
      const fragment = {...boundary,text:partial};
      if (before) side.push(fragment);
      else side.unshift(fragment);
    }
    const parts = [joinOcrWords(side).trim()].filter(Boolean);
    const step = before ? -1 : 1;
    const column = line;
    // For native PDFs a tight run of aligned lines approximates a paragraph.
    // Scanned pages expose at most the two closest lines in the same column.
    for (let i=0;i<(scanned ? 2 : 12);i++) {
      let next;
      for (const candidate of lines) {
        const delta = step*(candidate.mid-line.mid);
        if (delta <= .55*line.height || delta > Math.max(candidate.height,line.height)*2.15) continue;
        const overlap = Math.min(column.right,candidate.right)-Math.max(column.left,candidate.left);
        if (overlap <= 0 || overlap < .42*Math.min(column.right-column.left,candidate.right-candidate.left)) continue;
        // Full-width headings or footers touching both text columns are ambiguous.
        if (lines.some(other => other!==column && other.mid===column.mid &&
            Math.min(other.right,candidate.right)-Math.max(other.left,candidate.left)>0)) continue;
        if (!next || delta < step*(next.mid-line.mid)) next = candidate;
      }
      if (!next || next.words.some(w=>w.selected)) break;
      const text = joinOcrWords(next.words).trim();
      if (before) parts.unshift(text);
      else parts.push(text);
      if ((!scanned && Math.abs(next.left-line.left)>line.height) || parts.join("\n").length>=contextLimit) break;
      line = next;
    }
    return clipped(parts.join("\n"),before);
  }
  return {before:adjacent(true),after:adjacent(false)};
}

function pageLabel(anchor) {
  const end = anchor.pages.at(-1).page;
  return anchor.page === end ? "第 "+end+" 页" : "第 "+anchor.page+"–"+end+" 页";
}
export function pdfRangeSource(viewer, range, text) {
  const anchor = pdfSelection(viewer,range);
  if (!anchor) return null;
  const nearby = n=>{
    const view = viewer.getPageView(n-1);
    return pdfContext(domWords(view,range),view.div.classList.contains("hasOcr"));
  };
  const first = nearby(anchor.page), last = anchor.pages.at(-1).page;
  return {text:text.trim(),anchor,label:pageLabel(anchor),before:first.before,
    after:last === anchor.page ? first.after : nearby(last).after};
}

export function boxSource(view, page, rows, text, full) {
  if (!view?.pdfPage || !rows.length) return null;
  const vp = view.pdfPage.getViewport({scale:1});
  const rects = rows.map(({region:r})=>[...vp.convertToPdfPoint(r.x*vp.width,r.y*vp.height),
    ...vp.convertToPdfPoint((r.x+r.width)*vp.width,(r.y+r.height)*vp.height)]);
  const anchor = {page,point:rects[0].slice(0,2),pages:[{page,rects}]};
  const words = (full?.lines || []).flatMap(line=>line.words.map(w=>{
    const x = (w.x+w.width/2)/full.width, y = (w.y+w.height/2)/full.height;
    const selected = rows.some(({region:r})=>x>=r.x && x<=r.x+r.width && y>=r.y && y<=r.y+r.height);
    return {left:w.x,right:w.x+w.width,top:w.y,bottom:w.y+w.height,text:w.text,joinBefore:w.joinBefore,selected};
  }));
  return {text,anchor,label:pageLabel(anchor),...pdfContext(words,true)};
}

export async function revealPdfSource(viewer, anchor, isCurrent) {
  const {page,point,pages} = anchor;
  const view = viewer.getPageView(page-1), doc = viewer.pdfDocument;
  if (!doc || !view) throw Error("当前书中找不到这一页。");
  if (!view.pdfPage) {
    const pdfPage = await doc.getPage(page);
    if (!isCurrent()) return "";
    if (!view.pdfPage) view.setPdfPage(pdfPage);
  }
  viewer.scrollPageIntoView({pageNumber:page,destArray:point ? [null,{name:"XYZ"},...point,null] : null});
  let marked = false;
  for (const part of pages || []) {
    const v = viewer.getPageView(part.page-1);
    if (!v?.pdfPage || !part.rects?.length) continue;
    const overlay = document.createElement("div");
    overlay.className = "qaSourceFlash"; overlay.setAttribute("aria-hidden","true");
    for (const rect of part.rects) {
      const mark = document.createElement("i");
      const box = projectRect(v.viewport,rect);
      Object.assign(mark.style,{left:box.left+"%",top:box.top+"%",width:box.width+"%",height:box.height+"%"});
      overlay.append(mark);
    }
    v.div.append(overlay); marked = true;
    setTimeout(()=>overlay.remove(),2400);
  }
  return marked ? "已定位到原文。" : "已定位到来源页。";
}
