import { initNavigation } from "/navigation.mjs";

async function waitUntil(predicate) {
  for (let i=0;i<120;i++) {
    if (predicate()) return;
    await new Promise(done=>setTimeout(done,15));
  }
  throw new Error("Navigation state did not settle: "+predicate);
}

export async function checkNavigation(expect,openEpub,host) {
  document.body.innerHTML='<button id="navigationToggle"></button><aside id="navigation" hidden></aside><div id="reader" style="height:400px;width:600px"></div>';
  const panel=document.querySelector("aside"), byLabel=label=>[...panel.querySelectorAll("button")].find(b=>b.textContent===label);
  let info={format:"epub",fingerprint:"nav-test"}, ebook;
  const viewer={currentPageNumber:1}, pages=new Map();
  const ctrlF=doc=>doc.dispatchEvent(new KeyboardEvent("keydown",{ctrlKey:true,key:"f",cancelable:true}));
  const search=value=>{const input=panel.querySelector("input");input.value=value;input.form.requestSubmit();};
  const nav=initNavigation({viewer,bus:{on(){}},getBook:()=>info,getEbook:()=>ebook,getLanguage:()=>"auto",say:msg=>{throw new Error(msg);}});
  const data=new Uint8Array(await(await fetch("/sample3")).arrayBuffer());
  ebook=await openEpub({info,data,container:document.querySelector("#reader"),onFrame:nav.bindFrame});
  ctrlF(document.querySelector("iframe").contentDocument);
  expect(!panel.hidden && document.activeElement===panel.querySelector("input"),"Ctrl+F from inside an ebook");
  search("93 段落文字");await waitUntil(()=>panel.querySelector(".navState")?.textContent.includes("找到 1 处"));
  byLabel("下一处").click();
  await waitUntil(()=>document.querySelector("iframe").contentWindow.CSS.highlights.has("zpdf-search"));
  expect([...document.querySelector("iframe").contentWindow.CSS.highlights.get("zpdf-search")][0].toString()==="93 段落文字","chapter result via sidebar");
  search("段落文字"); await waitUntil(()=>panel.querySelector(".navState").textContent.includes("找到 100 处"));
  const cycle=back=>document.querySelector("iframe").contentDocument.dispatchEvent(new KeyboardEvent("keydown",{key:"F3",shiftKey:back,cancelable:true}));
  cycle(false);cycle(false);
  expect(panel.querySelectorAll(".navResults button")[1].getAttribute("aria-current")==="true","F3 advances through duplicate hits");
  cycle(true);
  expect(panel.querySelector(".navResults button").getAttribute("aria-current")==="true","Shift+F3 returns to previous hit");
  const input=panel.querySelector("input");
  input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",shiftKey:true,cancelable:true}));
  expect(panel.querySelector(".navPosition").textContent==="100 / 100" &&
    panel.querySelector('[aria-current="true"] mark').textContent==="段落文字","Shift+Enter wraps and highlights the specific match");
  input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",cancelable:true}));
  expect(panel.querySelector(".navPosition").textContent==="1 / 100","Enter wraps to first hit");
  search("missing-000");
  await waitUntil(()=>panel.querySelector(".navState").textContent.includes("没有找到"));
  nav.reset();ebook.destroy();ebook=null;
  info={format:"pdf",fingerprint:"nav-pdf"};
  const cached=new Map(), calls=[];
  host.postMessage=({type,id,payload})=>{
    calls.push(type);
    const result=type==="ocr/cached-pages" ? [...cached.keys()] :
      {width:300,height:200,lines:[{words:[{text:cached.get(payload.page),x:1,y:10,width:80,height:12}]}]};
    queueMicrotask(()=>host.dispatchEvent(new MessageEvent("message",{data:{id,ok:true,result}})));
  };
  const transform=[12,0,0,12,0,100];
  const page=n=>({
    getTextContent:async()=>({items:[{str:n===1?"The boundary":"continues here",hasEOL:false,
      transform,width:84,height:12}],styles:{}}),
    getViewport:()=>({width:300,height:200,convertToViewportPoint:(x,y)=>[x,200-y]})
  });
  viewer.pdfDocument={numPages:2,getPage:async n=>page(n),getOutline:async()=>[{title:"第一节",dest:[0,{name:"Fit"}],items:[]} ]};
  viewer.scrollPageIntoView=({pageNumber})=>{viewer.currentPageNumber=pageNumber;};
  viewer.getPageView=n=>{
    if (!pages.has(n)) {
      const div=document.createElement("div");div.style="height:200px;width:300px;position:relative";document.body.append(div);
      pages.set(n,{div,pdfPage:page(n),viewport:page(n).getViewport()});
    }
    return pages.get(n);
  };
  document.getElementById("navigationToggle").click(); await waitUntil(()=>byLabel("第一节"));
  byLabel("第一节").click();expect(viewer.currentPageNumber===1,"outline destination");
  ctrlF(document);search("boundary continues");
  await waitUntil(()=>panel.querySelector(".navState")?.textContent.includes("找到 1 处"));
  byLabel("下一处").click();await waitUntil(()=>document.querySelectorAll(".navHitLayer i").length===2);
  expect(panel.querySelector('[aria-current="true"]').textContent.includes("第 1–2 页"),"cross-page result and two page overlays");
  search("boundary");
  await waitUntil(()=>panel.querySelector(".navState").textContent.includes("找到 1 处"));
  byLabel("下一处").click(); await waitUntil(()=>document.querySelector(".navHitLayer i"));
  cached.set(2,"boundary");
  nav.ocrReady(2,"auto");
  await waitUntil(()=>panel.querySelector(".navState").textContent.includes("找到 2 处"));
  expect(panel.querySelector(".navPosition").textContent==="1 / 2" && document.querySelector(".navHitLayer i"),
    "auto OCR refresh retains the current hit without losing its overlay");
  cached.set(2,"corrected"); nav.invalidateOcr();
  await waitUntil(()=>panel.querySelector(".navState").textContent.includes("找到 1 处"));
  search("corrected");
  await waitUntil(()=>panel.querySelector(".navResults mark")?.textContent==="corrected");
  expect(!calls.includes("ocr"),"refresh only uses existing OCR data without triggering batch recognition");
  window.dispatchEvent(new CustomEvent("zpdf-panel",{detail:"annotations"}));
  expect(panel.hidden && !document.querySelector(".navHitLayer"),"closing navigation clears temporary overlays");
  nav.reset();info=null;
}
