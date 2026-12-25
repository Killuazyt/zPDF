import { initAnnotations, notesMarkdown } from "/annotations.mjs";
import { listEntries, changeEntry } from "/annotation-store.mjs";
import { bindOcrSelection } from "/ocr-selection.mjs";

async function waitFor(test, message) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await test()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(message);
}

export async function checkAnnotations(expect, openEpub) {
  document.body.innerHTML = '<button id="annotationsToggle"></button><aside id="annotationsPanel" hidden></aside><div id="scroll"><div id="viewer"></div></div><div id="ebookView" style="height:400px;width:600px"></div>';
  let info = { fingerprint: "annotation-fixture", format: "epub" }, location, ebook;
  const doc = () => document.querySelector("iframe").contentDocument;
  const panel = document.querySelector("aside");
  const find = label => Array.from(panel.querySelectorAll("button")).find(b => b.textContent === label);
  const tool = initAnnotations({
    viewer: {}, bus: { on() {} }, say() {}, getBook: () => info,
    getEbook: () => ebook, getLocation: () => location,
  });
  const data = new Uint8Array(await (await fetch("/sample3")).arrayBuffer());
  async function open() {
    ebook = await openEpub({ info, data, container: document.getElementById("ebookView"),
      onFrame: tool.bindFrame, onLocation: loc => { location = loc; tool.chapterChanged(loc); } });
    await tool.open(info);
    document.getElementById("annotationsToggle").click();
  }
  function close() { ebook.destroy(); tool.reset(); }
  await open();
  await ebook.go("OPS/b.xhtml#p33");
  const range = doc().createRange();
  range.setStart(doc().getElementById("p33").firstChild, 3);
  range.setEnd(doc().getElementById("p34").firstChild, 10);
  const quote = range.toString();
  doc().getSelection().addRange(range);
  doc().dispatchEvent(new KeyboardEvent("keyup", {key:"Shift"}));
  expect(!find("高亮选区").disabled, "selected cross-paragraph range can be highlighted without translation");
  find("高亮选区").click();
  await waitFor(() => panel.querySelector(".annotationItem"), "highlight saved");
  const painted = () => [...doc().defaultView.CSS.highlights.get("zpdf-annotation") || []].some(r => r.toString() === quote);
  expect(painted(), "original exact CFI range is painted");
  find("编辑").click();
  panel.querySelector("input").value = "我的高亮";
  panel.querySelector("textarea").value = "阅读笔记";
  panel.querySelector("form").requestSubmit();
  await waitFor(() => find("我的高亮"), "edited annotation");
  find("添加书签").click();
  await waitFor(() => panel.querySelectorAll(".annotationItem").length === 2, "bookmark saved");
  ebook.setFontSize(150); expect(painted(), "highlight after reflow");
  close();
  const original = info;
  info = { ...original, fingerprint: "different-content" }; await open();
  expect(!panel.querySelector(".annotationItem"), "identical filename with distinct book fingerprints");
  close(); info = original; await open();
  expect(panel.querySelectorAll(".annotationItem").length === 2 && panel.textContent.includes("阅读笔记"), "reload recovers bookmark and note");
  await ebook.go(ebook.chapters[0].href);
  find("我的高亮").click();
  await waitFor(() => location.href === "OPS/b.xhtml" && painted(), "jump from other chapter reinstates exact highlighted range");
  expect(Math.abs(doc().getElementById("p33").getBoundingClientRect().top) < 110, "jump shows saved passage");
  find("我的高亮").closest("article").querySelector(".annotationActions button:last-child").click();
  await waitFor(() => panel.querySelectorAll(".annotationItem").length === 1, "remove one highlight independently");
  expect((await listEntries(info.fingerprint))[0]?.kind === "bookmark" && !painted(), "deletion clears persisted highlight and its appearance");
  find("撤销").click();
  await waitFor(() => find("我的高亮") && painted(), "undo restores the original quote and range");
  const filter=panel.querySelector('input[type="search"]');
  filter.value="阅读笔记"; filter.dispatchEvent(new Event("input"));
  expect(panel.querySelectorAll(".annotationItem").length===1 && find("我的高亮"),"search notes and excerpts");
  const entries=await listEntries(info.fingerprint), old=entries.find(e=>e.note);
  const exported=notesMarkdown("笔记\n<img> ![x](file)",entries);
  expect(exported.includes("阅读笔记") && exported.includes("书签") && !exported.includes("<img>") &&
    !exported.includes("![x]") && !exported.includes(info.fingerprint),"export all entries as plain excerpts without active markup or book ID");
  await changeEntry(old,{...old,note:"另一窗口的改动"});
  const stale = await changeEntry(old,null).then(()=>false,()=>true);
  expect(stale && (await listEntries(info.fingerprint)).some(e=>e.note==="另一窗口的改动"),"stale window cannot delete someone else's edit");
  close();
  await checkPdfAnnotations(expect);
  checkOcrMarginSelection(expect);
}

