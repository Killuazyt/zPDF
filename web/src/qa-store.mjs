let connection;
function connect() {
  if (!connection) connection = new Promise((resolve, reject) => {
    const request = indexedDB.open("zpdf-selection-qa", 1);
    request.onupgradeneeded = () => {
      const threads = request.result.createObjectStore("threads", {keyPath:"id"});
      threads.createIndex("byBook", "book");
      const turns = request.result.createObjectStore("turns", {keyPath:"id"});
      turns.createIndex("byThread", "threadId");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); connection = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch(error => { connection = null; throw error; });
  return connection;
}

async function transaction(names, mode, work) {
  const db = await connect();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    let conflict;
    const result = work(tx, message => {
      conflict = new Error(message);
      conflict.name = "QaThreadChangedError";
      tx.abort();
    });
    tx.oncomplete = () => resolve(typeof result === "function" ? result() : result?.result);
    tx.onabort = () => reject(conflict || tx.error || new Error("问答记录保存失败。"));
  });
}

export async function listThreads(book) {
  const rows = await transaction("threads","readonly",tx => tx.objectStore("threads").index("byBook").getAll(book));
  return rows.sort((a,b) => b.updated - a.updated);
}
export function readConversation(id) {
  return transaction(["threads","turns"],"readonly",tx => {
    const thread = tx.objectStore("threads").get(id);
    const turns = tx.objectStore("turns").index("byThread").getAll(id);
    return () => ({thread:thread.result, turns:turns.result.sort((a,b) => a.sequence-b.sequence)});
  });
}

export function snapshotConversations() {
  return transaction(["threads","turns"],"readonly",tx => {
    const threads = tx.objectStore("threads").getAll(), turns = tx.objectStore("turns").getAll();
    return () => ({threads:threads.result, turns:turns.result});
  });
}

// Import complete conversations only. A single conflicting turn must not
// attach an imported answer to a different local discussion.
export function restoreConversations(threads, turns) {
  const grouped = new Map(threads.map(t=>[t.id,[]]));
  for (const turn of turns) grouped.get(turn.threadId).push(turn);
  return transaction(["threads","turns"],"readwrite",tx => {
    const discussions = tx.objectStore("threads"), messages = tx.objectStore("turns");
    const threadKeys = discussions.getAllKeys(), turnKeys = messages.getAllKeys();
    let added = 0;
    turnKeys.onsuccess = () => {
      const existing = new Set(threadKeys.result), saved = new Set(turnKeys.result);
      for (const thread of threads) {
        const rows = grouped.get(thread.id);
        if (existing.has(thread.id) || rows.some(t=>saved.has(t.id))) continue;
        discussions.add({...thread,imported:true});
        for (const row of rows) messages.add(row);
        added++;
      }
    };
    return () => added;
  });
}

// Save the question before issuing its network request. Concurrent windows
// cannot revive a deleted conversation or send from the same stale history.
export async function appendTurn(thread, turn, fresh) {
  await transaction(["threads","turns"],"readwrite",(tx, abort) => {
    const threads = tx.objectStore("threads"), get = threads.get(thread.id);
    get.onsuccess = () => {
      if (fresh ? get.result : !get.result || get.result.count !== turn.sequence) {
        abort("对话已在其他窗口更改，请重新打开这段对话。"); return;
      }
      tx.objectStore("turns").add(turn);
      threads.put({...thread, count:turn.sequence+1, updated:turn.created});
    };
  });
}

export function updateReply(id, text, status, error = "") {
  return transaction("turns","readwrite",tx => {
    const turns = tx.objectStore("turns"), get = turns.get(id);
    get.onsuccess = () => {
      // A delayed checkpoint must never overwrite a final or deleted reply.
      if (get.result?.status === "interrupted") turns.put({...get.result,text,status,error});
    };
  });
}
export function deleteThread(id) {
  return transaction(["threads","turns"],"readwrite",tx => {
    tx.objectStore("threads").delete(id);
    const turns = tx.objectStore("turns"), keys = turns.index("byThread").getAllKeys(id);
    keys.onsuccess = () => keys.result.forEach(key => turns.delete(key));
  });
}
