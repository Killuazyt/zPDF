import {rpc} from "./bridge.mjs";
import {snapshotReader,restoreReader,validateReader} from "./backup-data.mjs";

const el = id => document.getElementById(id);
const labels = {books:"书架图书",positions:"阅读位置",annotations:"书签与批注",pages:"OCR 纠错页",threads:"问答对话"};
function totals({books,pages}, reader, includeQa) {
  return {books,positions:reader.positions.length,annotations:reader.annotations.length,pages,
    threads:includeQa ? reader.threads.length : 0};
}
function summary(counts) {
  return Object.keys(labels).filter(key=>counts[key]).map(key=>labels[key]+" "+counts[key]).join("，");
}

export function initBackup(onShelf, refresh) {
  const dialog = el("readingBackup"), choice = el("backupQa");
  let pending, busy = false;

  function report(text, error = false) {
    el("backupStatus").toggleAttribute("data-error",error);
    el("backupStatus").textContent = text;
  }
  function paint() {
    el("backupSave").hidden = el("backupOpen").hidden = el("backupIntro").hidden = !!pending;
    el("backupApply").hidden = el("backupBack").hidden = el("backupPreview").hidden = !pending;
    el("backupQaChoice").hidden = !!pending && !pending.reader.threads.length;
    el("backupQaLabel").textContent = pending ? "同时恢复问答历史和关联的原文片段" : "包含问答历史和关联的原文片段";
    for (const control of dialog.querySelectorAll("button,input")) control.disabled = busy;
    el("backupOpen").disabled = busy || !onShelf();
    dialog.setAttribute("aria-busy",String(busy));
  }
  function reset() {
    if (pending) rpc("backup/cancel",{id:pending.id}).catch(()=>{});
    pending = null;
    choice.checked = false;
    el("backupCounts").replaceChildren();
    report(onShelf() ? "" : "如需恢复，请先回到书架再打开此窗口。");
    paint();
  }
  async function run(work) {
    if (busy) return;
    busy = true;
    paint();
    try { await work(); }
    catch (error) { report(error.message || "无法处理阅读备份。",true); }
    finally { busy = false; paint(); }
  }
  el("backupManage").onclick = () => { reset(); dialog.showModal(); };
  el("restoreMain")?.addEventListener("click",()=>{
    reset();
    dialog.showModal();
    el("backupOpen").click();
  });
  el("backupClose").onclick = () => dialog.close();
  dialog.addEventListener("cancel",event=>{ if (busy) event.preventDefault(); });
  dialog.addEventListener("close",reset);
  el("backupBack").onclick = reset;
  el("backupSave").onclick = () => run(async () => {
    report("正在整理本机的阅读记录…");
    const reader = await snapshotReader(choice.checked);
    const result = await rpc("backup/save",reader);
    if (!result) { report("已取消导出。"); return; }
    const saved = summary(totals(result,reader,choice.checked));
    report(saved ? "备份已保存。"+saved+"。" : "已保存空备份。本机还没有阅读记录。");
  });
  el("backupOpen").onclick = () => run(async () => {
    report("正在检查备份…");
    const result = await rpc("backup/open");
    if (!result) { report(""); return; }
    try {
      const reader = validateReader(result.reader);
      const date = new Intl.DateTimeFormat("zh-CN",{dateStyle:"medium",timeStyle:"short"}).format(new Date(result.created));
      el("backupDate").textContent = date+" 的备份";
      const counts = totals(result,reader,true);
      const notes = reader.annotations.filter(entry=>entry.note.trim()).length;
      const metrics = [[labels.books,counts.books],[labels.positions,counts.positions],[labels.pages,counts.pages],
        ["书签与高亮",counts.annotations],["其中含笔记",notes],[labels.threads,counts.threads]];
      el("backupCounts").replaceChildren(...metrics.map(([label,count])=>{
        const cell = document.createElement("div"), term = document.createElement("dt"), value = document.createElement("dd");
        term.textContent = label; value.textContent = count;
        cell.append(term,value);
        return cell;
      }));
      pending = {id:result.id,reader,counts};
      choice.checked = false;
      report("");
    } catch (err) {
      await rpc("backup/cancel",{id:result.id}).catch(()=>{});
      throw err;
    }
  });
  el("backupApply").onclick = () => run(async () => {
    if (!pending || !onShelf()) throw new Error("请回到书架并重新选择备份。");
    const {id,reader,counts} = pending, includeQa = choice.checked;
    pending = null;
    choice.checked = false;
    report("正在恢复，已有记录会保留…");
    try {
      const native = await rpc("backup/restore",{id});
      const added = {...native,...await restoreReader(reader,includeQa)};
      const skipped = Object.keys(labels).reduce((total,key)=>total+
        (key==="threads" && !includeQa ? 0 : counts[key]-added[key]),0);
      const message = summary(added);
      report((message ? "已新增 "+message+"。" : "没有新增记录。")+
        (skipped ? "保留本机已有的 "+skipped+" 项。" : "")+
        (added.books ? "在书架点击「批量定位」或逐本选择图书原件。" : ""));
    } catch (error) {
      report("恢复未完成，已写入的记录会保留。解决问题后可重新导入。"+error.message,true);
    } finally { await refresh(); }
  });
}
