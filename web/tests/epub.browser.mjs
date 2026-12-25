// Run after npm run build. BROWSER_PATH may point to a Chrome/Edge executable.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const web = fileURLToPath(new URL("../dist/", import.meta.url));
const html = text => '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Book</title></head><body>'+text+'</body></html>';
async function fixture(v, type) {
  const z = new JSZip(), nav = v === 2 ? "toc.ncx" : "nav.xhtml";
  z.file("META-INF/container.xml", '<container><rootfiles><rootfile full-path="OPS/package.opf"/></rootfiles></container>');
  if (type === "drm") z.file("META-INF/encryption.xml", '<encryption><EncryptedData><EncryptionMethod Algorithm="encrypted"/></EncryptedData></encryption>');
  z.file("OPS/package.opf", '<package version="'+v+'.0"><metadata><title>Sample '+v+'</title>'+
    (v===2 ? '<meta name="cover" content="im"/>' : '')+
    (type === "fixed" ? '<meta property="rendition:layout">pre-paginated</meta>' : '')+'</metadata><manifest>'+
    '<item id="nav" href="'+nav+'" media-type="'+(v===2?'application/x-dtbncx+xml':'application/xhtml+xml')+'" properties="'+(v===2?'':'nav')+'"/>'+
    '<item id="a" href="chapter%20A.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>'+
    '<item id="im" href="pixel.png" media-type="image/png" '+(v===3 && !["wrapper","nocover"].includes(type)?'properties="cover-image"':'')+
    '/><item id="s" href="style.css" media-type="text/css"/></manifest>'+
    '<spine toc="nav"><itemref idref="a"/><itemref idref="b"/></spine>'+
    (type==="wrapper"?'<guide><reference type="cover" href="chapter%20A.xhtml"/></guide>':'')+'</package>');
  z.file("OPS/"+nav,v===2?'<ncx><navMap><navPoint><navLabel><text>Alpha</text></navLabel><content src="chapter%20A.xhtml"/>'+
    '</navPoint><navPoint><navLabel><text>Beta</text></navLabel><content src="b.xhtml"/></navPoint></navMap></ncx>':
    '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="chapter%20A.xhtml">第一章</a></li>'+
    '<li><a href="b.xhtml">第二章</a></li></ol></nav></body></html>');
  z.file("OPS/chapter A.xhtml", html('<p>Start 开始</p><p id="plain">This distinction matters to the reader.</p>'+
    '<p id="nested"><em>This <strong>distinction</strong></em> matters to <span>the <i>reader.</i></span></p>'+
    '<img src="pixel.png"/><a href="b.xhtml#p33">Go</a><script>parent.injected=true</script>'+
    '<img src="https://outside.invalid/not-allowed"/><iframe src="https://outside.invalid/not-allowed"/>'));
  z.file("OPS/b.xhtml",html(Array.from({length:100},(_,i)=>'<p id="p'+i+'">'+i+' 段落文字 '+('Reading words for layout. '.repeat(8))+'</p>').join("")).replace("</head>",'<link rel="stylesheet" href="style.css"/></head>'));
  z.file("OPS/style.css", "p {color:rgb(11,22,33)}");
  z.file("OPS/pixel.png","iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYYOYAAAJgAQclULkcAAAAAElFTkSuQmCC",{base64:true});
  return z.generateAsync({type:"nodebuffer"});
}

