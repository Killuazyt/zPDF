import test from "node:test";
import assert from "node:assert/strict";
import {validateReader} from "../src/backup-data.mjs";

function example() {
  const book = "A".repeat(64), id = crypto.randomUUID(), threadId = crypto.randomUUID();
  const anchor = {page:2,point:[30,40],pages:[{page:2,rects:[[30,40,130,45]]}]};
  const source = {fingerprint:book,format:"pdf",text:"sample",anchor,label:"p2",before:"",after:""};
  return {
    positions:[{book,kind:"pdf",location:{page:2,activePage:3,count:12,left:-1,top:400,zoom:"page-width",rotation:90}}],
    annotations:[{book,id:"qa-"+id,kind:"highlight",label:"p2",created:1,title:"Test",quote:"line",note:"笔记",anchor}],
    threads:[{id:threadId,book,updated:20,title:"sample",count:1,source}],
    turns:[{id,threadId,sequence:0,created:20,question:"Q",text:"A",status:"complete"}],
  };
}

test("backup uses an allowlist including anchors, never settings, paths or provider metadata",()=>{
  const raw = example();
  for (const item of [raw,raw.threads[0],raw.turns[0],raw.annotations[0],raw.positions[0].location])
    Object.assign(item,{secret:"NOEXPORT",path:"NOEXPORT",profileName:"NOEXPORT",model:"NOEXPORT",url:"NOEXPORT"});
  const clean = validateReader(raw);
  assert.doesNotMatch(JSON.stringify(clean),/NOEXPORT/);
  assert.deepEqual(validateReader(clean),clean);
  assert.equal(clean.positions[0].location.rotation,90);
  assert.deepEqual(clean.annotations[0].anchor,raw.annotations[0].anchor);
  assert.equal(clean.annotations[0].id,"qa-"+clean.turns[0].id);
});
test("invalid, duplicate and cross-book records fail before import",()=>{
  for (const corrupt of [
    b=>b.positions[0].location.zoom="Infinity",
    b=>b.annotations[0].anchor.pages[0].rects[0]=[0,1,NaN,2],
    b=>b.annotations[0].book="../escaped",
    b=>b.annotations.push(b.annotations[0]),
    b=>b.threads[0].source.fingerprint="B".repeat(64),
    b=>b.threads[0].count=3,
    b=>b.threads[0].source.anchor={href:"file:///outside",cfi:""},
    b=>b.turns[0].sequence=1,
    b=>b.turns[0].threadId=crypto.randomUUID(),
    b=>b.turns[0]=null,
    b=>b.turns.push(b.turns[0]),
  ]) {
    const data = example();
    corrupt(data);
    assert.throws(()=>validateReader(data),/阅读/);
  }
});
test("portable book layout keeps only chapter identity, typography and position",()=>{
  for (const format of ["epub","txt","mobi","azw3"]) {
    const data = example();
    const anchor = {href:"OPS/text.xhtml",cfi:"epubcfi(/6/2!/4/4:8)"};
    data.threads[0].source = {...data.threads[0].source,format,anchor};
    data.annotations[0].anchor = anchor;
    data.positions[0] = {kind:"ebook",book:"A".repeat(64),location:{...anchor,
      fontSize:125,layout:{typeface:"serif",measure:"wide",leading:"loose"},index:1,count:3,within:.7}};
    const checked = validateReader(data);
    assert.deepEqual(checked.threads[0].source.anchor,anchor);
    assert.equal(checked.positions[0].location.layout.leading,"loose");
    assert.equal(checked.positions[0].location.fontSize,125);
  }
});
