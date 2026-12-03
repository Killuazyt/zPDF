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
    tx.onabort = () => reject(tx.error || new Error("批注存储事务已取消。"));
    const request = operation(tx.objectStore("records"));
    request.addEventListener("success", () => { result = request.result; });
  });
}

export const listEntries = book =>
  transaction("readonly", store => store.index("byBook").getAll(book));
export const addEntry = entry => transaction("readwrite", store => store.add(entry));
export const removeEntry = (book, id) => transaction("readwrite", store => store.delete([book, id]));
export function editEntry(book, id, title, note) {
  return transaction("readwrite", store => {
    const read = store.get([book, id]);
    read.onsuccess = () => {
      // Editing a note in a second window must not restore an entry already removed.
      if (read.result) store.put({ ...read.result, title, note });
    };
    return read;
  });
}
