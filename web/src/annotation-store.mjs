let database;

function connect() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open("zpdf-annotations", 1);
      request.onupgradeneeded = () => {
        const records = request.result.createObjectStore("records", { keyPath: ["book", "id"] });
        records.createIndex("byBook", "book");
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = null; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => { database = null; throw error; });
  }
  return database;
}

async function transaction(mode, operation) {
  const db = await connect();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("records", mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error || new Error("这条批注已被修改或移除。请复制草稿，再重新打开。"));
    const request = operation(tx.objectStore("records"));
    request.addEventListener("success", () => { result = request.result; });
  });
}

export const listEntries = book =>
  transaction("readonly", store => store.index("byBook").getAll(book));
export const addEntry = entry => transaction("readwrite", store => store.add(entry));
export const getEntry = (book,id) => transaction("readonly", store => store.get([book,id]));
export const snapshotEntries = () => transaction("readonly", store => store.getAll());

export async function restoreEntries(entries) {
  const changed = new Set();
  let added = 0;
  await transaction("readwrite",store => {
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      const existing = new Set(keys.result.map(([book,id])=>book+"/"+id));
      for (const entry of entries) {
        if (existing.has(entry.book+"/"+entry.id)) continue;
        store.add(entry);
        changed.add(entry.book);
        added++;
      }
    };
    return keys;
  });
  const updates = new BroadcastChannel("zpdf-annotation-changes");
  for (const book of changed) updates.postMessage(book);
  updates.close();
  return added;
}

// Compare and write in the same transaction. A second window may have edited
// the note between opening the editor and submitting it.
export function changeEntry(previous, next) {
  return transaction("readwrite", store => {
    const read = store.get([previous.book, previous.id]);
    read.onsuccess = () => {
      const current = read.result;
      if (!current || previous.note !== current.note || previous.title !== current.title) {
        store.transaction.abort();
        return;
      }
      if (next) store.put({...current, title:next.title, note:next.note});
      else store.delete([previous.book,previous.id]);
    };
    return read;
  });
}
