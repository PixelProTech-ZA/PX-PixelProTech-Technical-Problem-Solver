// sync.js - offline-first sync with explicit, recoverable conflicts.
//
// store interface (async), implemented by store.js (IndexedDB) and by an in-memory twin in tests:
//   getRecord(kind, id) / putRecord(kind, rec) / deleteRecord(kind, id) / listRecords(kind)
//   getQueue() -> [{key, kind, id, type:'put'|'delete', baseRev, queuedAt, error?}]   (one entry per record)
//   putQueue(op) / deleteQueue(kind, id)
//   getSyncState(kind, id) / putSyncState(state) / deleteSyncState(kind, id) / listSyncStates()
//   getMeta(key) / putMeta(key, value)
// api.request(method, path, body) -> {status, json}; throws {code:'offline'} when the network fails.
//
// Rules: a local edit is never overwritten silently. If the server holds a newer revision of a record
// that also has unsynced local edits, the record is flagged as a conflict and both versions are kept
// until the technician chooses: keep mine, take the server copy, or keep both.

import { newId } from './caselib.js';

const KINDS = ['case', 'note'];

export function createSync({ store, api, now = () => new Date().toISOString() }) {
  const listeners = new Set();
  const emit = () => listeners.forEach((fn) => { try { fn(); } catch { /* listener errors must not break sync */ } });

  async function enqueue(kind, id, type) {
    const queue = await store.getQueue();
    const existing = queue.find((q) => q.kind === kind && q.id === id);
    const rec = type === 'put' ? await store.getRecord(kind, id) : null;
    const baseRev = existing ? existing.baseRev : (rec ? rec.rev || 0 : (await store.getSyncState(kind, id))?.knownRev || 0);
    if (type === 'delete' && baseRev === 0 && !(await store.getSyncState(kind, id))?.knownRev) {
      // never reached the server: nothing to delete there
      await store.deleteQueue(kind, id);
      emit();
      return;
    }
    await store.putQueue({ key: `${kind}:${id}`, kind, id, type, baseRev, queuedAt: now() });
    emit();
  }

  /** Save a record locally and queue it for sync. Local save never waits for the network. */
  async function saveLocal(kind, record) {
    await store.putRecord(kind, record);
    await enqueue(kind, record.id, 'put');
  }

  async function removeLocal(kind, id) {
    const rec = await store.getRecord(kind, id);
    if (rec && rec.rev) await store.putSyncState({ key: `${kind}:${id}`, kind, id, knownRev: rec.rev, conflict: null });
    await store.deleteRecord(kind, id);
    await enqueue(kind, id, 'delete');
  }

  async function markConflict(kind, id, body) {
    await store.putSyncState({
      key: `${kind}:${id}`, kind, id,
      knownRev: body.serverRev || 0,
      conflict: { serverRev: body.serverRev || 0, serverRecord: body.serverRecord || null, deleted: !!body.deleted, at: now() }
    });
  }

  async function flush() {
    const result = { sent: 0, conflicts: 0, failed: 0, stopped: null };
    const queue = (await store.getQueue()).sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)));
    for (const op of queue) {
      const state = await store.getSyncState(op.kind, op.id);
      if (state && state.conflict) { result.conflicts += 1; continue; }
      let res;
      try {
        if (op.type === 'put') {
          const rec = await store.getRecord(op.kind, op.id);
          if (!rec) { await store.deleteQueue(op.kind, op.id); continue; }
          res = await api.request('PUT', `/api/records/${op.kind}/${op.id}`, { baseRev: op.baseRev, record: rec });
          if (res.status === 200) {
            const fresh = await store.getRecord(op.kind, op.id);
            const changedMeanwhile = fresh && fresh.updatedAt !== rec.updatedAt;
            if (fresh) await store.putRecord(op.kind, { ...fresh, rev: res.json.rev });
            if (changedMeanwhile) await store.putQueue({ ...op, baseRev: res.json.rev, queuedAt: now() });
            else await store.deleteQueue(op.kind, op.id);
            result.sent += 1;
            continue;
          }
        } else {
          res = await api.request('DELETE', `/api/records/${op.kind}/${op.id}?baseRev=${op.baseRev}`);
          if (res.status === 200) {
            await store.deleteQueue(op.kind, op.id);
            await store.deleteSyncState(op.kind, op.id);
            result.sent += 1;
            continue;
          }
        }
      } catch (e) {
        if (e && e.code === 'offline') { result.stopped = 'offline'; break; }
        throw e;
      }
      if (res.status === 409) { await markConflict(op.kind, op.id, res.json.error || {}); result.conflicts += 1; continue; }
      if (res.status === 401) { result.stopped = 'auth'; break; }
      if (res.status === 503 && res.json?.error?.code === 'not-configured') { result.stopped = 'not-configured'; break; }
      if (res.status === 429 || res.status >= 500) { result.stopped = 'server'; break; }
      await store.putQueue({ ...op, error: res.json?.error?.message || `Rejected (${res.status})` });
      result.failed += 1;
    }
    return result;
  }

  async function pull() {
    const result = { pulled: 0, conflicts: 0, removed: 0, stopped: null };
    for (const kind of KINDS) {
      let res;
      try { res = await api.request('GET', `/api/records?kind=${kind}`); } catch (e) {
        if (e && e.code === 'offline') { result.stopped = 'offline'; return result; }
        throw e;
      }
      if (res.status === 401) { result.stopped = 'auth'; return result; }
      if (res.status === 503) { result.stopped = 'not-configured'; return result; }
      if (res.status !== 200) { result.stopped = 'server'; return result; }
      const queue = await store.getQueue();
      for (const item of res.json.items) {
        const local = await store.getRecord(kind, item.id);
        const dirty = queue.some((q) => q.kind === kind && q.id === item.id);
        const state = await store.getSyncState(kind, item.id);
        if (state && state.conflict) continue;
        if (item.deleted) {
          if (local && !dirty) { await store.deleteRecord(kind, item.id); result.removed += 1; }
          else if (local && dirty) { await markConflict(kind, item.id, { serverRev: item.rev, deleted: true, serverRecord: null }); result.conflicts += 1; }
          continue;
        }
        if (local && (local.rev || 0) >= item.rev) continue;
        if (local && dirty) {
          const one = await api.request('GET', `/api/records/${kind}/${item.id}`);
          if (one.status === 200) { await markConflict(kind, item.id, { serverRev: one.json.rev, serverRecord: one.json.record }); result.conflicts += 1; }
          continue;
        }
        const one = await api.request('GET', `/api/records/${kind}/${item.id}`);
        if (one.status === 200) { await store.putRecord(kind, { ...one.json.record, rev: one.json.rev }); result.pulled += 1; }
      }
    }
    return result;
  }

  async function syncNow() {
    const pushed = await flush();
    let pulled = { pulled: 0, conflicts: 0, removed: 0, stopped: null };
    if (!pushed.stopped) pulled = await pull();
    const summary = {
      at: now(), sent: pushed.sent, pulled: pulled.pulled, removed: pulled.removed,
      conflicts: pushed.conflicts + pulled.conflicts, failed: pushed.failed, stopped: pushed.stopped || pulled.stopped
    };
    if (!summary.stopped) await store.putMeta('lastSync', summary.at);
    await store.putMeta('lastResult', summary);
    emit();
    return summary;
  }

  /** Choose how to resolve a conflict. choice: 'mine' | 'server' | 'both' */
  async function resolve(kind, id, choice) {
    const state = await store.getSyncState(kind, id);
    if (!state || !state.conflict) return;
    const { serverRecord, serverRev, deleted } = state.conflict;
    const local = await store.getRecord(kind, id);
    if (choice === 'mine') {
      if (local) {
        await store.putQueue({ key: `${kind}:${id}`, kind, id, type: 'put', baseRev: serverRev, queuedAt: now() });
      } else {
        await store.putQueue({ key: `${kind}:${id}`, kind, id, type: 'delete', baseRev: serverRev, queuedAt: now() });
      }
      await store.putSyncState({ key: `${kind}:${id}`, kind, id, knownRev: serverRev, conflict: null });
    } else if (choice === 'server') {
      await store.deleteQueue(kind, id);
      if (deleted || !serverRecord) await store.deleteRecord(kind, id);
      else await store.putRecord(kind, { ...serverRecord, rev: serverRev });
      await store.deleteSyncState(kind, id);
    } else if (choice === 'both') {
      if (local) {
        const copyId = newId();
        const copy = { ...structuredClone(local), id: copyId, rev: 0, updatedAt: now() };
        if (copy.ref) copy.ref = `${copy.ref}-LOCAL`;
        if (copy.title) copy.title = `${copy.title} (local copy)`;
        await store.putRecord(kind, copy);
        await store.putQueue({ key: `${kind}:${copyId}`, kind, id: copyId, type: 'put', baseRev: 0, queuedAt: now() });
      }
      await store.deleteQueue(kind, id);
      if (deleted || !serverRecord) await store.deleteRecord(kind, id);
      else await store.putRecord(kind, { ...serverRecord, rev: serverRev });
      await store.deleteSyncState(kind, id);
    } else {
      throw new Error('Unknown resolution');
    }
    emit();
  }

  async function status() {
    const queue = await store.getQueue();
    const states = await store.listSyncStates();
    const conflicts = states.filter((s) => s.conflict);
    return {
      pending: queue.length,
      failed: queue.filter((q) => q.error).length,
      conflicts: conflicts.map((s) => ({ kind: s.kind, id: s.id, ...s.conflict })),
      lastSync: await store.getMeta('lastSync'),
      lastResult: await store.getMeta('lastResult')
    };
  }

  return { saveLocal, removeLocal, flush, pull, syncNow, resolve, status, onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
}
