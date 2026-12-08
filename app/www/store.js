// The records on this device (IndexedDB). Each save is ONE transaction: a crash can never keep half an entry.
// Nothing here deletes records except wipe() and replaceAll(), which only the Admin's Erase / Restore / first copy call.
// shortcut: database version 1; if it ever goes up, an update rolled back by the updater could no longer open it, so add stores with care.
(() => {
const DATA = Core.STORES;
let db;

const open = () => new Promise((resolve, reject) => {
  const r = indexedDB.open('cocolumber-pos', 1);
  r.onupgradeneeded = () => {
    DATA.forEach(s => r.result.createObjectStore(s, { keyPath: 'id' }));
    r.result.createObjectStore('meta', { keyPath: 'key' });
    r.result.createObjectStore('accounts', { keyPath: 'id' });
  };
  r.onsuccess = () => { db = r.result; resolve(); };
  r.onerror = () => reject(r.error);
});

const run = (stores, mode, fn) => new Promise((resolve, reject) => {
  const tx = db.transaction(stores, mode, { durability: 'strict' });
  let out;
  tx.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
  tx.onabort = () => reject(tx.error || new Error('Could not save on this device. Check that it has free space.'));
  try { out = fn(tx); } catch (e) { tx.abort(); reject(e); }
});

const putMeta = (tx, meta) => Object.entries(meta).forEach(([key, value]) => tx.objectStore('meta').put({ key, value }));

const Store = {
  open,
  async load() {
    const lists = await Promise.all(DATA.map(s => run([s], 'readonly', tx => tx.objectStore(s).getAll())));
    return Object.fromEntries(DATA.map((s, i) => [s, lists[i]]));
  },
  async meta() {
    const rows = await run(['meta'], 'readonly', tx => tx.objectStore('meta').getAll());
    return Object.fromEntries(rows.map(r => [r.key, r.value]));
  },
  save(changes, meta = {}) {
    return run([...DATA, 'meta'], 'readwrite', tx => {
      DATA.forEach(s => {
        (changes?.put[s] || []).forEach(r => tx.objectStore(s).put(r));
        (changes?.del[s] || []).forEach(id => tx.objectStore(s).delete(id));
      });
      putMeta(tx, meta);
    });
  },
  replaceAll(state, meta) {
    return run([...DATA, 'meta'], 'readwrite', tx => {
      DATA.forEach(s => { const o = tx.objectStore(s); o.clear(); state[s].forEach(r => o.put(r)); });
      putMeta(tx, meta);
    });
  },
  wipe(meta) { return Store.replaceAll(Core.emptyState(), meta); },
  accounts: () => run(['accounts'], 'readonly', tx => tx.objectStore('accounts').getAll()),
  saveAccount: a => run(['accounts'], 'readwrite', tx => { tx.objectStore('accounts').put(a); }),
  deleteAccount: id => run(['accounts'], 'readwrite', tx => { tx.objectStore('accounts').delete(id); }),
};
globalThis.Store = Store;
})();
