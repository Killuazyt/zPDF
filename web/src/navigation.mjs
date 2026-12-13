import { compileQuery, findMatches } from "./search-text.mjs";
import { createPdfSearch } from "./pdf-navigation.mjs";

const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
};
function action(label, fn, title) {
  const button = element("button",label);
  button.type = "button"; button.onclick = fn;
  if (title) { button.title = title; button.setAttribute("aria-label",title); }
  return button;
}
const nextFrame = () => new Promise(resolve => setTimeout(resolve,0));

export function initNavigation({viewer,bus,getEbook,getBook,getLanguage,say,beforeJump=()=>{}}) {
  const panel = document.getElementById("navigation"), toggle = document.getElementById("navigationToggle");
  panel.setAttribute("aria-label","图书导航");
  const title = element("strong","图书导航");
  const head = element("div",null,"navHeading"), tabs = element("div",null,"navTabs");
  const content = element("div",null,"navBody");
  const outlineTab = action("目录",() => show("outline")), thumbsTab = action("缩略图",() => show("thumbs"));
  const searchTab = action("搜索",() => show("search"));
  tabs.append(outlineTab,thumbsTab,searchTab);
  head.append(title,action("×",close,"关闭导航")); panel.append(head,tabs,content);
  const form = element("form",null,"navQuery"), input = element("input"), submit = element("button","查找");
  input.type = "search"; input.placeholder = "搜索整本书"; input.setAttribute("aria-label","全文搜索");
  input.maxLength = 512; submit.type = "submit"; form.append(input,submit);
  const controls = element("div",null,"navControls"), state = element("p",null,"navState");
  state.setAttribute("role","status");
  const previous = action("上一处",() => step(-1),"上一处 (Shift+F3)"), next = action("下一处",() => step(1),"下一处 (F3)");
  const position = element("span",null,"navPosition");
  const indexButton = action("识别待搜索页",() => launch(true));
  const stop = action("取消",cancelSearch);
  const more = action("更多结果",() => { listStart = Math.min(listStart+40,Math.max(0,hits.length-1)); renderResults(); list.scrollTop=0; });
  const back = action("前一组",() => {listStart = Math.max(0,listStart-40); renderResults(); list.scrollTop=0;});
  const pager = element("div",null,"navControls"); pager.append(back,more);
  controls.append(previous,position,next,indexButton,stop);
  const list = element("div",null,"navResults");
  const searchBody = element("div",null,"navSearch"); searchBody.append(form,controls,state,list,pager);
  let tab = "outline", displayId = 0, runId = 0, jumpId = 0, delay;
  let cancelThumbs = () => {}, searchSource, language, hits = [], selected = -1, listStart = 0;
  let activePdf = new Map(), overlays = new Map(), lastQuery = "", busy = false;
  let refreshPending = false, enterDirection = 0;
  const resultLimit = 5000;

  function clearHit() {
    jumpId++; activePdf.clear();
    for (const layer of overlays.values()) layer.remove();
    overlays.clear();
    getEbook()?.clearSearchHit();
  }
  function abortRun() {
    clearTimeout(delay); runId++; busy = false; refreshPending = false; stop.hidden = true;
    list.inert=false; enterDirection=0;
  }
  function close() {
    displayId++; abortRun(); cancelThumbs(); clearHit();
    panel.hidden = true;
    toggle.setAttribute("aria-expanded","false");
  }
  function reset() {
    close(); hits=[]; selected=-1; listStart=0; lastQuery=""; input.value="";
    state.textContent=""; searchSource=null; language=null; tab="outline"; renderResults();
  }
  function cancelSearch() {
    abortRun();
    state.textContent = "已取消 · 当前找到 " + hits.length + " 处";
    renderResults();
  }
  function keyboard(event) {
    if (!getBook() || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault(); show("search"); input.focus(); input.select();
    } else if (event.key === "F3" && !panel.hidden && tab === "search") {
      event.preventDefault(); step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault(); close(); toggle.focus();
    }
  }
  const bindFrame = doc => doc.addEventListener("keydown",keyboard);
  bindFrame(document);
  window.addEventListener("zpdf-panel",e => { if (e.detail !== "navigation" && !panel.hidden) close(); });
  toggle.onclick = () => panel.hidden ? show(tab) : close();
  form.onsubmit = event => { event.preventDefault(); launch(false); };
  input.onkeydown = event => {
    if (event.isComposing || event.key !== "Enter") return;
    event.preventDefault();
    const direction = event.shiftKey ? -1 : 1;
    if (lastQuery === input.value && hits.length && !list.inert) step(direction);
    else if (busy) enterDirection=direction;
    else launch(false,{direction});
  };
  input.oninput = () => {
    abortRun(); clearHit(); hits=[]; listStart=0; selected=-1; state.textContent=""; renderResults();
    if (input.value.trim()) delay = setTimeout(() => launch(false),350);
  };
  async function show(which) {
    if (!getBook()) return;
    if (!panel.hidden && tab === which && which === "search") { input.focus(); return; }
    const id = ++displayId;
    abortRun(); cancelThumbs(); clearHit();
    tab=which; panel.hidden=false; toggle.setAttribute("aria-expanded","true");
    window.dispatchEvent(new CustomEvent("zpdf-panel",{detail:"navigation"}));
    thumbsTab.hidden = getBook().format !== "pdf";
    for (const [button,name] of [[outlineTab,"outline"],[thumbsTab,"thumbs"],[searchTab,"search"]])
      button.setAttribute("aria-pressed",String(which === name));
    content.replaceChildren(); content.scrollTop=0;
    try {
      if (which === "outline") await showOutline(id);
      else if (which === "thumbs") showThumbs(Math.floor((viewer.currentPageNumber-1)/24)*24);
      else {
        content.append(searchBody); input.focus(); renderResults();
        if (input.value.trim()) launch(false);
        else state.textContent = "输入关键词，查找整本书中的文字。";
      }
    } catch (e) { if (id === displayId) content.replaceChildren(element("p",e.message,"navState")); }
  }
  async function showOutline(id) {
    const ebook = getEbook();
    const doc = viewer.pdfDocument;
    const entries = ebook ? ebook.chapters : await doc?.getOutline();
    if (id !== displayId) return;
    if (!entries?.length) {
      content.append(element("p","此书没有内嵌目录。","navState"));
      if (doc) {
        content.append(action("浏览页面缩略图",() => show("thumbs")));
        showThumbs(Math.floor((viewer.currentPageNumber-1)/24)*24,true);
      }
      return;
    }
    const tree = element("div",null,"navOutline");
    function add(branch, depth) {
      for (const item of branch) {
        const row = action(item.label || item.title || "未命名",async () => {
          try {
            if (ebook) { beforeJump(); await ebook.go(item.href); }
            else {
              const dest = typeof item.dest === "string" ? await doc.getDestination(item.dest) : item.dest;
              if (!Array.isArray(dest)) { say("此目录项没有本书内的目标。"); return; }
              const number = (Number.isInteger(dest[0]) ? dest[0] : await doc.getPageIndex(dest[0])) + 1;
              if (id === displayId) {
                beforeJump();
                viewer.scrollPageIntoView({pageNumber:number,destArray:dest,ignoreDestinationZoom:true});
              }
            }
          } catch (e) { if (id === displayId) say(e.message); }
        });
        row.style.paddingInlineStart = 8+12*Math.min(item.depth ?? depth,6)+"px"; tree.append(row);
        if (item.items?.length) add(item.items,depth+1);
      }
    }
    add(entries,0); content.append(tree);
  }
  function showThumbs(start,append=false) {
    cancelThumbs();
    if (!append) content.replaceChildren();
    const doc=viewer.pdfDocument;
    if (!doc) return;
    const pageCount=doc.numPages, end=Math.min(pageCount,start+24);
    const controls=element("div",null,"navThumbControls");
    const prev=action("‹",() => showThumbs(start-24),"前一组页面"), next=action("›",() => showThumbs(start+24),"后一组页面");
    prev.disabled=start<=0; next.disabled=end>=pageCount;
    controls.append(prev,element("span",`${start+1}–${end} / ${pageCount}`),next);
    const grid=element("div",null,"navThumbs"); content.append(controls,grid);
    let closed=false, rendering=false, task;
    const queue=new Set();
    const observer=new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) queue.add(entry.target);
        else queue.delete(entry.target);
      }
      drain();
    },{root:content,rootMargin:"180px"});
    cancelThumbs=() => { closed=true; observer.disconnect(); queue.clear(); task?.cancel(); };
    async function drain() {
      if (rendering || closed) return;
      rendering=true;
      try {
        for (const row of queue) {
          queue.delete(row);
          if (closed) break;
          try {
            const page=await doc.getPage(Number(row.dataset.page));
            if (closed) break;
            const unit=page.getViewport({scale:1});
            const viewport=page.getViewport({scale:Math.min(180/unit.width,220/unit.height)});
            const canvas=element("canvas"); canvas.width=Math.max(1,Math.ceil(viewport.width)); canvas.height=Math.max(1,Math.ceil(viewport.height));
            task=page.render({canvas,viewport});
            await task.promise;
            if (!closed) { row.firstChild.replaceChildren(canvas); observer.unobserve(row); }
          } catch { /* The page number remains a usable jump target. */ }
          finally {task=null;}
        }
      } finally {rendering=false;}
    }
    for (let n=start+1;n<=end;n++) {
      const row=action("",() => {beforeJump();viewer.currentPageNumber=n;},`转到第 ${n} 页`);
      row.dataset.page=n; row.append(element("span",null,"thumbImage"),element("span",String(n)));
      grid.append(row); observer.observe(row);
    }
  }
  function renderResults() {
    previous.disabled=next.disabled=!hits.length;
    position.hidden=!hits.length;
    position.textContent=(selected<0?"–":String(selected+1))+" / "+hits.length;
    stop.hidden=!busy;
    indexButton.hidden=busy || !searchSource?.missing.size || !input.value.trim() || tab!=="search";
    list.replaceChildren();
    hits.slice(listStart,listStart+40).forEach((hit,idx) => {
      const at=listStart+idx, row=action("",() => visit(at));
      row.setAttribute("aria-current",String(at===selected));
      const snippet=element("span");
      snippet.append(hit.snippet.slice(0,hit.matchStart),element("mark",hit.snippet.slice(hit.matchStart,hit.matchEnd)),hit.snippet.slice(hit.matchEnd));
      row.append(element("strong",hit.label),snippet); list.append(row);
    });
    pager.hidden=hits.length<=40; back.disabled=listStart===0; more.disabled=listStart+40>=hits.length;
  }
  function step(delta) {
    if (!hits.length) return;
    visit(selected<0 ? (delta>0 ? 0 : hits.length-1) : (selected+delta+hits.length)%hits.length);
  }
  async function launch(includeMissing,{refresh=false,direction=0}={}) {
    const prior=refresh && hits[selected], priorScroll=list.scrollTop;
    abortRun();
    if (!prior) clearHit();
    const id=runId, book=getBook(), reader=getEbook(), doc=viewer.pdfDocument;
    if (!book || !reader && !doc) return;
    const query=compileQuery(input.value);
    hits=[]; selected=-1; listStart=0; lastQuery=input.value;
    if (!query) {state.textContent="";renderResults();return;}
    busy=true;
    list.inert=refresh;
    if (!refresh) {
      state.textContent=includeMissing ? "正在识别待搜索页…" : "搜索中…";
      renderResults(); list.scrollTop=0;
    }
    const count=reader ? reader.sections.length : doc.numPages;
    let errors=0, lastPaint=0, total=0, cacheAvailable=true;
    let tail="", lastPageLength=0, lastSource;
    const contextLength=Math.max(128,input.value.length*3);
    function collect(hit) { total++; if (hits.length<resultLimit) hits.push(hit); }
    try {
      if (doc) {
        if (!searchSource || getLanguage()!==language) {
          language=getLanguage(); searchSource=createPdfSearch(doc,book.fingerprint,language);
        }
        cacheAvailable=await searchSource.syncCache();
      }
      for (let n=1;n<=count;n++) {
        if (id!==runId) return;
        try {
          const {text:data,source}=reader ? {text:await reader.searchText(n-1)} : await searchSource.text(n,includeMissing && searchSource.missing.has(n));
          if (id!==runId) return;
          const label=reader ? reader.sections[n-1].label : `第 ${n} 页`;
          if (doc && tail) {
            const seam=tail+"\n"+data.slice(0,contextLength);
            for (const match of findMatches(seam,query)) {
              if (match.start<tail.length && match.end>tail.length+1) {
                collect({...match,start:lastPageLength-tail.length+match.start,end:lastPageLength,
                  nextEnd:match.end-tail.length-1,unit:n-1,source:lastSource,nextSource:source,label:`第 ${n-1}–${n} 页`});
              }
            }
          }
          for (const match of findMatches(data,query)) collect({...match,unit:n,label,source});
          if (doc) { tail=data.slice(-contextLength); lastPageLength=data.length; lastSource=source; }
        } catch { if (id!==runId) return; tail=""; errors++; }
        if (performance.now()-lastPaint>150) {
          state.textContent=`${includeMissing?"识别并搜索":"搜索中"} ${n} / ${count} · ${total} 处`;
          if (!refresh) renderResults();
          lastPaint=performance.now(); await nextFrame();
        }
      }
      if (id!==runId) return;
      const scope=doc ? ` · 已检查 ${count-errors}/${count} 页，OCR 缓存 ${searchSource.cached.size} 页` : "";
      const pending=doc && searchSource.missing.size ? ` · ${searchSource.missing.size} 页待识别` : "";
      const blank=doc && searchSource.unreadable.size ? ` · ${searchSource.unreadable.size} 页未识别出文字` : "";
      const limit=total>resultLimit ? ` · 列出前 ${resultLimit} 处，可缩小关键词` : "";
      state.textContent=(total ? `找到 ${total} 处` : "没有找到匹配文字")+limit+scope+pending+blank+
        (cacheAvailable ? "" : " · OCR 缓存不可用")+(errors ? ` · ${errors} 处读取失败` : "");
    } catch(e) { if (id===runId) state.textContent="搜索失败："+e.message; }
    finally {
      if (id===runId) {
        busy=false; list.inert=false;
        if (prior) {
          selected=hits.findIndex(hit => hit.unit===prior.unit && hit.start===prior.start && hit.end===prior.end &&
            hit.source===prior.source && hit.nextEnd===prior.nextEnd && hit.nextSource===prior.nextSource);
          if (selected<0) clearHit();
          else listStart=Math.floor(selected/40)*40;
        }
        renderResults();
        if (refresh) list.scrollTop=priorScroll;
        if (direction || enterDirection) step(enterDirection || direction);
        enterDirection=0;
        if (refreshPending) queueRefresh();
      }
    }
  }
  function paintPdf(unit,scrollToHit=false) {
    const quads=activePdf.get(unit), view=viewer.getPageView(unit-1);
    if (!quads) return;
    if (!view?.pdfPage) return;
    overlays.get(unit)?.remove();
    const overlay=element("div",null,"navHitLayer"); overlays.set(unit,overlay);
    overlay.setAttribute("aria-hidden","true");
    const vp=view.viewport, bounds=view.div.getBoundingClientRect(), spans=new Map();
    // Font metrics give an immediate fallback before PDF.js renders the page.
    // When the text layer exists, use the browser's glyph advances so an "i"
    // and a "W" within the same text item are highlighted at their actual width.
    const selector=view.div.classList.contains("hasOcr") ? ".ocrWord" : '.textLayer span[role="presentation"]';
    for (const span of view.div.querySelectorAll(selector)) {
      if (span.childNodes.length!==1 || span.firstChild?.nodeType!==3) continue;
      const run=span.textContent;
      if (!spans.has(run)) spans.set(run,[]);
      spans.get(run).push(span);
    }
    for (const quad of quads) {
      const pts=quad.map(([x,y]) => vp.convertToViewportPoint(x,y));
      const xs=pts.map(p=>p[0]), ys=pts.map(p=>p[1]);
      const x=Math.min(...xs), y=Math.min(...ys), w=Math.max(...xs)-x, h=Math.max(...ys)-y;
      if (w<=0 || h<=0) continue;
      const mark=element("i");
      mark.style.left=100*x/vp.width+"%"; mark.style.top=100*y/vp.height+"%";
      mark.style.width=100*w/vp.width+"%"; mark.style.height=100*h/vp.height+"%";
      mark.style.clipPath="polygon("+pts.map(p=>100*(p[0]-x)/w+"% "+100*(p[1]-y)/h+"%").join(",")+")";
      const candidates=spans.get(quad.run);
      if (candidates && bounds.width && bounds.height) {
        const centerX=bounds.left+(x+w/2)*bounds.width/vp.width;
        const centerY=bounds.top+(y+h/2)*bounds.height/vp.height;
        let best, distance=Infinity;
        for (const span of candidates) {
          const rect=span.getBoundingClientRect();
          const d=Math.hypot(Math.max(rect.left-centerX,0,centerX-rect.right),Math.max(rect.top-centerY,0,centerY-rect.bottom));
          if (d<distance) {distance=d;best=span;}
        }
        if (best && distance<Math.max(4,Math.min(w*bounds.width/vp.width,h*bounds.height/vp.height))) {
          const range=document.createRange(); range.setStart(best.firstChild,quad.from); range.setEnd(best.firstChild,quad.to);
          const rect=range.getBoundingClientRect();
          if (rect.width && rect.height) {
            mark.style.left=100*(rect.left-bounds.left)/bounds.width+"%"; mark.style.top=100*(rect.top-bounds.top)/bounds.height+"%";
            mark.style.width=100*rect.width/bounds.width+"%"; mark.style.height=100*rect.height/bounds.height+"%";
            mark.style.clipPath="";
          }
        }
      }
      overlay.append(mark);
    }
    view.div.append(overlay);
    if (scrollToHit && overlay.firstChild) overlay.firstChild.scrollIntoView({block:"center",inline:"nearest"});
  }
  bus.on("pagerendered",({pageNumber}) => { if (activePdf.has(pageNumber)) paintPdf(pageNumber); });
  bus.on("textlayerrendered",({pageNumber}) => { if (activePdf.has(pageNumber)) paintPdf(pageNumber); });
  async function visit(at) {
    clearHit(); const id=jumpId, hit=hits[at];
    if (!hit || lastQuery!==input.value) return;
    selected=at; listStart=Math.floor(at/40)*40; renderResults();
    const activeRow=list.querySelector('[aria-current="true"]');
    activeRow?.scrollIntoView({block:"nearest"});
    try {
      const reader=getEbook();
      if (reader) { beforeJump(); await reader.showSearchHit(hit.unit-1,hit,()=>id===jumpId); }
      else {
        const doc=viewer.pdfDocument;
        const quads=await searchSource.quads(hit.unit,hit);
        const nextQuads=hit.nextEnd ? await searchSource.quads(hit.unit+1,{start:0,end:hit.nextEnd,source:hit.nextSource}) : null;
        const page=await doc.getPage(hit.unit);
        if (id!==jumpId || viewer.pdfDocument!==doc) return;
        const view=viewer.getPageView(hit.unit-1);
        if (!view) return;
        if (!view.pdfPage) view.setPdfPage(page);
        beforeJump();
        viewer.currentPageNumber=hit.unit;
        activePdf.set(hit.unit,quads);
        if (nextQuads) {activePdf.set(hit.unit+1,nextQuads);paintPdf(hit.unit+1);}
        paintPdf(hit.unit,true);
      }
    } catch(e) { if (id===jumpId) say("无法定位："+e.message); }
  }
  reset();
  function queueRefresh() {
    // Avoid interrupting OCR batches or re-reading a whole book per page.
    clearTimeout(delay);
    delay=setTimeout(() => launch(false,{refresh:true}),120);
  }
  function ocrReady(page,lang) {
    if (!searchSource || lang!==language || searchSource.cached.has(page) ||
        panel.hidden || tab!=="search" || !input.value.trim() || lastQuery!==input.value) return;
    if (busy) refreshPending=true;
    else queueRefresh();
  }
  function invalidateOcr() {
    searchSource = null;
    if (!panel.hidden && tab === "search" && input.value.trim()) launch(false);
  }
  return {reset,close,bindFrame,invalidateOcr,ocrReady};
}