function checkOcrMarginSelection(expect) {
  document.body.replaceChildren();
  const surface = document.createElement("div"), layer = document.createElement("div");
  layer.className = "ocrLayer";
  layer.style.cssText = "width:460px;height:240px;position:relative;transform:rotate(0deg);font:16px/20px Arial;white-space:pre";
  for (const [i,words] of [["SILVER","LANTERNS"],["PAPER","BOATS"],["GOLDEN","MEADOW"]].entries()) {
    const row = document.createElement("span");
    row.style.cssText = "position:absolute;left:55px;top:"+ (20+i*70)+"px;height:20px;width:145px";
    for (const [n,text] of words.entries()) {
      const word = document.createElement("span"); word.className = "ocrWord";
      word.textContent = text;
      word.style.cssText = "position:absolute;left:"+(n*90)+"px;top:0";
      if (n) row.append(" ");
      row.append(word);
    }
    layer.append(row, "\n");
  }
  surface.append(layer); document.body.append(surface); bindOcrSelection(surface, () => false);
  const words = [...layer.querySelectorAll(".ocrWord")];
  const lo = words[2].getBoundingClientRect(), hi = words[3].getBoundingClientRect();
  const y = (lo.top+lo.bottom)/2;
  function drag(from, to) {
    // Seed the broad native range produced by Chromium on this kind of blank
    // hit. The actual application test uses trusted desktop mouse input.
    const selection = getSelection();
    selection.setBaseAndExtent(words[0].firstChild,0,words[5].firstChild,6);
    for (const [type,x] of [["pointerdown",from],["pointerup",to]]) {
      layer.dispatchEvent(new PointerEvent(type,{button:0,isPrimary:true,pointerType:"mouse",
        bubbles:true,pointerId:1,clientX:x,clientY:y}));
    }
    return selection.toString();
  }
  expect(drag(lo.left-12,hi.right+12) === "PAPER BOATS","middle line margins do not select other OCR lines");
  expect(drag(hi.right+12,lo.left-12) === "PAPER BOATS","reverse OCR margin drag");
  expect(getSelection().anchorNode === words[3].firstChild, "backwards selection keeps its direction");

  // Ragged right edges: the next line extends under the mouse just past
  // the end of the short line. It is closer in x, but on a different row.
  const [first, middle, last] = [...layer.children];
  first.style.top = "20px"; middle.style.top = "40px"; last.style.top = "60px";
  middle.style.width = "55px";
  words[3].style.left = "48px";
  middle.style.width = (words[3].getBoundingClientRect().right-middle.getBoundingClientRect().left)+"px";
  for (const rotation of [0,90,180,270]) {
    layer.style.transformOrigin = "center";
    // Keep the rotated fixture visible in the headless browser viewport.
    layer.style.margin = "130px 0 0 10px";
    layer.style.transform = "rotate("+rotation+"deg)";
    const matrix = new DOMMatrix(getComputedStyle(layer).transform);
    const point = (word, edge, margin) => {
      const b = word.getBoundingClientRect();
      const half = (rotation%180 ? b.height : b.width)/2;
      return [b.x+b.width/2 + matrix.a*edge*(half+margin), b.y+b.height/2 + matrix.b*edge*(half+margin)];
    };
    const left = point(words[2],-1,6), right = point(words[3],1,22);
    for (const [start,end] of [[left,right],[right,left]]) {
      document.getSelection().removeAllRanges();
      for (const [type,p] of [["pointerdown",start],["pointerup",end]])
        layer.dispatchEvent(new PointerEvent(type,{button:0,isPrimary:true,pointerType:"mouse",
          bubbles:true,pointerId:1,clientX:p[0],clientY:p[1]}));
      expect(document.getSelection().toString() === "PAPER BOATS", "ragged OCR row margin at "+rotation);
    }
  }

  // Reproduce a line less than 2 px inside the scrollport. Trusted mouse
  // input on the same geometry would normally auto-scroll during a level drag.
  surface.id = "scroll";
  surface.tabIndex = 0;
  surface.style.cssText = "position:fixed;top:0;left:0;width:490px;height:90px;overflow:auto";
  layer.style.margin = "0"; layer.style.transform = "rotate(0deg)";
  surface.scrollTop = 49;
  const from = words[2].getBoundingClientRect(), to = words[3].getBoundingClientRect();
  const yEdge = from.top+from.height/2;
  getSelection().removeAllRanges();
  const pointer = (type,x) => layer.dispatchEvent(new PointerEvent(type,{button:0,isPrimary:true,
    pointerType:"mouse",bubbles:true,pointerId:1,clientX:x,clientY:yEdge}));
  pointer("pointerdown",from.left+1);
  const down = new MouseEvent("mousedown",{button:0,detail:1,bubbles:true,cancelable:true,clientX:from.left+1,clientY:yEdge});
  layer.dispatchEvent(down);
  pointer("pointerup",to.right+3);
  expect(down.defaultPrevented && getSelection().toString() === "PAPER BOATS", "horizontal OCR drag at scrollport edge");
}

