// store.js - IndexedDB persistence (browser only). Implements the store interface used by sync.js.
// Falls back to an in-memory store when IndexedDB is unavailable (private mode), and reports that to the UI.

const DB_NAME = 'pixelprotech-diagnostic';
const DB_VERSION = 1;
const STORES = ['cases', 'notes', 'queue', 'syncstate', 'meta'];

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function createMemoryStore() {
  const data = { cases: new Map(), notes: new Map(), queue: new Map(), syncstate: new Map(), meta: new Map() };
  const bucket = (kind) => (kind === 'case' ? data.cases : data.notes);
  return {
    persistent: false,
    async getRecord(kind, id) { const v = bucket(kind).get(id); return v ? structuredClone(v) : null; },
    async putRecord(kind, rec) { bucket(kind).set(rec.id, structuredClone(rec)); },
    async deleteRecord(kind, id) { bucket(kind).delete(id); },
    async listRecords(kind) { return [...bucket(kind).values()].map((v) => structuredClone(v)); },
    async getQueue() { return [...data.queue.values()].map((v) => structuredClone(v)); },
    async putQueue(op) { data.queue.set(`${op.kind}:${op.id}`, structuredClone(op)); },
    async deleteQueue(kind, id) { data.queue.delete(`${kind}:${id}`); },
    async getSyncState(kind, id) { const v = data.syncstate.get(`${kind}:${id}`); return v ? structuredClone(v) : null; },
    async putSyncState(s) { data.syncstate.set(`${s.kind}:${s.id}`, structuredClone(s)); },
    async deleteSyncState(kind, id) { data.syncstate.delete(`${kind}:${id}`); },
    async listSyncStates() { return [...data.syncstate.values()].map((v) => structuredClone(v)); },
    async getMeta(key) { return data.meta.has(key) ? structuredClone(data.meta.get(key)) : null; },
    async putMeta(key, value) { data.meta.set(key, structuredClone(value)); },
    async clearAll() { Object.values(data).forEach((m) => m.clear()); }
  };
}

export async function openStore() {
  if (typeof indexedDB === 'undefined') return createMemoryStore();
  let db;
  try {
    db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      open.onupgradeneeded = () => {
        const d = open.result;
        if (!d.objectStoreNames.contains('cases')) d.createObjectStore('cases', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('notes')) d.createObjectStore('notes', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('syncstate')) d.createObjectStore('syncstate', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('blocked'));
    });
  } catch {
    return createMemoryStore();
  }
  const tx = (name, mode = 'readonly') => db.transaction(name, mode).objectStore(name);
  const recStore = (kind) => (kind === 'case' ? 'cases' : 'notes');
  return {
    persistent: true,
    async getRecord(kind, id) { return (await req(tx(recStore(kind)).get(id))) || null; },
    async putRecord(kind, rec) { await req(tx(recStore(kind), 'readwrite').put(rec)); },
    async deleteRecord(kind, id) { await req(tx(recStore(kind), 'readwrite').delete(id)); },
    async listRecords(kind) { return req(tx(recStore(kind)).getAll()); },
    async getQueue() { return req(tx('queue').getAll()); },
    async putQueue(op) { await req(tx('queue', 'readwrite').put({ ...op, key: `${op.kind}:${op.id}` })); },
    async deleteQueue(kind, id) { await req(tx('queue', 'readwrite').delete(`${kind}:${id}`)); },
    async getSyncState(kind, id) { return (await req(tx('syncstate').get(`${kind}:${id}`))) || null; },
    async putSyncState(s) { await req(tx('syncstate', 'readwrite').put({ ...s, key: `${s.kind}:${s.id}` })); },
    async deleteSyncState(kind, id) { await req(tx('syncstate', 'readwrite').delete(`${kind}:${id}`)); },
    async listSyncStates() { return req(tx('syncstate').getAll()); },
    async getMeta(key) { const v = await req(tx('meta').get(key)); return v === undefined ? null : v; },
    async putMeta(key, value) { await req(tx('meta', 'readwrite').put(value, key)); },
    async clearAll() { for (const s of STORES) await req(tx(s, 'readwrite').clear()); }
  };
}
