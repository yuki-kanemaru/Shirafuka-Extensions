// 読み取ったブックマークの保存先。このブラウザのIndexedDBだけに置き、外部へは送らない。
const STORE = "accounts";
let opening = null;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("shirafuka-x-bookmarks", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "userId" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

async function run(mode, action) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

export const loadRecords = () => run("readonly", (store) => store.getAll());
export const saveRecord = (record) => run("readwrite", (store) => store.put(record));
export const clearRecords = () => run("readwrite", (store) => store.clear());
