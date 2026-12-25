import {addEntry,changeEntry,listEntries} from "/annotation-store.mjs";
import {appendTurn,deleteThread,readConversation} from "/qa-store.mjs";
import {snapshotReader,restoreReader} from "/backup-data.mjs";
import {initBackup} from "/backup-dialog.mjs";

export async function checkBackup(expect,openEpub,host) {
  const book = "C".repeat(64), pdf = "D".repeat(64);
  const data = new Uint8Array(await (await fetch("/sample3")).arrayBuffer());
  const container = document.getElementById("reader");
  let loc, capture;
  const options = {info:{fingerprint:book,name:"portable.epub"},container,data,
    onLocation:where=>{loc=where},onSelection:(_text,_rect,fn)=>{capture=fn}};
  let reader = await openEpub(options);
  await reader.go("OPS/b.xhtml#p33");
  reader.setLayout({typeface:"kai",measure:"narrow",leading:"loose"});
  reader.setFontSize(135);
  const doc = container.querySelector("iframe").contentDocument;
  const range = doc.createRange();
  range.selectNodeContents(doc.getElementById("p33"));
  doc.getSelection().addRange(range);
  doc.dispatchEvent(new KeyboardEvent("keyup",{key:"Shift"}));
  const source = {...capture(),fingerprint:book,format:"epub"};
  const thread = {id:crypto.randomUUID(),book,source,title:"示例",updated:100};
  const turn = {id:crypto.randomUUID(),threadId:thread.id,sequence:0,created:100,question:"Q",
    text:"A",profileName:"PRIVATE",model:"PRIVATE",context:true,status:"complete"};
  await appendTurn(thread,turn,true);
  const note = {id:"qa-"+turn.id,kind:"highlight",book,created:101,title:"Example",
    note:"重点",anchor:source.anchor,label:source.label,quote:source.text};
  await addEntry(note);
  reader.destroy();
  localStorage.setItem("private-setting","PRIVATE");
  localStorage.setItem("position/"+pdf,JSON.stringify({page:3,activePage:4,count:8,left:20,top:72,zoom:1.5,rotation:90}));
  localStorage.setItem("original-colors/"+pdf,"1");
  const basic = await snapshotReader(false);
  expect(!basic.threads.length && !basic.turns.length && basic.annotations[0].note==="重点","Q&A opt-in and saved note");
  const backup = await snapshotReader(true);
  expect(backup.positions.length===2 && !JSON.stringify(backup).includes("PRIVATE"),"allowlist for local storage and profiles");
  await changeEntry(note,null);
  await deleteThread(thread.id);
  for (const key of ["position/"+pdf,"original-colors/"+pdf,"epub-position/"+book]) localStorage.removeItem(key);
  expect((await listEntries(book)).length===0,"clean import target");

  const markup = new DOMParser().parseFromString(await (await fetch("/index.html")).text(),"text/html");
  const dialog = markup.getElementById("readingBackup"), button = markup.getElementById("backupManage");
  document.body.append(button,dialog);
  const calls = [];
  let refresh = 0, shelf = false, snapshot;
  host.postMessage = ({id,type,payload})=>{
    calls.push(type);
    let result;
    if (type==="backup/open") result = {id:"preview-1",books:2,pages:1,created:new Date().toISOString(),reader:backup};
    if (type==="backup/restore") result = {books:2,pages:1};
    if (type==="backup/save") { snapshot=payload; result={books:2,pages:1}; }
    queueMicrotask(()=>host.dispatchEvent(new MessageEvent("message",{data:{id,ok:true,result}})));
  };
  const el = id=>document.getElementById(id);
  const click = async id=>{
    el(id).click();
    for (let i=0;i<100 && dialog.getAttribute("aria-busy")==="true";i++)
      await new Promise(r=>setTimeout(r,10));
    expect(dialog.getAttribute("aria-busy")!=="true","backup action timed out: "+id);
  };
  initBackup(()=>shelf,()=>{ refresh++; });
  button.click();
  expect(el("backupOpen").disabled && !el("backupSave").disabled,"restore needs shelf");
  dialog.close();
  await new Promise(r=>setTimeout(r,50));
  shelf=true;
  button.click();
  await click("backupOpen");
  expect(!el("backupApply").hidden && el("backupCounts").children.length===6 &&
    !el("backupQa").checked && (await listEntries(book)).length===0,"preview makes no changes");
  await click("backupBack");
  expect(calls.join(",")==="backup/open,backup/cancel","cancel preview");
  await click("backupOpen");
  el("backupQa").checked=true;
  await click("backupApply");
  expect(refresh===1 && el("backupStatus").textContent.includes("新增"),"restore from preview: "+el("backupStatus").textContent);
  const restored = (await listEntries(book))[0], qa = await readConversation(thread.id);
  expect(qa.thread.imported && qa.turns[0].text==="A" && "qa-"+qa.turns[0].id===restored.id,"linked QA notes");
  expect(localStorage.getItem("original-colors/"+pdf)==="1" &&
    JSON.parse(localStorage.getItem("position/"+pdf)).activePage===4,"PDF settings and position");
  reader = await openEpub({...options,info:{...options.info,name:"renamed.epub"}});
  expect(loc.index===1 && loc.fontSize===135 && loc.layout.leading==="loose","restored chapter and layout");
  expect((await reader.revealSource(restored.anchor)).includes("原文"),"restored anchor");
  const mark = container.querySelector("iframe").contentWindow.CSS.highlights.get("zpdf-qa-source");
  expect([...mark][0].toString().trim()===source.text,"exact original text after restore");
  reader.destroy();
  await changeEntry(restored,{title:"NEW",note:"NEW"});
  localStorage.setItem("position/"+pdf,JSON.stringify({page:6}));
  const second = await restoreReader(backup,true);
  expect(!second.positions && !second.annotations && !second.threads &&
    (await listEntries(book))[0].note==="NEW" && JSON.parse(localStorage.getItem("position/"+pdf)).page===6,
    "re-import preserves edited data");
  await click("backupSave");
  expect(snapshot.threads.length===0 && snapshot.annotations[0].note==="NEW" && calls.every(c=>c.startsWith("backup/")),
    "no QA or translation calls");
  const closed = new Promise(resolve=>dialog.addEventListener("close",resolve,{once:true}));
  dialog.close();
  await closed;
  dialog.remove();button.remove();
  delete host.postMessage;
}
