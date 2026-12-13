import assert from "node:assert/strict";
import { test } from "node:test";
import { getDocument, GlobalWorkerOptions } from "../dist/vendor/pdf.min.mjs";

// Two objects far apart force PDF.js to request the end of the document
// before the middle. The fixture is generated locally and contains no books.
const text = "BT /F1 18 Tf 32 130 Td (Native range reader) Tj ET";
const objects = [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 180] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  "<< /Length " + text.length + " >>\nstream\n" + text + "\nendstream",
];
let pdf = "%PDF-1.5\n";
const offsets = [];
for (const [index, object] of objects.entries()) {
  offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n \n");
  pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
}
pdf += "%" + "x".repeat(1_500_000) + "\n";
const xref = pdf.length;
pdf += "xref\n0 6\n0000000000 65535 f \n" + offsets.join("") +
  "trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n" + xref + "\n%%EOF";
const bytes = Buffer.from(pdf, "ascii");
const info = { name: "range.pdf", fingerprint: "local-test", length: bytes.length };

const host = new EventTarget();
globalThis.window = { chrome: { webview: host } };
const { bookSource, chunkSize } = await import("../dist/book.mjs");
// Mozilla's compatibility worker supplies the newer JS built-ins missing
// from Node 22/24. The range transport under test is the shipped browser code.
GlobalWorkerOptions.workerSrc = new URL("../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url).href;
function mockHost(read) {
  const ranges = [];
  host.postMessage = ({ id, type, payload }) => {
    assert.equal(type, "book/read");
    const { fingerprint, begin, end } = payload;
    assert.equal(fingerprint, info.fingerprint);
    assert.ok(begin >= 0 && begin < end && end <= bytes.length && end - begin <= chunkSize);
    ranges.push([begin, end]);
    Promise.resolve().then(() => read ? read(begin, end) : bytes.subarray(begin, end)).then(
      chunk => ({ id, ok: true, result: { base64: chunk.toString("base64") } }),
      error => ({ id, ok: false, error: error.message }),
    ).then(data => host.dispatchEvent(new MessageEvent("message", { data })));
  };
  return ranges;
}

test("scanned QA context is bounded to nearby lines in the selection column and corrected quote", async () => {
  const {boxSource} = await import("../dist/qa-source.mjs");
  const width = 600, height = 800;
  const getViewport = () => ({width,height,convertToPdfPoint:(x,y) => [x,height-y]});
  const lines = Array.from({length:7},(_,i) => ({
    words:[{x:30,y:40+i*18,width:160,height:12,text:"左栏"+i},
      {x:320,y:40+i*18,width:180,height:12,text:"右栏"+i}]}));
  const rows = [{region:{x:30/width,y:94/height,width:160/width,height:12/height},text:"纠正后的引文"}];
  const data = boxSource({pdfPage:{getViewport}},7,rows,rows[0].text,{width,height,lines});
  assert.equal(data.text,"纠正后的引文");
  assert.equal(data.label,"第 7 页");
  assert.deepEqual(data.anchor.pages,[{page:7,rects:[[30,706,190,694]]}]);
  assert.deepEqual([data.before,data.after],["左栏1\n左栏2","左栏4\n左栏5"]);
  const cold = boxSource({pdfPage:{getViewport}},7,rows,"纠正后的引文",null);
  assert.deepEqual([cold.before,cold.after],["",""]);
});

test("an OCR gutter shared by consecutive rows keeps each column together in search", async () => {
  const {ocrPageText} = await import("../dist/pdf-navigation.mjs");
  const word = (text,x,y,width) => ({text,x,y,width,height:12});
  const title = {words:[word("Heading",260,8,70)]};
  const pairs = [0,1,2,3].map(i => [word("left"+i,50,40+i*18,180),word("right"+i,310,40+i*18,200)]);
  const footer = {words:[word("Footer",260,145,70)]};
  // Recognition can give a merged line or two row-major lines at the same y.
  for (const body of [pairs.map(words=>({words})),pairs.flatMap(p=>p.map(w=>({words:[w]})))]) {
    const shortLastLine = {words:[word("left4",50,112,85)]};
    const result = {width:600,height:320,lines:[title,...body,shortLastLine,footer]};
    const {text,parts} = ocrPageText(result);
    assert.equal(text,"Heading\nleft0\nleft1\nleft2\nleft3\nleft4\nright0\nright1\nright2\nright3\nFooter\n");
    assert.equal(parts[2].item,pairs[1][0], "search locations retain original word geometry");
  }
  // A stray wide gap on a single line cannot reorganize the surrounding text.
  const single = {width:600,height:320,lines:[title,{words:pairs[0]},footer]};
  assert.equal(ocrPageText(single).text,"Heading\nleft0 right0\nFooter\n");
  const ordered = [0,1].flatMap(side => pairs.map(p=>({words:[p[side]]})));
  const note = {words:[word("Note",50,112,70)]};
  assert.match(ocrPageText({...single,lines:[...ordered,note]}).text,/right3\nNote\n$/);
});

test("suppressing the final OCR word cannot bring stale native text back into search", async () => {
  const {createPdfSearch,ocrPageText} = await import("../dist/pdf-navigation.mjs");
  let result = {width:100,height:150,revision:1,lines:[{words:[{text:"A"},{text:"书",joinBefore:""}]}]};
  assert.equal(ocrPageText(result).text,"A书\n");
  host.postMessage=({id,type}) => queueMicrotask(()=>host.dispatchEvent(new MessageEvent("message",
    {data:{id,ok:true,result:type==="ocr/cached-pages" ? [1] : result}})));
  const doc = {getPage:()=>{throw new Error("Expected corrected OCR to supersede the native layer")}};
  const search = createPdfSearch(doc,info.fingerprint,"auto");
  await search.syncCache();
  assert.equal((await search.text(1)).text,"A书\n");
  result={width:100,height:150,revision:2,lines:[]};
  const refreshed = createPdfSearch(doc,info.fingerprint,"auto");
  await refreshed.syncCache();
  assert.equal((await refreshed.text(1)).text,"");
});

test("PDF.js opens a document using only bounded desktop range reads", async () => {
  const ranges = mockHost();
  const source = await bookSource(info, assert.fail);
  const task = getDocument({ ...source, disableStream: true, disableAutoFetch: true, useSystemFonts: true });
  try {
    const doc = await task.promise;
    assert.equal(doc.numPages, 1);
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    assert.ok(content.items.some(item => item.str === "Native range reader"));
    assert.deepEqual(ranges[0], [0, chunkSize]);
    assert.ok(ranges.some(([, end]) => end === bytes.length));
  } finally { await task.destroy(); }
});

test("search preserves native PDF offsets and computes zoom-independent geometry without OCR", async () => {
  const {createPdfSearch} = await import("../dist/pdf-navigation.mjs");
  const {compileQuery,findMatches} = await import("../dist/search-text.mjs");
  const task = getDocument({data:new Uint8Array(bytes),useSystemFonts:true});
  const doc = await task.promise;
  try {
    const calls = [];
    host.postMessage = ({id,type}) => {
      calls.push(type);
      queueMicrotask(() => host.dispatchEvent(new MessageEvent("message",{data:{id,ok:false,error:"no OCR installed"}})));
    };
    const search = createPdfSearch(doc,info.fingerprint,"auto");
    assert.equal(await search.syncCache(),false);
    const {text:body} = await search.text(1);
    const [hit] = [...findMatches(body,compileQuery("RANGE reader"))];
    assert.equal(body.slice(hit.start,hit.end),"range reader");
    const [quad] = await search.quads(1,hit);
    assert.ok(quad[0][0] > 32 && quad[1][0] > quad[0][0]);
    assert.ok(quad[0][1] > quad[3][1]);
    assert.deepEqual(calls,["ocr/cached-pages"]);
  } finally {await task.destroy();}
});

test("searches cached OCR across lines and only runs recognition when requested", async () => {
  const {createPdfSearch} = await import("../dist/pdf-navigation.mjs");
  const {compileQuery,findMatches} = await import("../dist/search-text.mjs");
  const data={width:300,height:200,lines:[
    {words:[{text:"中文",x:5,y:30,width:40,height:20}]},
    {words:[{text:"图书",x:5,y:60,width:40,height:20}]}]};
  const calls=[];
  host.postMessage=({id,type}) => {
    calls.push(type);
    const result=type==="ocr/cached-pages" ? [1] : data;
    queueMicrotask(()=>host.dispatchEvent(new MessageEvent("message",{data:{id,ok:true,result}})));
  };
  const doc={getPage:async()=>({getTextContent:async()=>({items:[]}),
    getViewport:()=>({width:300,height:200,convertToPdfPoint:(x,y)=>[x,200-y]})})};
  const search=createPdfSearch(doc,"scanned-test","auto");
  await search.syncCache();
  const [hit]=[...findMatches((await search.text(1)).text,compileQuery("文图"))];
  const quads=await search.quads(1,hit);
  assert.equal(quads.length,2);
  assert.deepEqual(quads[0][0],[25,170]);
  assert.equal((await search.text(2)).text,""); assert.ok(search.missing.has(2));
  assert.ok(!calls.includes("ocr"));
  assert.match((await search.text(2,true)).text,/中文/); assert.ok(!search.missing.has(2));
  assert.equal(calls.filter(type=>type==="ocr").length,1);
  await search.syncCache();
  assert.equal((await search.text(2)).text,"");
  assert.ok(search.missing.has(2),"a removed OCR cache entry is no longer searchable");
  assert.equal([...findMatches("(.*) [x]",compileQuery("(.*)"))].length,1);
  for (const spelling of ["clarity","clar-ity"]) {
    const raw="Text with clar-\nity in the source.";
    const [split]=[...findMatches(raw,compileQuery(spelling))];
    assert.equal(raw.slice(split.start,split.end),"clar-\nity");
    assert.equal(split.snippet.slice(split.matchStart,split.matchEnd),"clar- ity");
  }
  assert.equal([...findMatches("re-enter",compileQuery("reenter"))].length,0);
});

test("return to the previous passage, branch and cancel late jumps on a book switch", async () => {
  const {createJumpHistory} = await import("../dist/jump-history.mjs");
  let location = 1, back, next;
  const jumps = createJumpHistory({
    capture:()=>({key:location}),
    async restore(target,current) { await Promise.resolve(); if (current()) location=target.key; },
    changed:(a,b)=>{ back=a?.key; next=b?.key; },
    report:assert.fail
  });
  jumps.remember(); jumps.remember(); location=12;
  await jumps.back();
  assert.deepEqual([location,back,next],[1,undefined,12]);
  await jumps.forward();
  assert.deepEqual([location,back,next],[12,1,undefined]);
  await jumps.back();
  jumps.remember(); location=24;
  assert.equal(next,undefined);
  const pending=jumps.back();
  jumps.reset(); location=40; await pending;
  assert.deepEqual([location,back,next],[40,undefined,undefined]);
});

test("library titles and progress handle old records and single-section books", async () => {
  const {displayTitle,readingProgress} = await import("../dist/library.mjs");
  assert.equal(displayTitle("Collected works (Author) (z-library.test).PDF"),"Collected works (Author)");
  assert.equal(displayTitle("Stories (第二版).epub"),"Stories (第二版)");
  assert.equal(readingProgress({format:"pdf"},12,undefined),null);
  assert.equal(readingProgress({format:"pdf"},12,24).fraction,.5);
  assert.equal(readingProgress({format:"txt"},1,1,.25).fraction,.25);
  assert.equal(readingProgress({format:"epub"},2,5,.5).fraction,.3);
});

test("a large PDF.js range receives one complete contiguous reply", async () => {
  mockHost();
  const { range } = await bookSource(info, assert.fail);
  const received = [];
  range.transportReady(event => received.push(event));
  const begin = 311, end = chunkSize * 3 + 123;
  await range.requestDataRange(begin, end);
  assert.equal(received.length, 1);
  assert.equal(received[0].begin, begin);
  assert.deepEqual(Buffer.from(received[0].chunk), bytes.subarray(begin, end));
});

test("a short native read reports an error and stops the transport", async () => {
  const ranges = mockHost((begin, end) => bytes.subarray(begin, begin === 0 ? end : end - 1));
  const errors = [];
  const { range } = await bookSource(info, err => errors.push(err));
  range.transportReady(() => assert.fail("Incomplete data reached PDF.js"));
  await range.requestDataRange(chunkSize, 4 * chunkSize);
  await range.requestDataRange(2 * chunkSize, 3 * chunkSize);
  assert.equal(errors.length, 1);
  assert.equal(ranges.length, 2);
});

test("switching books drops an in-flight read from the old document", async () => {
  let release;
  const ranges = mockHost((begin, end) => begin === 0 ? bytes.subarray(begin, end)
    : new Promise(resolve => { release = () => resolve(bytes.subarray(begin, end)); }));
  const { range } = await bookSource(info, assert.fail);
  range.transportReady(() => assert.fail("Old document delivered data after cancellation"));
  const reading = range.requestDataRange(chunkSize, 4 * chunkSize);
  await Promise.resolve();
  range.abort();
  release();
  await reading;
  assert.equal(ranges.length, 2);
});
