// The saved file system lives in IndexedDB, the browser's database for large
// data: its quota is a share of the disk (hundreds of MB, not the ~5 MB of
// localStorage), and binary files are stored as bytes, not as base64 text.
//
// This is a tiny key-value store on top of it: get(key), set(key, value),
// remove(key). Values are JavaScript objects (Uint8Array included), copied
// with the structured clone algorithm.

const DB_NAME = 'webterm';
const STORE = 'kv';
let opening = null;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('the database is blocked by another tab'));
  });
  return opening;
}

async function run(mode, action) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = action(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
  });
}

export const get = (key) => run('readonly', (s) => s.get(key));
export const set = (key, value) => run('readwrite', (s) => s.put(value, key));
export const remove = (key) => run('readwrite', (s) => s.delete(key));

/** True if IndexedDB can be used (it may be disabled, e.g. in some private windows). */
export async function available() {
  try { await open(); return true; } catch { return false; }
}
