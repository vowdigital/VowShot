// Armazenamento local das capturas (IndexedDB da extensão).
// Compartilhado entre o service worker, o popup e o editor.

const DB_NAME = 'vowshot';
const DB_VERSION = 1;
const KEEP_CAPTURES = 15;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('captures')) {
        const s = db.createObjectStore('captures', { keyPath: 'id' });
        s.createIndex('created', 'created');
      }
      if (!db.objectStoreNames.contains('tiles')) {
        db.createObjectStore('tiles', { keyPath: ['captureId', 'index'] });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transação abortada'));
  });
}

function result(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function newId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function putTile(tile) {
  const db = await openDB();
  const tx = db.transaction('tiles', 'readwrite');
  tx.objectStore('tiles').put(tile);
  await done(tx);
}

export async function putCapture(meta) {
  const db = await openDB();
  const tx = db.transaction('captures', 'readwrite');
  tx.objectStore('captures').put(meta);
  await done(tx);
}

export async function updateCapture(id, patch) {
  const db = await openDB();
  const tx = db.transaction('captures', 'readwrite');
  const store = tx.objectStore('captures');
  const cur = await result(store.get(id));
  if (cur) store.put({ ...cur, ...patch });
  await done(tx);
}

export async function getCapture(id) {
  const db = await openDB();
  const tx = db.transaction('captures', 'readonly');
  return result(tx.objectStore('captures').get(id));
}

export async function getTiles(id) {
  const db = await openDB();
  const tx = db.transaction('tiles', 'readonly');
  const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  const tiles = await result(tx.objectStore('tiles').getAll(range));
  return tiles.sort((a, b) => a.index - b.index);
}

export async function listCaptures(limit = 20) {
  const db = await openDB();
  const tx = db.transaction('captures', 'readonly');
  const index = tx.objectStore('captures').index('created');
  const out = [];
  await new Promise((resolve, reject) => {
    const req = index.openCursor(null, 'prev');
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur || out.length >= limit) return resolve();
      out.push(cur.value);
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return out;
}

export async function deleteCapture(id) {
  const db = await openDB();
  const tx = db.transaction(['captures', 'tiles'], 'readwrite');
  tx.objectStore('captures').delete(id);
  tx.objectStore('tiles').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
  await done(tx);
}

// Mantém só as capturas mais recentes para não lotar o disco.
export async function pruneCaptures(keep = KEEP_CAPTURES) {
  const all = await listCaptures(1000);
  for (const c of all.slice(keep)) await deleteCapture(c.id);
}
