import CFI from "./vendor/epubcfi.mjs";

function pageNumber(node) {
  const element = node.nodeType === 1 ? node : node.parentElement;
  return Number(element?.closest(".page[data-page-number]")?.dataset.pageNumber);
}

function toPdf(view, bounds, x, y) {
  const { viewport } = view;
  return viewport.convertToPdfPoint((x - bounds.left) * viewport.width / bounds.width,
    (y - bounds.top) * viewport.height / bounds.height);
}

export function pdfBookmark(viewer, scroll) {
  const page = viewer.currentPageNumber;
  const view = viewer.getPageView(page - 1);
  if (!view?.viewport) return null;
  const bounds = view.div.getBoundingClientRect();
  const windowBounds = scroll.getBoundingClientRect();
  const point = toPdf(view, bounds, Math.max(bounds.left, windowBounds.left),
    Math.max(bounds.top, windowBounds.top));
  return { page, point };
}

// Capture text-node fragments, not a range's enclosing elements. A cross-page
// browser range can otherwise include entire canvases and text-layer bounds.
export function pdfSelection(viewer, range) {
  const first = pageNumber(range.startContainer), last = pageNumber(range.endContainer);
  if (!first || !last) return null;
  const pages = [];
  for (let page = first; page <= last; page++) {
    const view = viewer.getPageView(page - 1);
    if (!view?.viewport) continue;
    const layer = view.div.querySelector(view.div.classList.contains("hasOcr") ? ".ocrLayer" : ".textLayer");
    if (!layer) continue;
    const doc = layer.ownerDocument;
    const walker = doc.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    const bounds = view.div.getBoundingClientRect();
    const rects = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent.trim() || !range.intersectsNode(node)) continue;
      const part = doc.createRange();
      part.selectNodeContents(node);
      if (node === range.startContainer) part.setStart(node, range.startOffset);
      if (node === range.endContainer) part.setEnd(node, range.endOffset);
      if (part.collapsed) continue;
      for (const r of part.getClientRects()) {
        if (r.width < .2 || r.height < .2) continue;
        rects.push([...toPdf(view, bounds, r.left, r.top), ...toPdf(view, bounds, r.right, r.bottom)]);
      }
    }
    if (rects.length) pages.push({ page, rects });
  }
  if (!pages.length) return null;
  return { page: pages[0].page, point: pages[0].rects[0].slice(0, 2), pages };
}

export function projectRect(viewport, rect) {
  const [x1,y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
  const [x2,y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
  return {
    left: 100 * Math.min(x1,x2) / viewport.width, top: 100 * Math.min(y1,y2) / viewport.height,
    width: 100 * Math.abs(x2-x1) / viewport.width, height: 100 * Math.abs(y2-y1) / viewport.height,
  };
}

// DOM offsets on an element count children. A CFI character offset counts
// text instead, so resolve selected element edges to their first/last glyph.
export function ebookTextRange(range) {
  const root = range.commonAncestorContainer;
  if (range.collapsed || (range.startContainer.nodeType === 3 && range.endContainer.nodeType === 3)) return range;
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node => {
    if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT;
    if (node.nodeType !== 3) return NodeFilter.FILTER_SKIP;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    return end > start ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
  });
  const first = walker.firstChild();
  if (!first) return range;
  walker.currentNode = root;
  const last = walker.lastChild();
  const normalized = range.cloneRange();
  normalized.setStart(first, first === range.startContainer ? range.startOffset : 0);
  normalized.setEnd(last, last === range.endContainer ? range.endOffset : last.length);
  return normalized;
}

export function ebookSelection(range, location) {
  if (!location?.cfiBase) return null;
  return { href: location.href, cfi: new CFI(ebookTextRange(range), location.cfiBase).toString() };
}

export function paintEbook(doc, entries, href) {
  const win = doc?.defaultView;
  if (!win?.CSS.highlights) return;
  const highlights = new win.Highlight();
  for (const entry of entries) {
    if (entry.kind !== "highlight" || entry.anchor.href !== href) continue;
    try {
      const range = new CFI(entry.anchor.cfi).toRange(doc);
      if (range && !range.collapsed) highlights.add(range);
    } catch { /* Leave the excerpt and note accessible if a CFI cannot be resolved. */ }
  }
  win.CSS.highlights.set("zpdf-annotation", highlights);
}
