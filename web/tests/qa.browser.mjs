// Use a fresh same-origin window so that the WebView bridge binds to this fake host.
export async function checkQaPanel() {
  const frame = document.createElement("iframe");
  frame.srcdoc = '<script type="module">import {runQaFixture} from "/test-qa.mjs";' +
    'runQaFixture().then(() => parent.postMessage({qa:true},parent.location.origin),' +
    'e => parent.postMessage({qa:false,error:e.stack},parent.location.origin));</script>';
  try {
    await new Promise((resolve,reject) => {
      function receive(event) {
        if (event.source !== frame.contentWindow || event.origin !== location.origin || !("qa" in event.data)) return;
        window.removeEventListener("message",receive);
        event.data.qa ? resolve() : reject(new Error(event.data.error));
      }
      window.addEventListener("message",receive);
      document.body.append(frame);
    });
  } finally { frame.remove(); }
}

export async function runQaFixture() {
  document.body.innerHTML = '<header><button id="annotationsToggle"></button></header><main></main><button id="askSelection"></button>';
  const el = id => document.getElementById(id);
  const expect = (ok,message) => { if (!ok) throw new Error(message); };
  async function until(check,message) {
    for (let i=0; i<120; i++) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve,15));
    }
    throw new Error(message);
  }
  const bus = new EventTarget(), asks = [], stops = [], notes = [], jumps = [];
  Object.defineProperty(window.chrome ||= {}, "webview", {value:bus});
  const first = {id:crypto.randomUUID(), name:"模型一", model:"test-one", baseUrl:"https://one.invalid/v1", hasSecret:true};
  const second = {id:crypto.randomUUID(), name:"模型二", model:"test-two", baseUrl:"https://two.invalid/v1", hasSecret:true};
  const profiles = {profiles:[first,second],activeId:first.id};
  const dispatch = data => bus.dispatchEvent(new MessageEvent("message",{data}));
  bus.postMessage = request => {
    if (request.type === "qa/ask") { asks.push(request); return; }
    if (request.type === "qa/stop") stops.push(request.payload);
    if (request.type === "qa/select") profiles.activeId = request.payload.id;
    queueMicrotask(() => dispatch({id:request.id,ok:true,result:structuredClone(profiles)}));
  };
  function delta(request,text) {
    dispatch({event:"qa/delta",data:{fingerprint:request.payload.fingerprint,requestId:request.payload.requestId,text}});
  }
  const {initQaPanel} = await import("/qa-panel.mjs");
  const original = {fingerprint:crypto.randomUUID(),format:"epub"};
  let book = original;
  const qa = initQaPanel({getBook:()=>book,goToSource:async s=>{jumps.push(s);return "已定位";},
    saveNote:async (...args)=>notes.push(args)});
  const source = {...book,label:"第一章",text:"第一段。\nA second paragraph.",before:"前段",after:"后段",anchor:{href:"intro"}};
  expect(el("qaToggle").disabled && el("askSelection").disabled,"disable both QA actions before the first book is ready");
  qa.setBook(book); qa.setBook(null);
  el("qaToggle").click();
  expect(el("qaToggle").disabled && el("askSelection").disabled && el("qaPanel").hidden,"disable actions while reopening");
  qa.setBook(book);
  expect(!el("qaToggle").disabled && !el("askSelection").disabled,"enable actions when the reopened book is ready");
  qa.openSelection(source);
  await until(()=>el("qaModel").value===first.id,"load saved QA profiles");
  el("qaPrompts").firstChild.click();
  expect(!el("qaContext").checked && el("qaSelection").textContent===source.text &&
    el("qaQuestion").value && !asks.length,"private draft preview and prompt selection");
  el("qaModel").value=second.id; el("qaModel").dispatchEvent(new Event("change"));
  await until(()=>el("qaDestination").textContent.includes(second.baseUrl),"selected destination");
  el("qaContext").click();
  expect(!el("qaContextPreview").hidden && el("qaBefore").textContent===source.before &&
    el("qaAfter").textContent===source.after,"optional exact context preview");
  el("qaPreview").click();
  expect(el("qaPreviewDialog").open && el("qaPreviewModel").textContent.includes(second.baseUrl) &&
    el("qaPayload").textContent.includes(source.text) && el("qaPayload").textContent.includes(source.before) &&
    el("qaPayload").textContent.includes(source.after) && !asks.length,"preview inspects exact local material without sending");
  el("qaPreviewDialog").close();
  function submit(question) {
    el("qaQuestion").value=question; el("qaQuestion").dispatchEvent(new Event("input"));
    el("qaComposer").requestSubmit();
  }
  submit("解释这一段"); el("qaComposer").requestSubmit();
  await until(()=>asks.length===1,"only one request for double submit");
  const a = asks[0], sent = a.payload;
  expect(sent.selection===source.text && sent.before===source.before && sent.after===source.after &&
    sent.history.length===0 && sent.baseUrl===second.baseUrl && sent.profileId===second.id && sent.model===second.model,
    "confirmed selection, context and destination in native request");
  delta(a,"部分"); await until(()=>document.querySelector(".qaReplyText")?.textContent==="部分","stream into answer");
  dispatch({id:a.id,ok:true,result:{text:"完整回答"}});
  await until(()=>el("qaStop").hidden && document.querySelector(".qaReplyText")?.textContent==="完整回答","final answer");
  el("qaSource").click(); document.querySelector(".qaReplySource").click(); document.querySelector(".qaSaveNote").click();
  await until(()=>el("qaNoteEditor").open,"note editor ready");
  el("qaNoteText").value="自己的笔记"; el("qaNoteSave").click();
  await until(()=>!el("qaNoteEditor").open && notes.length===1,"save edited note");
  const {addEntry} = await import("/annotation-store.mjs");
  await addEntry({id:"qa-"+notes[0][2],book:book.fingerprint,note:"上次改过的笔记",title:"我的标题"});
  document.querySelector(".qaSaveNote").click();
  await until(()=>el("qaNoteEditor").open,"reopen saved note");
  expect(el("qaNoteText").value==="上次改过的笔记","retrieve edited excerpt instead of overwriting with raw answer");
  el("qaNoteCancel").click();
  expect(notes[0][0].anchor.href==="intro" && notes[0][1]==="自己的笔记" && notes[0][2] &&
    jumps.length===2 && jumps.every(s=>s.text===source.text && s.anchor.href==="intro"),
    "source and stable response identity reach navigation and note builder");
  el("qaContext").click(); el("qaPreview").click();
  expect(el("qaPayload").textContent.includes("完整回答") && !el("qaPayload").textContent.includes(source.before) &&
    asks.length===1,"preview includes completed history and excludes unchecked context");
  el("qaPreviewDialog").close();
  submit("追问");
  await until(()=>asks.length===2,"follow-up"); const b=asks[1];
  expect(!b.payload.before && !b.payload.after && JSON.stringify(b.payload.history)===JSON.stringify([
    {role:"user",content:"解释这一段"},{role:"assistant",content:"完整回答"}]),"complete history and explicit context scope");
  delta(b,"保留的部分"); el("qaStop").click(); delta(b,"丢弃的部分");
  dispatch({id:b.id,ok:true,result:{text:"过期回答"}});
  expect(stops.length===1 && stops[0].requestId===b.payload.requestId && el("qaMessages").textContent.includes("已停止"),
    "stop targets native request and marks retained partial reply");
  submit("试试出错"); await until(()=>asks.length===3,"send error test");
  expect(asks[2].payload.history.length===2,"stopped turn excluded from follow-up");
  dispatch({id:asks[2].id,ok:false,error:"模型暂时不可用"});
  await until(()=>el("qaMessages").textContent.includes("模型暂时不可用"),"show provider error");
  document.querySelectorAll(".qaRetry")[1].click();
  expect(el("qaQuestion").value==="试试出错" && asks.length===3,"explicit retry drafts the failed question");
  el("qaUseHistory").click();
  el("qaPreview").click();
  expect(!el("qaPayload").textContent.includes("完整回答") && !el("qaPayload").textContent.includes("保留的部分"),
    "no answers in history-free preview");
  el("qaPreviewDialog").close();
  submit("换书之前"); await until(()=>asks.length===4,"send before book switch");
  expect(!asks[3].payload.history.length,"unchecked history omits previous replies");
  book={fingerprint:crypto.randomUUID(),format:"pdf"}; qa.setBook(book); el("qaToggle").click();
  delta(asks[3],"旧书"); dispatch({id:asks[3].id,ok:true,result:{text:"过期回答"}});
  expect(stops.length===2 && !el("qaEmpty").hidden && !el("qaMessages").textContent,"switch cancels and isolates by book");
  book=original; qa.setBook(book); el("qaToggle").click();
  await until(()=>el("qaMessages").children.length===4,"restore persisted history by fingerprint");
  expect(el("qaMessages").textContent.includes("保留的部分") && !/丢弃的部分|过期回答|旧书/.test(el("qaMessages").textContent),
    "stopped partial text persisted and late events ignored");
  const threadId = el("qaHistory").value;
  const {listThreads,readConversation,appendTurn,deleteThread} = await import("/qa-store.mjs");
  const {thread} = await readConversation(threadId);
  await appendTurn(thread,{id:crypto.randomUUID(),threadId,sequence:4,created:Date.now(),question:"另一窗口的问题",
    text:"另一窗口的回答",status:"complete",model:second.model,profileName:second.name,context:false},false);
  submit("保留我的草稿");
  await until(()=>el("qaMessages").textContent.includes("另一窗口的回答") && el("qaStop").hidden,
    "recover from external append and reload current history");
  expect(asks.length===4 && el("qaQuestion").value==="保留我的草稿" && el("qaMessages").textContent.includes("另一窗口的回答"),
    "stale send preserves draft and does not contact the model");
  await deleteThread(threadId); el("qaClose").click(); el("qaToggle").click();
  await until(()=>el("qaHistory").value && el("qaHistory").value!==threadId,"deleted externally becomes a new draft");
  expect(el("qaQuestion").value==="保留我的草稿" && el("qaSelection").textContent===source.text && asks.length===4,
    "reopening after external delete preserves draft and selection");
  el("qaComposer").requestSubmit(); await until(()=>asks.length===5,"resend draft explicitly");
  expect(asks[4].payload.history.length===0,"new selection starts without deleted history");
  dispatch({id:asks[4].id,ok:true,result:{text:"### 新回答\n- **解释** <img src=x> ![x](https://example.invalid)"}});
  await until(()=>el("qaStop").hidden,"new answer complete");
  expect(el("qaMessages").querySelectorAll("strong").length===2 && !el("qaMessages").querySelector("img,a") &&
    el("qaMessages").textContent.includes("<img src=x>"),"render only inert text and safe presentation");
  const newId = el("qaHistory").value;
  el("qaQuestion").value="还没写完的追问";
  qa.openSelection({...source,text:"另一个选段"});
  const pending = el("qaHistory").value;
  el("qaQuestion").value="新问题";
  el("qaHistory").value=newId; el("qaHistory").dispatchEvent(new Event("change"));
  await until(()=>el("qaQuestion").value==="还没写完的追问","restore unsent follow-up");
  el("qaHistory").value=pending; el("qaHistory").dispatchEvent(new Event("change"));
  expect(el("qaQuestion").value==="新问题" && el("qaSelection").textContent==="另一个选段" &&
    asks.length===5 && (await listThreads(book.fingerprint)).length===1,"unsent drafts stay local in memory");
  window.confirm=()=>true; el("qaDelete").click();
  await until(()=>el("qaHistory").value===newId && el("qaQuestion").value==="还没写完的追问","discard just the draft");
  el("qaDelete").click();
  await until(()=>!el("qaEmpty").hidden && !el("qaHistory").value,"delete conversation");
  expect((await listThreads(original.fingerprint)).length===0 && (await readConversation(newId)).turns.length===0 &&
    (await readConversation(threadId)).turns.length===0,
    "delete removes the thread and all turns");
}
