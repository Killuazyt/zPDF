import { rpc, onQaDelta } from "./bridge.mjs";
import { showQaSettings } from "./qa-settings.mjs";
import { renderAnswer } from "./qa-format.mjs";
import { getEntry } from "./annotation-store.mjs";
import { listThreads, readConversation, appendTurn, updateReply, deleteThread } from "./qa-store.mjs";

const presets = {
  "解释这段":"请用中文解释这段话在说什么，保留重要的外文术语。",
  "拆解长句":"请拆解这段话里的长句，指出主干、修饰关系和代词的指代。",
  "梳理论证":"作者在这里想说明什么？请根据原文指出前提、推理和结论。"
};

function button(label, action, className = "") {
  const node = document.createElement("button");
  node.type = "button"; node.textContent = label; node.className = className;
  node.onclick = action;
  return node;
}

function historyFor(turns, remaining) {
  const history = [];
  for (let i = turns.length-1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.status !== "complete") continue;
    const size = turn.question.length + turn.text.length;
    if (history.length >= 128 || size > remaining) break;
    history.unshift({role:"user",content:turn.question},{role:"assistant",content:turn.text});
    remaining -= size;
  }
  return history;
}

export function initQaPanel({getBook, goToSource, saveNote}) {
  const el = id => document.getElementById(id);
  const panel = document.createElement("aside");
  panel.id = "qaPanel"; panel.hidden = true; panel.setAttribute("aria-labelledby","qaTitle");
  panel.innerHTML = `
    <div class="qaHeading"><h2 id="qaTitle">选段问答</h2><button id="qaClose" type="button" class="icon" aria-label="关闭选段问答">×</button></div>
    <div class="qaSessions"><select id="qaHistory" aria-label="本书的选段对话"></select><button id="qaDelete" type="button">删除对话</button></div>
    <div id="qaBody">
      <p id="qaEmpty">在正文中划选一段文字，点「问 AI」开始。</p>
      <section id="qaMaterial" hidden>
        <div class="qaSourceHeading"><strong>选段原文</strong><button id="qaSource" type="button" title="回到原文"></button></div>
        <blockquote id="qaSelection"></blockquote>
        <label id="qaContextLabel"><input id="qaContext" type="checkbox"> 附上前后文</label>
        <div id="qaContextPreview" hidden>
          <div id="qaBeforeGroup"><strong>前文</strong><p id="qaBefore"></p></div>
          <div id="qaAfterGroup"><strong>后文</strong><p id="qaAfter"></p></div>
        </div>
      </section>
      <div id="qaMessages"></div>
    </div>
    <form id="qaComposer">
      <div class="qaModels"><label for="qaModel">模型</label><select id="qaModel" aria-label="本次问答模型"></select><button id="qaConfigure" type="button">模型设置</button></div>
      <p id="qaDestination"></p>
      <div id="qaPrompts"></div>
      <textarea id="qaQuestion" rows="2" aria-label="问题" placeholder="输入你的问题…"></textarea>
      <div class="qaActions"><label id="qaCarry"><input id="qaUseHistory" type="checkbox" checked><span id="qaHistoryInfo"></span></label>
        <button id="qaStop" type="button" hidden>停止生成</button>
        <button id="qaPreview" type="button" title="核对将发送的阅读材料" aria-haspopup="dialog">预览</button>
        <button id="qaSend" type="submit" class="primary" title="发送（Ctrl+Enter）">发送</button></div>
      <p id="qaError" role="status" hidden></p>
    </form>`;
  document.querySelector("main").append(panel);
  const toggle = button("选段问答",() => { if (panel.hidden) reveal(); else hide(); });
  const toggleText = document.createElement("span");
  toggleText.textContent = toggle.textContent;
  toggle.replaceChildren(toggleText); toggle.title = "选段问答";
  toggle.id = "qaToggle"; toggle.setAttribute("aria-controls",panel.id); toggle.setAttribute("aria-expanded","false");
  toggle.setAttribute("aria-label","选段问答");
  el("annotationsToggle").after(toggle);

  const editor = document.createElement("dialog");
  editor.id = "qaNoteEditor"; editor.setAttribute("aria-labelledby","qaNoteTitle");
  editor.innerHTML = `<form method="dialog"><div class="dialogHeader"><h2 id="qaNoteTitle">摘为笔记</h2></div>
    <div class="fields"><label for="qaNoteText">笔记内容</label><textarea rows="9" id="qaNoteText" required></textarea><p id="qaNoteStatus" role="status"></p></div>
    <div class="dialogActions"><button type="button" id="qaNoteCancel">取消</button><button id="qaNoteSave" class="primary" type="submit">保存笔记</button></div></form>`;
  document.body.append(editor);

  const preview = document.createElement("dialog");
  preview.id = "qaPreviewDialog"; preview.setAttribute("aria-labelledby","qaPreviewTitle");
  preview.innerHTML = `<form method="dialog"><div class="dialogHeader"><h2 id="qaPreviewTitle">发送内容预览</h2></div>
    <div class="fields"><p id="qaPreviewModel"></p><dl id="qaPayload"></dl></div>
    <div class="dialogActions"><button class="primary">返回编辑</button></div></form>`;
  document.body.append(preview);
  preview.addEventListener("close",() => { if (!preview.open) el("qaPayload").replaceChildren(); });

  let book = "", threads = [], thread = null, turns = [], draft = false, active = null;
  let profileState = {profiles:[],activeId:""}, choosingProfile = false;
  let selectionVersion = 0, profileVersion = 0, listVersion = 0, note = null;
  // Unsent text and selection previews live only in this book's open window.
  const drafts = new Map();
  function keepDraft() {
    if (!thread || active) return;
    const question = el("qaQuestion").value;
    if (question.trim()) drafts.set(thread.id,{thread,question,context:el("qaContext").checked,fresh:draft});
    else drafts.delete(thread.id);
  }
  const currentProfile = () => profileState.profiles.find(p => p.id === profileState.activeId);
  const report = (message = "") => { el("qaError").textContent = message; el("qaError").hidden = !message; };
  const currentBook = () => book && getBook()?.fingerprint === book;
  const sameThread = t => currentBook() && thread?.id === t.id;
  function hide() {
    panel.hidden = true; toggle.setAttribute("aria-expanded","false");
  }
  function reveal() {
    if (!currentBook()) return;
    window.dispatchEvent(new CustomEvent("zpdf-panel",{detail:"qa"}));
    toggle.setAttribute("aria-expanded","true"); panel.hidden = false;
    refreshProfiles(); refreshThreads(true);
  }
  window.addEventListener("zpdf-panel",event => { if (event.detail !== "qa") hide(); });
  el("qaClose").onclick = () => { hide(); toggle.focus(); };
  panel.addEventListener("keydown", e => {
    if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); hide(); toggle.focus(); }
  });
  el("qaConfigure").onclick = () => showQaSettings();

  // The preview and the actual request use identical selection/history limits.
  function material() {
    const source = thread.source, question = el("qaQuestion").value.trim();
    const context = el("qaContext").checked;
    const before = context ? source.before || "" : "", after = context ? source.after || "" : "";
    const room = 200000 - (source.text.length+question.length+before.length+after.length);
    const history = el("qaUseHistory").checked ? historyFor(turns,room) : [];
    return {payload:{selection:source.text,before,after,history,question},tooLong:room<0};
  }
  el("qaPreview").onclick = () => {
    if (!thread || active) return;
    const profile = currentProfile(), {payload,tooLong} = material();
    const items = document.createDocumentFragment();
    function add(label,text) {
      if (!text) return;
      const key = document.createElement("dt"), value = document.createElement("dd");
      key.textContent = label; value.textContent = text; items.append(key,value);
    }
    el("qaPreviewModel").textContent = profile ? profile.model+" · "+profile.baseUrl : "尚未选择模型";
    add("前文",payload.before); add("选段原文",payload.selection); add("后文",payload.after);
    for (const message of payload.history) add(message.role==="user" ? "此前的问题" : "此前的回答",message.content);
    add("本次问题",payload.question || "还没有填写问题");
    if (tooLong) add("内容过长","请缩小选段或问题范围后再发送。");
    el("qaPayload").replaceChildren(items);
    preview.showModal(); preview.querySelector(".fields").scrollTop = 0;
  };

  function drawControls() {
    const profile = currentProfile(), waiting = !!active;
    el("qaQuestion").disabled = !thread;
    el("qaSend").hidden = waiting; el("qaStop").hidden = !waiting;
    el("qaPreview").hidden = !thread || waiting;
    el("qaPreview").disabled = choosingProfile;
    el("qaSend").disabled = !profile || choosingProfile || !thread || !el("qaQuestion").value.trim();
    el("qaModel").disabled = waiting || choosingProfile || !profileState.profiles.length;
    el("qaConfigure").disabled = waiting;
    el("qaContext").disabled = waiting;
    el("qaUseHistory").disabled = waiting;
    el("qaDelete").textContent = draft ? "丢弃草稿" : "删除对话";
    el("qaDelete").disabled = !thread || waiting;
    el("qaPrompts").hidden = !thread || waiting;
    el("qaQuestion").readOnly = waiting;
    el("qaDestination").textContent = profile ? profile.model+" · "+profile.baseUrl : "添加问答模型后即可发送。";
    el("qaDestination").title = el("qaDestination").textContent;
    const total = turns.filter(t=>t.status==="complete").length;
    const included = thread ? material().payload.history.length/2 : 0;
    el("qaCarry").hidden = !total;
    el("qaHistoryInfo").textContent = total ? "附上最近 "+included+" / "+total+" 轮" : "";
  }
  function drawProfiles() {
    const choices = profileState.profiles.map(p=>new Option(p.name,p.id));
    el("qaModel").replaceChildren(...(choices.length?choices:[new Option("尚未配置","")]));
    el("qaModel").value = profileState.activeId;
    drawControls();
  }
  async function refreshProfiles() {
    const version = ++profileVersion;
    try {
      const result = await rpc("qa/profiles");
      if (version === profileVersion) { profileState = result; drawProfiles(); }
    } catch (e) { if (version === profileVersion) report(e.message); }
  }
  window.addEventListener("zpdf-qa-profiles", e => {
    profileVersion++; profileState = e.detail; drawProfiles();
  });
  el("qaModel").onchange = async () => {
    const id = el("qaModel").value, version = ++profileVersion;
    choosingProfile = true; drawControls();
    try {
      const result = await rpc("qa/select",{id});
      if (version === profileVersion) profileState = result;
    } catch(e) { if (version === profileVersion) report(e.message); }
    finally { choosingProfile = false; drawProfiles(); }
  };

  function drawList() {
    const choices = threads.map(t=>new Option((drafts.has(t.id)?"[草稿] ":"")+t.source.label+" · "+t.title,t.id));
    for (const {thread:t,fresh} of drafts.values()) {
      if (fresh && t.id !== thread?.id) choices.unshift(new Option("[草稿] "+t.source.label+" · "+t.title,t.id));
    }
    if (draft && thread) choices.unshift(new Option(thread.source.label+" · 新提问",thread.id));
    el("qaHistory").replaceChildren(...(choices.length?choices:[new Option("本书暂无对话","")]));
    el("qaHistory").value = thread?.id || ""; el("qaHistory").disabled = !choices.length;
  }
  async function refreshThreads(restore) {
    const owner = book, version = ++listVersion, selected = thread;
    try {
      const rows = await listThreads(owner);
      if (version !== listVersion || owner !== book) return;
      // A background window can delete a conversation while another draft is
      // active. Keep the unsent question but never re-create the deleted record.
      for (const [id,pending] of drafts) {
        if (pending.fresh || id === thread?.id || rows.some(row=>row.id===id)) continue;
        drafts.delete(id);
        const copy = {...pending.thread,id:crypto.randomUUID(),count:0};
        drafts.set(copy.id,{...pending,thread:copy,fresh:true});
      }
      threads = rows; drawList();
      if (restore && !thread && rows.length) await openThread(rows[0]);
      else if (restore && !thread && drafts.size) {
        const unsent = [...drafts.values()].find(d=>d.fresh);
        if (unsent) display(unsent.thread,true);
      }
      else if (selected && sameThread(selected) && !draft && !active) {
        const saved = await readConversation(selected.id);
        if (version !== listVersion || !sameThread(selected) || draft || active) return;
        const question = el("qaQuestion").value, context = el("qaContext").checked;
        if (saved.thread) display(saved.thread,false,saved.turns);
        else {
          drafts.delete(selected.id);
          if (question.trim()) display({...selected,id:crypto.randomUUID(),count:0},true);
          else display(null,false);
        }
        el("qaQuestion").value = question; el("qaContext").checked = context; drawSource();
        if (!saved.thread) report(question.trim() ? "原对话已删除。选段和待发问题已保留为新提问。" : "这段对话已删除。");
        return true;
      }
    } catch(e) { if (book === owner) report(e.message); }
  }
  function drawSource() {
    const s = thread?.source;
    el("qaMaterial").hidden = !s; el("qaEmpty").hidden = !!s;
    el("qaSource").textContent = s?.label || "";
    el("qaSelection").textContent = s?.text || "";
    el("qaBefore").textContent = s?.before || ""; el("qaAfter").textContent = s?.after || "";
    el("qaBeforeGroup").hidden = !s?.before; el("qaAfterGroup").hidden = !s?.after;
    el("qaContextLabel").hidden = !s?.before && !s?.after;
    el("qaContextPreview").hidden = !el("qaContext").checked || el("qaContextLabel").hidden;
    drawControls();
  }
  el("qaContext").onchange = drawSource;
  el("qaUseHistory").onchange = drawControls;
  async function locateSource(t) {
    if (!t) return;
    try { const result = await goToSource(t.source); if (sameThread(t)) report(result || ""); }
    catch(e) { if (sameThread(t)) report(e.message); }
  }
  el("qaSource").onclick = () => locateSource(thread);
  for (const [title,prompt] of Object.entries(presets))
    el("qaPrompts").append(button(title,() => { el("qaQuestion").value = prompt; drawControls(); el("qaQuestion").focus(); }));

  function drawTurns() {
    const box = el("qaMessages"), frag = document.createDocumentFragment();
    for (const turn of turns) {
      const article = document.createElement("article");
      const prompt = document.createElement("p"); prompt.className = "qaUserText"; prompt.textContent = turn.question;
      const meta = document.createElement("small");
      meta.textContent = turn.profileName+" · "+turn.model+(turn.context?" · 含前后文":"");
      const reply = document.createElement("div"); reply.className = "qaReplyText";
      if (turn.status === "complete") renderAnswer(reply,turn.text);
      else reply.textContent = turn.text;
      const state = document.createElement("p"); state.className = "qaTurnStatus";
      if (active?.turn.id === turn.id) {
        active.output = document.createTextNode("");
        reply.append(active.output);
        active.painted = turn.text.length;
        state.textContent = "正在生成…";
      } else if (turn.status !== "complete") {
        state.textContent = turn.error || (turn.status==="stopped" ? "已停止生成。" : "上次生成已中断。");
      }
      article.append(prompt,meta,reply,state);
      if (active?.turn.id !== turn.id) {
        if (turn.text) {
          const origin = thread;
          article.append(button("原文 · "+origin.source.label,() => locateSource(origin),"qaReplySource"),
            button("复制回答",async () => {
              try { await navigator.clipboard.writeText(turn.text); if (sameThread(origin)) report("已复制回答。"); }
              catch { if (sameThread(origin)) report("请选中回答后按 Ctrl+C 复制。"); }
            },"qaCopy"),
            button("摘为笔记",() => editNote(turn),"qaSaveNote"));
        }
        if (turn.status !== "complete" && !active) {
          article.append(button("重新编辑问题",() => {
            el("qaQuestion").value = turn.question; el("qaContext").checked = turn.context;
            drawSource(); el("qaQuestion").focus();
          },"qaRetry"));
        }
      }
      frag.append(article);
    }
    box.replaceChildren(frag);
  }
  function display(t, fresh, messages = []) {
    const pending = drafts.get(t?.id), changed = thread?.id !== t?.id;
    thread = t; draft = fresh; turns = messages; el("qaQuestion").value = pending?.question || "";
    el("qaContext").checked = pending?.context ?? (!t?.imported && !!messages.at(-1)?.context);
    if (changed && t?.imported) el("qaUseHistory").checked = false;
    report(); drawList(); drawSource(); drawTurns();
    if (changed) el("qaBody").scrollTop = fresh ? 0 : el("qaBody").scrollHeight;
  }
  async function openThread(t) {
    if (!t || t.book !== book || thread?.id === t.id) return;
    const version = ++selectionVersion;
    keepDraft(); stopActive();
    if (drafts.get(t.id)?.fresh) { display(t,true); return; }
    display(null,false); el("qaHistory").value = t.id;
    try {
      const saved = await readConversation(t.id);
      if (version !== selectionVersion || !currentBook()) return;
      if (saved.thread) display(saved.thread,false,saved.turns);
      else await refreshThreads(true);
    } catch(e) { if (version === selectionVersion) report(e.message); }
  }
  el("qaHistory").onchange = () => {
    const id = el("qaHistory").value;
    openThread(threads.find(t=>t.id===id) || drafts.get(id)?.thread);
  };
  el("qaDelete").onclick = async () => {
    const t = thread;
    if (!t || active || !confirm(draft ? "丢弃这段尚未发送的提问？" : "删除这段问答记录和草稿？已经摘录的笔记会保留。")) return;
    try {
      if (!draft) await deleteThread(t.id);
      drafts.delete(t.id);
      if (sameThread(t)) { selectionVersion++; display(null,false); await refreshThreads(true); }
    } catch(e) { if (sameThread(t)) report(e.message); }
  };

  async function editNote(turn) {
    const origin = thread;
    try {
      const previous = await getEntry(origin.book,"qa-" + turn.id);
      if (!sameThread(origin) || editor.open) return;
      note = {thread:origin,turn,previous};
      el("qaNoteTitle").textContent = previous ? "编辑已摘录的笔记" : "摘为笔记";
      el("qaNoteText").value = previous?.note ?? turn.text;
      el("qaNoteStatus").textContent = "";
      editor.showModal(); el("qaNoteText").focus();
    } catch (e) { if (sameThread(origin)) report("无法读取笔记："+e.message); }
  }
  editor.addEventListener("close",() => { note = null; });
  el("qaNoteCancel").onclick = () => editor.close();
  editor.querySelector("form").onsubmit = async e => {
    e.preventDefault();
    const n = note, value = el("qaNoteText").value.trim();
    if (!n || !value || !sameThread(n.thread)) return;
    el("qaNoteSave").disabled = true;
    try {
      await saveNote(n.thread.source,value,n.turn.id,n.previous);
      if (n === note) { editor.close(); report("已保存到这本书的批注。"); }
    } catch(e) { if (n === note) el("qaNoteStatus").textContent = e.message; }
    finally { el("qaNoteSave").disabled = false; }
  };

  function finish(request, status, message = "") {
    clearTimeout(request.checkpoint); clearTimeout(request.paint);
    const turn = request.turn;
    turn.status = status; turn.error = message;
    if (active === request) active = null;
    if (sameThread(request.thread)) {
      const body = el("qaBody"), atEnd = body.scrollHeight-body.clientHeight-body.scrollTop < 50;
      drawTurns(); drawControls();
      if (atEnd) body.scrollTop = body.scrollHeight;
    }
    return request.ready.then(() => updateReply(turn.id,turn.text,status,message))
      .catch(e => { if (sameThread(request.thread)) report("无法保存回答："+e.message); });
  }
  function stopActive() {
    const r = active;
    if (!r) return;
    if (r.sent) rpc("qa/stop",{fingerprint:r.thread.book,requestId:r.id}).catch(() => {});
    finish(r,"stopped");
  }
  el("qaStop").onclick = stopActive;
  onQaDelta(({requestId,fingerprint,text}) => {
    const r = active;
    if (!r || r.id !== requestId || r.thread.book !== fingerprint || typeof text !== "string") return;
    r.turn.text += text;
    if (!r.paint) r.paint = setTimeout(() => {
      r.paint = null;
      if (active !== r || !sameThread(r.thread) || !r.output) return;
      const body = el("qaBody"), atEnd = body.scrollHeight-body.clientHeight-body.scrollTop < 50;
      r.output.appendData(r.turn.text.slice(r.painted));
      r.painted = r.turn.text.length;
      if (atEnd) body.scrollTop = body.scrollHeight;
    },40);
    if (!r.checkpoint) r.checkpoint = setTimeout(() => {
      r.checkpoint = null;
      updateReply(r.turn.id,r.turn.text,"interrupted").catch(e=>{ if (active === r) report(e.message); });
    },500);
  });
  async function send() {
    const profile = currentProfile(), t = thread, question = el("qaQuestion").value.trim();
    if (active || choosingProfile || !profile || !t || !currentBook() || !question) return;
    const context = el("qaContext").checked, {payload,tooLong} = material();
    if (tooLong) { report("选段和问题过长，请缩小范围后再发送。"); return; }
    const turn = {id:crypto.randomUUID(),threadId:t.id,sequence:turns.length,created:Date.now(),
      question,context,profileName:profile.name,model:profile.model,text:"",status:"interrupted"};
    const fresh = draft;
    listVersion++;
    const r = {id:crypto.randomUUID(),turn,thread:t,sent:false,ready:appendTurn(t,turn,fresh)};
    active = r; turns.push(turn); report(); drawTurns(); drawControls();
    try {
      await r.ready;
    } catch(e) {
      if (active === r) active = null;
      if (sameThread(t)) {
        turns = turns.filter(x=>x.id!==turn.id); drawTurns(); drawControls(); report(e.message);
        if (e.name === "QaThreadChangedError" && await refreshThreads(false) && sameThread(t))
          report("已载入此对话的最新记录。请确认问题后发送。");
      }
      return;
    }
    drafts.delete(t.id);
    if (sameThread(t)) {
      t.count = turns.length; t.updated = turn.created;
      draft = false; threads = [t,...threads.filter(x=>x.id!==t.id)]; drawList();
      if (active===r) el("qaQuestion").value = "";
    }
    if (active !== r) return;
    r.sent = true; el("qaBody").scrollTop = el("qaBody").scrollHeight;
    try {
      const response = await rpc("qa/ask",{requestId:r.id,fingerprint:t.book,profileId:profile.id,
        baseUrl:profile.baseUrl,model:profile.model,...payload});
      if (active !== r) return;
      turn.text = response.text;
      await finish(r,"complete");
    } catch(e) { if (active === r) await finish(r,"failed",e.message); }
  }
  el("qaQuestion").oninput = drawControls;
  el("qaQuestion").onkeydown = event => {
    if (event.key === "Enter" && event.ctrlKey && !event.isComposing) { event.preventDefault(); send(); }
  };
  el("qaComposer").onsubmit = event => { event.preventDefault(); send(); };

  function setBook(info) {
    const next = info?.fingerprint || "";
    toggle.disabled = !next;
    const ask = el("askSelection");
    if (ask) ask.disabled = !next;
    if (book === next) return;
    selectionVersion++; listVersion++; stopActive(); if (editor.open) editor.close();
    if (preview.open) preview.close();
    drafts.clear(); book = next; threads = []; display(null,false); hide();
  }
  function openSelection(source) {
    if (!currentBook() || source?.fingerprint !== book || !source.text?.trim()) return;
    selectionVersion++; keepDraft(); stopActive();
    const now = Date.now();
    display({id:crypto.randomUUID(),book,source:structuredClone(source),
      title:source.text.replace(/\s+/g," ").trim().slice(0,42),updated:now,count:0},true);
    reveal(); el("qaBody").scrollTop = 0; el("qaQuestion").focus();
  }
  setBook(null); drawProfiles(); display(null,false);
  return {setBook,openSelection};
}
