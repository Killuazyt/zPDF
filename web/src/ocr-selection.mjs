// Browser caret hit testing on an absolutely positioned OCR layer can map a
// blank margin to the very end of the page. Resolve only ambiguous endpoints;
// native single/double clicks, keyboard selection and copy retain their defaults.
function endpoints(layer, x, y) {
  const doc = layer.ownerDocument;
  const caret = doc.caretRangeFromPoint(x, y);
  const hit = doc.elementFromPoint(x, y)?.closest(".ocrWord");
  if (hit && hit.parentElement.parentElement === layer && caret?.startContainer === hit.firstChild)
    return { node: caret.startContainer, offset: caret.startOffset, native: true };

  // Project the pointer and line rectangles onto the rotated reading axes.
  const m = new DOMMatrix(getComputedStyle(layer).transform);
  const inline = m.a*x + m.b*y, block = m.c*x + m.d*y;
  function interval(rect, a, b) {
    const p = a*rect.left + b*rect.top, q = a*rect.right + b*rect.bottom;
    return [Math.min(p,q), Math.max(p,q)];
  }
  const distance = (value, [lo,hi]) => Math.max(lo-value, value-hi, 0);
  let row, best = Infinity, withinRow = false;
  for (const line of layer.children) {
    const rect = line.getBoundingClientRect();
    const limits = interval(rect,m.c,m.d), height = limits[1]-limits[0];
    const dy = distance(block,limits), dx = distance(inline,interval(rect,m.a,m.b));
    if (dy > Math.max(4,height*.6) || dx > Math.max(32,height*2)) continue;
    // At a ragged line end the next, longer line may be closer in Euclidean
    // distance. Prefer a candidate whose vertical band contains the pointer.
    const contains = dy === 0;
    const score = Math.hypot(dy, dx);
    if ((contains && !withinRow) || (contains === withinRow && score < best)) {
      withinRow = contains; best = score; row = line;
    }
  }
  if (!row) return null;
  let word, span;
  best = Infinity;
  for (const item of row.querySelectorAll(".ocrWord")) {
    const rect = item.getBoundingClientRect(), limits = interval(rect,m.a,m.b);
    const dx = distance(inline,limits);
    if (dx < best) { best = dx; word = item; span = limits; }
  }
  if (!word) return null;
  const node = word.firstChild;
  if (inline <= span[0]) return { node, offset: 0 };
  if (inline >= span[1]) return { node, offset: node.length };
  // Re-test at the middle of this word's height to use the browser's glyph
  // metrics even when the pointer is slightly above or below its ink.
  const limits = interval(word.getBoundingClientRect(),m.c,m.d);
  const mid = (limits[0]+limits[1])/2;
  const inside = doc.caretRangeFromPoint(m.a*inline+m.c*mid, m.b*inline+m.d*mid);
  if (inside?.startContainer === node) return {node, offset:inside.startOffset};
  return {node, offset:inline < (span[0]+span[1])/2 ? 0 : node.length};
}

export function bindOcrSelection(surface, inBoxMode) {
  let drag, repaint;
  const layerAt = (x,y) => document.elementFromPoint(x,y)?.closest(".ocrLayer");
  function reset() { drag = null; cancelAnimationFrame(repaint); }
  surface.addEventListener("pointerdown", event => {
    reset();
    const layer = event.target.closest(".ocrLayer");
    if (!layer || inBoxMode() || event.button || !event.isPrimary || event.pointerType !== "mouse" ||
        event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    drag = {id:event.pointerId, x:event.clientX, y:event.clientY, layer,
      start:endpoints(layer,event.clientX,event.clientY), adjusted:false};
  });
  surface.addEventListener("mousedown", event => {
    if (event.detail > 1) { reset(); return; }
    const viewport = surface.closest("#scroll");
    if (!drag?.start || !viewport) return;
    const box = viewport.getBoundingClientRect();
    // Chromium starts scrolling a selection even during horizontal drags a
    // few pixels inside a scrollport edge. Take over only these edge starts.
    const inset = Math.min(event.clientY-box.top,box.bottom-event.clientY,
      event.clientX-box.left,box.right-event.clientX);
    if (inset < 0 || inset >= 24) return;
    event.preventDefault();
    viewport.focus({preventScroll:true});
    drag.viewport = viewport;
    drag.adjusted = true;
    document.getSelection().collapse(drag.start.node,drag.start.offset);
  });
  function adjust(x,y) {
    if (!drag || !drag.layer.isConnected || inBoxMode() || Math.hypot(x-drag.x,y-drag.y)<3) return;
    const layer = layerAt(x,y);
    if (!layer || !surface.contains(layer)) return;
    const end = endpoints(layer,x,y), start = drag.start;
    if (start?.native && end?.native && !drag.adjusted) return;
    drag.adjusted = true;
    const selection = document.getSelection();
    if (!start || !end) { selection.removeAllRanges(); return; }
    selection.setBaseAndExtent(start.node,start.offset,end.node,end.offset);
  }
  function move(x,y) {
    const viewport = drag?.viewport;
    if (!viewport) { adjust(x,y); return; }
    const box = viewport.getBoundingClientRect();
    const px = Math.max(box.left+1,Math.min(x,box.right-1));
    const py = Math.max(box.top+1,Math.min(y,box.bottom-1));
    // Continue deliberate drags beyond the visible page. A pointer that
    // stays inside the scrollport leaves the displayed text stationary.
    const dx = x < box.left || x > box.right ? x-px : 0;
    const dy = y < box.top || y > box.bottom ? y-py : 0;
    if (dx || dy) {
      const step = amount => Math.sign(amount)*Math.min(30,Math.ceil(Math.abs(amount)/2));
      viewport.scrollBy(step(dx),step(dy));
      repaint = requestAnimationFrame(() => move(x,y));
    }
    adjust(px,py);
  }
  window.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    cancelAnimationFrame(repaint);
    repaint = requestAnimationFrame(() => move(event.clientX,event.clientY));
  });
  window.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    adjust(event.clientX,event.clientY);
    reset();
  }, true);
  window.addEventListener("pointercancel", reset);
  window.addEventListener("blur", reset);
}