// Create a small two-page book with native text at known PDF coordinates.
function pdfFixture() {
  const stream = "BT /F1 16 Tf 30 220 Td (A native PDF passage) Tj ET";
  const page = contents => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 7 0 R >> >> /Contents "+contents+" 0 R >>";
  const body = "<< /Length "+stream.length+" >>\nstream\n"+stream+"\nendstream";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>", page(4), body, page(6), body,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let pdf = "%PDF-1.4\n", xref = "0000000000 65535 f \n";
  objects.forEach((item,i) => {
    xref += String(pdf.length).padStart(10,"0") + " 00000 n \n";
    pdf += (i+1) + " 0 obj\n" + item + "\nendobj\n";
  });
  const start = pdf.length;
  return new TextEncoder().encode(pdf+"xref\n0 8\n"+xref+"trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n"+start+"\n%%EOF\n");
}

async function checkPdfAnnotations(expect) {
  const {pdfRangeSource,revealPdfSource} = await import("/qa-source.mjs");
  const { getDocument, GlobalWorkerOptions, AnnotationMode } = await import("/vendor/pdf.min.mjs");
  const { PDFViewer, EventBus } = await import("/vendor/pdf_viewer.mjs");
  const css = document.createElement("link");
  css.rel = "stylesheet"; css.href = "/vendor/pdf_viewer.css";
  await new Promise(resolve => { css.onload = resolve; document.head.append(css); });
  const style = document.createElement("style");
  style.textContent = "#scroll{position:absolute;left:0;right:0;top:0;height:640px;overflow:auto}#viewer .page{border:0}.savedHighlightLayer{position:absolute;inset:0}.savedHighlightLayer i{position:absolute}";
  document.head.append(style);
  GlobalWorkerOptions.workerSrc = new URL("/vendor/pdf.worker.min.mjs", location.href).href;
  const el = id => document.getElementById(id);
  const container = el("scroll"), host = el("viewer"), panel = el("annotationsPanel");
  host.className = "pdfViewer";
  const bus = new EventBus();
  const viewer = new PDFViewer({ container, viewer:host, eventBus:bus, removePageBorders:true,
    annotationMode:AnnotationMode.DISABLE, enableSelectionRendering:false });
  const info = {fingerprint:"pdf-geometry", format:"pdf"};
  const tool = initAnnotations({viewer,bus,getBook:()=>info,getEbook:()=>null,getLocation:()=>null,say() {}});
  const task = getDocument({data:pdfFixture(), useSystemFonts:true});
  const doc = await task.promise;
  viewer.setDocument(doc);
  await viewer.firstPagePromise;
  viewer.currentScale = .75;
  await tool.open(info);
  el("annotationsToggle").click();
  const view = page => viewer.getPageView(page-1);
  const span = page => view(page)?.div.querySelector(".textLayer span");
  await waitFor(() => span(1)?.textContent && span(2)?.textContent, "real PDF.js text layers");
  const range = document.createRange();
  range.setStart(span(1).firstChild,2); range.setEnd(span(2).firstChild,8);
  document.getSelection().removeAllRanges(); document.getSelection().addRange(range);
  const source = pdfRangeSource(viewer,range,document.getSelection().toString());
  expect(source.label==="第 1–2 页" && source.before==="A" && source.after==="PDF passage",
    "cross-page QA source and surrounding fragments from native PDF text");
  host.dispatchEvent(new KeyboardEvent("keyup",{key:"Shift"}));
  const save = label => Array.from(panel.querySelectorAll("button")).find(b => b.textContent === label).click();
  save("高亮选区");
  await waitFor(() => view(2).div.querySelector(".savedHighlightLayer i"), "persisted cross-page PDF highlight");
  const records = await listEntries(info.fingerprint);
  expect(records[0].anchor.pages.length===2,"two PDF pages carry independent document coordinates");
  document.getSelection().removeAllRanges();
  viewer.pagesRotation = 90; viewer.currentScale = 1.5;
  viewer.currentPageNumber = 2;
  const realign = () => {
    const line = span(2)?.firstChild;
    const match = view(2)?.div.querySelector(".savedHighlightLayer i");
    if (!line || !match) return false;
    const partial = document.createRange(); partial.setStart(line,0); partial.setEnd(line,8);
    const expected = partial.getBoundingClientRect(), actual = match.getBoundingClientRect();
    // Chromium rounds glyph bounds to device pixels at both scales. Also
    // check the precise PDF anchor independently of the runner's font metrics.
    const box = view(2).div.getBoundingClientRect();
    const rect = records[0].anchor.pages[1].rects[0];
    const viewport = view(2).viewport;
    const [x1,y1] = viewport.convertToViewportPoint(rect[0],rect[1]);
    const [x2,y2] = viewport.convertToViewportPoint(rect[2],rect[3]);
    const projected = {left:box.left+Math.min(x1,x2)*box.width/viewport.width,
      top:box.top+Math.min(y1,y2)*box.height/viewport.height,
      right:box.left+Math.max(x1,x2)*box.width/viewport.width,
      bottom:box.top+Math.max(y1,y2)*box.height/viewport.height};
    const tolerance = 1 + viewer.currentScale / .75 / devicePixelRatio;
    return expected.width > 1 && ["left","right","top","bottom"].every(edge=>
      Math.abs(actual[edge]-projected[edge])<1 && Math.abs(actual[edge]-expected[edge])<=tolerance);
  };
  await waitFor(realign,"rotated and scaled PDF highlight remains on the exact text");
  expect((await revealPdfSource(viewer,source.anchor,()=>true)).includes("原文"),"source jumps back across pages");
  const flash=view(2).div.querySelector(".qaSourceFlash i"), saved=view(2).div.querySelector(".savedHighlightLayer i");
  expect(flash && ["left","top","width","height"].every(prop=>flash.style[prop]===saved.style[prop]),
    "source geometry reprojects at the new zoom and rotation");
  viewer.currentPageNumber = 2;
  save("添加书签");
  await waitFor(async()=> (await listEntries(info.fingerprint)).length===2,"PDF bookmark");
  viewer.currentPageNumber = 1;
  await waitFor(()=>panel.querySelectorAll(".annotationJump").length===2,"PDF bookmark list");
  panel.querySelector(".annotationJump").click();
  await waitFor(()=>viewer.currentPageNumber===2,"PDF bookmark page jump");
  // OCR word geometry follows the same page transform even on scans with no text layer.
  const scan = view(2).div, ocr = document.createElement("div");
  scan.classList.add("hasOcr"); ocr.className = "ocrLayer"; ocr.style.cssText = "position:absolute;top:40px;left:50px";
  ocr.innerHTML = "<span>扫描页第一行</span><br><span>扫描页第二行</span>"; scan.append(ocr);
  const ocrRange = document.createRange();
  ocrRange.setStart(ocr.firstChild.firstChild,1); ocrRange.setEnd(ocr.lastChild.firstChild,5);
  document.getSelection().removeAllRanges(); document.getSelection().addRange(ocrRange);
  host.dispatchEvent(new KeyboardEvent("keyup",{key:"Shift"})); save("高亮选区");
  await waitFor(async()=> (await listEntries(info.fingerprint)).some(entry => entry.quote?.includes("扫描页第二") && entry.anchor.pages[0].rects.length===2), "multi-line OCR highlight");
  tool.reset(); viewer.setDocument(null); await task.destroy();
}