async function inBrowser(sampleNames) {
  const host = new EventTarget();
  Object.defineProperty(window.chrome ||= {},"webview",{value:host});
  const {openEpub} = await import("./epub.mjs");
  const expect = (condition, msg) => { if (!condition) throw new Error(msg); };
  await (await import("/test-backup.mjs")).checkBackup(expect,openEpub,host);
  for (const v of [2,3]) {
    const data = new Uint8Array(await (await fetch("/sample"+v)).arrayBuffer());
    let loc, selection, shortcut, reports = 0;
    const container=document.getElementById("reader");
    const options={info:{fingerprint:"sample"+v,name:"test"},container,data,
      onFrame:doc=>doc.addEventListener("keydown",e=>{shortcut=e.key}),
      onLocation:l=>{loc=l},onSelection:(text,rect,capture)=>{selection={text,rect,capture}; reports++}};
    let reader=await openEpub(options);
    const cover=await reader.getCover();
    expect(cover instanceof Blob && cover.type==="image/png" && (await createImageBitmap(cover)).width===1,"embedded cover");
    const content=()=>container.querySelector("iframe").contentDocument;
    const frame=()=>container.querySelector("iframe");
    const {default:CFI}=await import("./vendor/epubcfi.mjs");
    const {ebookSelection}=await import("./annotation-anchors.mjs");
    function checkCfi(range,expected) {
      const doc=content(), sel=doc.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
      doc.dispatchEvent(new KeyboardEvent("keyup",{key:"Shift"}));
      const captured=selection.capture(), annotation=ebookSelection(range,loc);
      for (const anchor of [captured.anchor,annotation])
        expect(new CFI(anchor.cfi).toRange(doc).toString()===expected,
          "QA and annotation CFI round trip for element boundaries: "+expected);
      sel.removeAllRanges();
    }
    const boundaries=content().createRange(), nested=content().getElementById("nested");
    boundaries.selectNodeContents(content().getElementById("plain"));
    checkCfi(boundaries,"This distinction matters to the reader.");
    boundaries.selectNode(nested);
    checkCfi(boundaries,"This distinction matters to the reader.");
    boundaries.setStart(nested,1); boundaries.setEnd(nested,2);
    checkCfi(boundaries," matters to ");
    boundaries.setStart(nested.querySelector("strong").firstChild,3); boundaries.setEnd(nested,3);
    checkCfi(boundaries,"tinction matters to the reader.");
    content().dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));expect(shortcut==="Escape","iframe keyboard hook");
    expect(reader.chapters.length===2 && reader.chapters[1].label===(v===2?"Beta":"第二章"),"EPUB table of contents");
    const pixel=content().images[0]; await pixel.decode();
    expect(pixel.naturalWidth===1 && !window.injected && !content().querySelector("script,iframe") &&
      !content().images[1].getAttribute("src"),"passive book content and offline image");
    const {compileQuery,findMatches} = await import("./search-text.mjs");
    expect(!(await reader.searchText(0)).includes("parent.injected"),"search skips executable content");
    const hits = [...findMatches(await reader.searchText(1),compileQuery("73 段落文字"))];
    expect(hits.length===1,"search an unopened chapter");
    await reader.showSearchHit(1,hits[0],()=>true);
    const marked = [...content().defaultView.CSS.highlights.get("zpdf-search")][0];
    expect(loc.index===1 && marked.toString()==="73 段落文字" && marked.getBoundingClientRect().top<500,
      "locate and highlight exact result in second chapter");
    reader.clearSearchHit(); expect(!content().defaultView.CSS.highlights.has("zpdf-search"),"clear search highlight");
    const [opening] = [...findMatches(await reader.searchText(0),compileQuery("Start"))];
    let generation = 1;
    const pending = reader.showSearchHit(0,opening,()=>generation===1);
    generation++;
    await reader.showSearchHit(1,hits[0],()=>true);
    await pending;
    expect(loc.index===1 && content().defaultView.CSS.highlights.has("zpdf-search"),"latest search hit wins while another chapter is opening");
    await reader.go(reader.chapters[1].href+"#p33");
    expect(loc.index===1 && loc.cfi.startsWith("epubcfi("),"CFI navigation");
    const doc=content(), p=doc.getElementById("p33");
    expect(doc.defaultView.getComputedStyle(p).color==="rgb(11, 22, 33)","embedded stylesheet");
    reader.setFontSize(150);
    const y=p.getBoundingClientRect().top;
    expect(Math.abs(y)<100,"preserve paragraph on font change: "+y);
    reader.setLayout({typeface:"serif",leading:"loose",measure:"narrow"});
    expect(Math.abs(p.getBoundingClientRect().top)<100 && loc.within>0 && loc.within<1,
      "custom typography preserves the first visible paragraph and saves progress");
    reader.setMode("dark");
    expect(doc.defaultView.getComputedStyle(p).color==="rgb(226, 226, 217)","dark mode overrides publication colors");
    reader.setMode("light");
    expect(doc.defaultView.getComputedStyle(p).color==="rgb(11, 22, 33)","day mode restores original styling");
    const r=doc.createRange(); r.setStart(p.firstChild,2); r.setEnd(doc.getElementById("p34").firstChild,9);
    const sel=doc.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    doc.dispatchEvent(new KeyboardEvent("keyup",{key:"Shift"}));
    expect(selection.text.includes("34 段落") && selection.rect.top===frame().getBoundingClientRect().top+r.getBoundingClientRect().top,
      "cross-paragraph selection and host rectangle");
    const source = selection.capture(), exact = r.toString();
    expect(source.text === selection.text && source.anchor.href===loc.href && source.anchor.cfi.includes(","),
      "the selected text keeps its original paragraphs and a range locator");
    expect(source.before.includes("32 段落") && source.after.includes("35 段落") &&
      !source.before.includes("31 段落") && !source.after.includes("36 段落"), "only the adjacent paragraphs are offered as context");
    const beforeCopy = reports;
    doc.dispatchEvent(new KeyboardEvent("keyup", {key:"c", ctrlKey:true}));
    doc.dispatchEvent(new KeyboardEvent("keyup", {key:"Control"}));
    expect(reports === beforeCopy, "copying an existing selection does not open another translation");
    reader.destroy(); reader=await openEpub(options);
    expect(loc.layout.typeface==="serif" && loc.layout.measure==="narrow" &&
      content().documentElement.dataset.leading==="loose","per-book typography survives reopening");
    reader.setLayout({});
    expect(loc.href==="OPS/b.xhtml" && loc.fontSize===150 && Math.abs(content().getElementById("p33").getBoundingClientRect().top)<100,"reopen CFI");
    await reader.previous(); expect(loc.index===0,"previous chapter");
    reader.setFontSize(90);
    expect((await reader.revealSource(source.anchor)).includes("原文"), "source returns to original chapter after reopen");
    const mark = [...content().defaultView.CSS.highlights.get("zpdf-qa-source")][0];
    expect(mark.toString()===exact && mark.getBoundingClientRect().top < 500,
      "source flash spans the exact original text after reflow");
    expect((await reader.revealSource({href:source.anchor.href,cfi:""})).includes("章节") &&
      content().defaultView.scrollY===0,"chapter fallback for a missing exact locator");
    await reader.previous();
    await reader.next(); expect(loc.index===1,"next chapter");
    reader.destroy();
  }
  for (const type of ["wrapper","nocover"]) {
    const data=new Uint8Array(await (await fetch("/"+type)).arrayBuffer());
    const reader=await openEpub({info:{fingerprint:type},data,container:document.getElementById("reader")});
    expect((await reader.getCover())?.type === (type==="wrapper"?"image/png":undefined),"cover wrapper or absent cover: "+type);
    reader.destroy();
  }
  for (const [type,msg] of [["drm","DRM"],["fixed","固定版式"],["bad","解压"]]) {
    const data = new Uint8Array(await (await fetch("/"+type)).arrayBuffer());
    let reason;
    try { await openEpub({info:{fingerprint:type},data,container:document.getElementById("reader")}); }
    catch(e) { reason=e.message; }
    expect(reason?.includes(msg),"file rejection: "+type+" "+reason);
  }
  for (const [index,name] of sampleNames.entries()) {
    const container=document.getElementById("reader");
    const info={name,fingerprint:"external-sample-"+index,format:name.split(".").at(-1).toLowerCase()};
    const bytes=new Uint8Array(await (await fetch("/real-book/"+index)).arrayBuffer());
    const data=info.format==="epub" ? bytes : await (await import("./other-books.mjs")).asEpub(info,bytes);
    let capture;
    const reader=await openEpub({info,data,container,onSelection:(text,rect,source)=>{capture=source}});
    expect(reader.chapters.length>0 && reader.title,"sample metadata");
    let quote, source;
    for (const section of reader.sections) {
      await reader.go(section.path);
      const doc=container.querySelector("iframe").contentDocument;
      const walker=doc.createTreeWalker(doc.body,NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node=walker.currentNode;
        if (node.textContent.trim().length<4 || !node.parentElement.getClientRects().length) continue;
        const range=doc.createRange();
        range.selectNodeContents(node);
        doc.getSelection().removeAllRanges(); doc.getSelection().addRange(range);
        doc.dispatchEvent(new KeyboardEvent("keyup",{key:"Shift"}));
        source=capture?.(); quote=range.toString();
        if (source) break;
      }
      if (source) break;
    }
    expect(source?.text && source.anchor.cfi,info.format+" sample selection has a chapter locator");
    reader.setFontSize(125);
    expect((await reader.revealSource(source.anchor)).includes("原文"),info.format+" source return after reflow");
    const marked=container.querySelector("iframe").contentWindow.CSS.highlights.get("zpdf-qa-source");
    expect([...marked][0].toString()===quote,info.format+" sample source matches the original passage");
    reader.destroy();
  }
  await (await import("/test-navigation.mjs")).checkNavigation(expect, openEpub,host);
  await (await import("/test-annotations.mjs")).checkAnnotations(expect, openEpub);
  await (await import("/test-qa.mjs")).checkQaPanel();
}

