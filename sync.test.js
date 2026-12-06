import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSync } from './sync.js';
import { createMemoryStore } from './store.js';
import { handleApi, resetRateLimits } from './worker.js';
import { createCase } from './caselib.js';

const TOKEN = 'test-token-0123456789abcdef';

function fakeKV() {
  const m = new Map();
  return {
    async get(k, type) { const v = m.get(k); return v ? (type === 'json' ? JSON.parse(v.value) : v.value) : null; },
    async put(k, value, opts = {}) { m.set(k, { value, metadata: opts.metadata }); },
    async list({ prefix }) { return { keys: [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })), list_complete: true }; }
  };
}

function makeApi(env, { online = () => true } = {}) {
  return {
    async request(method, path, body) {
      if (!online()) throw { code: 'offline' };
      const res = await handleApi(new Request(`https://app.test${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      }), env);
      return { status: res.status, json: await res.json() };
    }
  };
}

const mkCase = (id, extra = {}) => createCase({ now: '2026-12-06T08:00:00.000Z', id, ref: `PPT-${id}`, device: { type: 'Laptop' }, ...extra });
const edit = (c, text, at) => ({ ...c, updatedAt: at, reported: { ...c.reported, text } });

function setup() {
  resetRateLimits();
  const env = { ACCESS_TOKEN: TOKEN, RECORDS: fakeKV() };
  let online = true;
  const mk = () => {
    const store = createMemoryStore();
    const sync = createSync({ store, api: makeApi(env, { online: () => online }), now: (() => { let n = 0; return () => new Date(Date.UTC(2026, 11, 6, 9, 0, n++)).toISOString(); })() });
    return { store, sync };
  };
  return { env, mk, setOnline: (v) => { online = v; } };
}

test('local save is queued and flushes to the server with a new revision', async () => {
  const { mk } = setup();
  const a = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0001'));
  assert.equal((await a.sync.status()).pending, 1);
  const r = await a.sync.syncNow();
  assert.equal(r.sent, 1);
  assert.equal(r.conflicts, 0);
  assert.equal((await a.sync.status()).pending, 0);
  assert.equal((await a.store.getRecord('case', 'case-aaaa-0001')).rev, 1);
});

test('offline edits stay queued and sync when the network returns', async () => {
  const { mk, setOnline } = setup();
  const a = mk();
  setOnline(false);
  await a.sync.saveLocal('case', mkCase('case-aaaa-0002'));
  const r = await a.sync.syncNow();
  assert.equal(r.stopped, 'offline');
  assert.equal((await a.sync.status()).pending, 1);
  assert.ok(await a.store.getRecord('case', 'case-aaaa-0002'), 'record still stored locally');
  setOnline(true);
  const r2 = await a.sync.syncNow();
  assert.equal(r2.sent, 1);
  assert.equal((await a.sync.status()).pending, 0);
});

test('a second device pulls records it does not have', async () => {
  const { mk } = setup();
  const a = mk();
  const b = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0003'));
  await a.sync.syncNow();
  const r = await b.sync.syncNow();
  assert.equal(r.pulled, 1);
  assert.equal((await b.store.getRecord('case', 'case-aaaa-0003')).ref, 'PPT-case-aaaa-0003');
});

test('concurrent edits are detected as a conflict and neither side is overwritten', async () => {
  const { mk } = setup();
  const a = mk();
  const b = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0004'));
  await a.sync.syncNow();
  await b.sync.syncNow();
  await a.sync.saveLocal('case', edit(await a.store.getRecord('case', 'case-aaaa-0004'), 'from A', '2026-12-06T10:00:00.000Z'));
  await b.sync.saveLocal('case', edit(await b.store.getRecord('case', 'case-aaaa-0004'), 'from B', '2026-12-06T10:01:00.000Z'));
  assert.equal((await a.sync.syncNow()).sent, 1);
  const rb = await b.sync.syncNow();
  assert.equal(rb.conflicts, 1);
  const st = await b.sync.status();
  assert.equal(st.conflicts.length, 1);
  assert.equal(st.conflicts[0].serverRecord.reported.text, 'from A');
  assert.equal((await b.store.getRecord('case', 'case-aaaa-0004')).reported.text, 'from B', 'local edit preserved');
  // while in conflict, further syncs do not push or overwrite
  const again = await b.sync.syncNow();
  assert.equal(again.sent, 0);
  assert.equal((await b.sync.status()).conflicts.length, 1);
});

test('resolve: keep mine pushes local version over the server revision', async () => {
  const { mk, env } = setup();
  const a = mk(); const b = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0005'));
  await a.sync.syncNow(); await b.sync.syncNow();
  await a.sync.saveLocal('case', edit(await a.store.getRecord('case', 'case-aaaa-0005'), 'A', '2026-12-06T10:00:00.000Z'));
  await b.sync.saveLocal('case', edit(await b.store.getRecord('case', 'case-aaaa-0005'), 'B', '2026-12-06T10:01:00.000Z'));
  await a.sync.syncNow(); await b.sync.syncNow();
  await b.sync.resolve('case', 'case-aaaa-0005', 'mine');
  const r = await b.sync.syncNow();
  assert.equal(r.sent, 1);
  assert.equal((await b.sync.status()).conflicts.length, 0);
  const server = await env.RECORDS.get('rec:case:case-aaaa-0005', 'json');
  assert.equal(server.record.reported.text, 'B');
});

test('resolve: take server discards the local edit', async () => {
  const { mk } = setup();
  const a = mk(); const b = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0006'));
  await a.sync.syncNow(); await b.sync.syncNow();
  await a.sync.saveLocal('case', edit(await a.store.getRecord('case', 'case-aaaa-0006'), 'A', '2026-12-06T10:00:00.000Z'));
  await b.sync.saveLocal('case', edit(await b.store.getRecord('case', 'case-aaaa-0006'), 'B', '2026-12-06T10:01:00.000Z'));
  await a.sync.syncNow(); await b.sync.syncNow();
  await b.sync.resolve('case', 'case-aaaa-0006', 'server');
  assert.equal((await b.store.getRecord('case', 'case-aaaa-0006')).reported.text, 'A');
  assert.equal((await b.sync.status()).pending, 0);
  assert.equal((await b.sync.status()).conflicts.length, 0);
});

test('resolve: keep both preserves the local version as a separate copy', async () => {
  const { mk } = setup();
  const a = mk(); const b = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0007'));
  await a.sync.syncNow(); await b.sync.syncNow();
  await a.sync.saveLocal('case', edit(await a.store.getRecord('case', 'case-aaaa-0007'), 'A', '2026-12-06T10:00:00.000Z'));
  await b.sync.saveLocal('case', edit(await b.store.getRecord('case', 'case-aaaa-0007'), 'B', '2026-12-06T10:01:00.000Z'));
  await a.sync.syncNow(); await b.sync.syncNow();
  await b.sync.resolve('case', 'case-aaaa-0007', 'both');
  const all = await b.store.listRecords('case');
  assert.equal(all.length, 2);
  assert.ok(all.some((c) => c.reported.text === 'A'));
  const copy = all.find((c) => c.reported.text === 'B');
  assert.match(copy.ref, /-LOCAL$/);
  const r = await b.sync.syncNow();
  assert.equal(r.sent, 1);
});

test('deleting a synced record removes it on other devices', async () => {
  const { mk } = setup();
  const a = mk(); const b = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0008'));
  await a.sync.syncNow(); await b.sync.syncNow();
  await a.sync.removeLocal('case', 'case-aaaa-0008');
  await a.sync.syncNow();
  const r = await b.sync.syncNow();
  assert.equal(r.removed, 1);
  assert.equal(await b.store.getRecord('case', 'case-aaaa-0008'), null);
});

test('deleting a record that never reached the server just drops the queued op', async () => {
  const { mk } = setup();
  const a = mk();
  await a.sync.saveLocal('case', mkCase('case-aaaa-0009'));
  await a.sync.removeLocal('case', 'case-aaaa-0009');
  assert.equal((await a.sync.status()).pending, 0);
});

test('worker rejects stale revisions with 409 and returns the server record', async () => {
  const { env } = setup();
  const api = makeApi(env);
  const c = mkCase('case-aaaa-0010');
  assert.equal((await api.request('PUT', '/api/records/case/case-aaaa-0010', { baseRev: 0, record: c })).status, 200);
  const stale = await api.request('PUT', '/api/records/case/case-aaaa-0010', { baseRev: 0, record: c });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.serverRev, 1);
  assert.equal(stale.json.error.serverRecord.id, 'case-aaaa-0010');
});