const server=createServer(async(req,res)=>{
  const p=new URL(req.url,"http://localhost").pathname;
  try {
    if (p==="/") {res.setHeader("Content-Type","text/html;charset=utf-8");return res.end('<div id="reader" style="height:500px;width:600px"></div><script type="module" src="/check.mjs"></script>');}
    if (p==="/check.mjs") {res.setHeader("Content-Type","text/javascript");return res.end('('+inBrowser.toString()+')('+JSON.stringify(process.argv.slice(2).map(p=>path.basename(p)))+').then(()=>fetch("/passed")).catch(e=>fetch("/failed",{method:"POST",body:e.stack}));');}
    if (p==="/test-backup.mjs") {res.setHeader("Content-Type","text/javascript");return res.end(await readFile(new URL("./backup.browser.mjs",import.meta.url)));}
    if (p==="/test-annotations.mjs") {res.setHeader("Content-Type","text/javascript");return res.end(await readFile(new URL("./annotations.browser.mjs",import.meta.url)));}
    if (p==="/test-qa.mjs") {res.setHeader("Content-Type","text/javascript");return res.end(await readFile(new URL("./qa.browser.mjs",import.meta.url)));}
    if (p==="/test-navigation.mjs") {res.setHeader("Content-Type","text/javascript");return res.end(await readFile(new URL("./navigation.browser.mjs",import.meta.url)));}
    const real=p.match(/^\/real-book\/(\d+)$/);
    if (real && process.argv[2+Number(real[1])]) return res.end(await readFile(process.argv[2+Number(real[1])]));
    if (p==="/passed") {res.end();return done(); }
    if (p==="/failed") {let body=""; for await(const chunk of req) body+=chunk;res.end();return done(new Error(body));}
    if (/^\/(sample[23]|bad|drm|fixed|wrapper|nocover)$/.test(p)) return res.end(p==="/bad"?"broken":await fixture(p==="/sample2"?2:3,p.slice(1)));
    const file=path.resolve(web,"."+p);
    if (!file.startsWith(web)) {res.writeHead(403);return res.end();}
    res.setHeader("Content-Type",p.endsWith(".js")||p.endsWith(".mjs")?"text/javascript":p.endsWith(".css")?"text/css":"application/octet-stream");
    res.end(await readFile(file));
  } catch {res.writeHead(404);res.end();}
});
let done;
const result=new Promise((resolve,reject)=>{done=err=>err?reject(err):resolve()});
const profile=await mkdtemp(path.join(os.tmpdir(),"zpdf-epub-"));
const browser=process.env.BROWSER_PATH || path.join(process.env["ProgramFiles(x86)"]||"","Microsoft","Edge","Application","msedge.exe");
server.listen(0,"127.0.0.1");await once(server,"listening");
const processHandle=spawn(browser,["--headless","--window-size=1200,960","--disable-gpu","--no-first-run","--disable-background-networking","--remote-debugging-address=127.0.0.1","--remote-debugging-port=0","--user-data-dir="+profile,
  "http://127.0.0.1:"+server.address().port],{stdio:"ignore",windowsHide:true});
processHandle.once("error",done);
const timer=setTimeout(()=>done(new Error("Browser timed out")),45000);
try { await result;console.log("PASS: EPUB 2/3, navigation, offline images/CSS, CFI/font/reopen, selection, passive content, annotations, selection QA and reading backup/restore"); }
finally {
  clearTimeout(timer);
  server.close();server.closeAllConnections();
  try {
    // On Windows Edge can relaunch itself. Close the browser that owns this
    // unique profile through its own local DevTools endpoint.
    const [port, endpoint] = (await readFile(path.join(profile,"DevToolsActivePort"),"utf8")).trim().split(/\r?\n/);
    const socket = new WebSocket("ws://127.0.0.1:"+port+endpoint);
    await once(socket,"open");socket.send(JSON.stringify({id:1,method:"Browser.close"}));
    await once(socket,"close");
  } catch { processHandle.kill(); }
  processHandle.unref();
  if (path.dirname(profile)===os.tmpdir() && path.basename(profile).startsWith("zpdf-epub-"))
    await rm(profile,{recursive:true,force:true,maxRetries:2,retryDelay:150}).catch(()=>{});
}
