import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  validateLibrary, walkPath, rankCauses, suggestPaths, getPath, getCheck,
  confirmationItems, optionsFor, UNABLE
} from './engine.js';

const lib = JSON.parse(readFileSync(new URL('./rules.json', import.meta.url), 'utf8'));
const ev = (pathId, checkId, value, at = '2026-12-06T10:00:00.000Z') => ({ kind: 'check', pathId, checkId, value, at });

test('shipped diagnostic library passes full validation', () => {
  const r = validateLibrary(lib);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test('library has the seven required paths with real branches', () => {
  const ids = lib.paths.map((p) => p.id).sort();
  assert.deepEqual(ids, [
    'boot-failure', 'intermittent-connectivity', 'no-power', 'printer-connection',
    'slow-computer', 'wifi-no-internet', 'windows-update'
  ]);
  for (const p of lib.paths) {
    const branching = p.checks.filter((c) => new Set(c.options.map((o) => o.next)).size > 1);
    assert.ok(branching.length >= 2, `${p.id} should branch in at least two checks`);
    assert.ok(p.checks.length >= 8, `${p.id} should have at least 8 checks`);
    assert.ok(p.causes.length >= 5, `${p.id} should have at least 5 candidate causes`);
    assert.ok(p.source.type && p.source.reviewed && p.version, `${p.id} stores source and version`);
  }
});

test('validator rejects broken libraries', () => {
  const broken = structuredClone(lib);
  const p = broken.paths[0];
  p.checks[0].options[0].next = 'does-not-exist';
  assert.ok(validateLibrary(broken).errors.some((e) => e.includes('unknown check')));

  const cyc = structuredClone(lib);
  const cp = getPath(cyc, 'no-power');
  getCheck(cp, 'internal-reseat').options[1] = { value: 'still-dead', label: 'x', next: 'outlet-live' };
  assert.ok(validateLibrary(cyc).errors.some((e) => e.includes('cycle')));

  const unreachable = structuredClone(lib);
  getPath(unreachable, 'no-power').checks.push({
    id: 'orphan', title: 'Orphan', risk: 'safe', instructions: ['x'], expect: 'x',
    options: [{ value: 'a', label: 'A', next: null, endNote: 'n' }, { value: 'b', label: 'B', next: null, endNote: 'n' }]
  });
  assert.ok(validateLibrary(unreachable).errors.some((e) => e.includes('unreachable')));

  const badCause = structuredClone(lib);
  getPath(badCause, 'no-power').causes[0].signals[0].in = ['nope'];
  assert.ok(validateLibrary(badCause).errors.some((e) => e.includes('not an option')));

  const noConfirm = structuredClone(lib);
  delete getCheck(getPath(noConfirm, 'no-power'), 'swap-adapter').confirm;
  assert.ok(validateLibrary(noConfirm).errors.some((e) => e.includes('confirm')));
});

test('guided flow follows recorded answers through branches', () => {
  const path = getPath(lib, 'no-power');
  let flow = walkPath(path, []);
  assert.equal(flow.current.id, 'outlet-live');
  assert.equal(flow.finished, false);

  flow = walkPath(path, [ev('no-power', 'outlet-live', 'live')]);
  assert.equal(flow.current.id, 'charger-led');

  flow = walkPath(path, [ev('no-power', 'outlet-live', 'live'), ev('no-power', 'charger-led', 'led-off')]);
  assert.equal(flow.current.id, 'swap-adapter');

  flow = walkPath(path, [ev('no-power', 'outlet-live', 'dead')]);
  assert.equal(flow.finished, true);
  assert.match(flow.endNote, /Power source fault/);
  assert.equal(flow.current, null);
});

test('flow records cross-path suggestions', () => {
  const path = getPath(lib, 'no-power');
  const flow = walkPath(path, [
    ev('no-power', 'outlet-live', 'live'), ev('no-power', 'charger-led', 'led-on'),
    ev('no-power', 'power-button-response', 'lights-no-display')
  ]);
  assert.deepEqual(flow.suggestPaths, ['boot-failure']);
  assert.equal(flow.finished, true);
});

test('a check answered as "could not perform" ends the branch honestly', () => {
  const path = getPath(lib, 'wifi-no-internet');
  const flow = walkPath(path, [ev('wifi-no-internet', 'other-devices', UNABLE)]);
  assert.equal(flow.finished, true);
  assert.match(flow.endNote, /could not be performed/);
  assert.ok(optionsFor(getCheck(path, 'other-devices')).some((o) => o.value === UNABLE));
});

test('latest evidence for a check wins', () => {
  const path = getPath(lib, 'no-power');
  const flow = walkPath(path, [
    ev('no-power', 'outlet-live', 'dead', '2026-12-06T10:00:00.000Z'),
    ev('no-power', 'outlet-live', 'live', '2026-12-06T10:05:00.000Z')
  ]);
  assert.equal(flow.current.id, 'charger-led');
});

test('cause ranking is explainable: supporting, missing and distinguishing test', () => {
  const path = getPath(lib, 'wifi-no-internet');
  const rank = rankCauses(path, [
    ev('wifi-no-internet', 'other-devices', 'this-device-only'),
    ev('wifi-no-internet', 'ip-config', 'valid-address'),
    ev('wifi-no-internet', 'ping-gateway', 'gateway-replies'),
    ev('wifi-no-internet', 'ping-internet-ip', 'ip-replies'),
    ev('wifi-no-internet', 'ping-name', 'name-fails')
  ]);
  const top = rank[0];
  assert.equal(top.cause.id, 'dns-fault');
  assert.deepEqual(top.supporting.map((s) => s.checkId).sort(), ['ping-internet-ip', 'ping-name']);
  assert.equal(top.contradicting.length, 0);
  assert.equal(top.confidence.level, 'strong');
  assert.ok(top.supporting.every((s) => s.valueLabel && s.checkTitle));
  // a cause with unrecorded evidence lists what is missing and a test to distinguish it
  const proxy = rank.find((r) => r.cause.id === 'proxy-vpn-filter');
  assert.ok(proxy.missing.some((m) => m.checkId === 'proxy-vpn'));
  assert.equal(proxy.distinguishing.checkId, 'proxy-vpn');
  assert.match(proxy.distinguishing.why, /\./);
});

test('contradicting evidence lowers score and is shown', () => {
  const path = getPath(lib, 'wifi-no-internet');
  const rank = rankCauses(path, [ev('wifi-no-internet', 'ping-gateway', 'gateway-replies')]);
  const local = rank.find((r) => r.cause.id === 'local-link');
  assert.ok(local.score < 0);
  assert.equal(local.confidence.level, 'against');
  assert.equal(local.contradicting[0].checkId, 'ping-gateway');
});

test('a single observation never produces a "strongly indicated" label', () => {
  const path = getPath(lib, 'windows-update');
  const rank = rankCauses(path, [ev('windows-update', 'disk-space', 'low-space')]);
  const top = rank[0];
  assert.equal(top.cause.id, 'low-disk-space');
  assert.notEqual(top.confidence.level, 'strong');
  assert.ok(!/confirmed|certain|definitely/i.test(top.confidence.label));
});

test('no evidence gives no ranking claims', () => {
  for (const path of lib.paths) {
    const rank = rankCauses(path, []);
    for (const r of rank) {
      assert.equal(r.score, 0);
      assert.equal(r.confidence.level, 'none');
      assert.equal(r.supporting.length, 0);
    }
  }
});

test('ties are flagged rather than hidden', () => {
  const path = getPath(lib, 'slow-computer');
  const rank = rankCauses(path, [
    ev('slow-computer', 'resources', 'memory-high'),
    ev('slow-computer', 'startup-impact', 'many-high')
  ]);
  assert.equal(rank[0].score, 4);
  assert.equal(rank[1].score, 4);
  assert.equal(rank[0].tiedWithNext, true);
  assert.deepEqual(new Set([rank[0].cause.id, rank[1].cause.id]), new Set(['insufficient-ram', 'startup-load']));
  assert.ok(rank[0].distinguishing === null || typeof rank[0].distinguishing.checkId === 'string');
  const scores = rank.map((r) => r.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
});

test('"could not perform" is treated as missing evidence, not as a result', () => {
  const path = getPath(lib, 'no-power');
  const rank = rankCauses(path, [ev('no-power', 'swap-adapter', UNABLE)]);
  const adapter = rank.find((r) => r.cause.id === 'adapter-psu');
  assert.equal(adapter.score, 0);
  const m = adapter.missing.find((x) => x.checkId === 'swap-adapter');
  assert.ok(m && m.couldNotPerform);
});

test('ranking is deterministic', () => {
  const path = getPath(lib, 'slow-computer');
  const evidence = [ev('slow-computer', 'resources', 'disk-high'), ev('slow-computer', 'drive-type', 'hdd')];
  const a = JSON.stringify(rankCauses(path, evidence));
  const b = JSON.stringify(rankCauses(path, evidence));
  assert.equal(a, b);
  assert.equal(rankCauses(path, evidence)[0].cause.id, 'hdd-bottleneck');
});

test('risky checks require confirmation items; safe checks do not', () => {
  const path = getPath(lib, 'windows-update');
  assert.deepEqual(confirmationItems(getCheck(path, 'disk-space')), []);
  const caution = confirmationItems(getCheck(path, 'sfc-scan'));
  assert.ok(caution.length >= 2);
  const disruptive = confirmationItems(getCheck(path, 'cache-reset'));
  assert.ok(disruptive.length >= 3);
  assert.match(disruptive[0], /hard to undo/);
});

test('every non-safe check in the library carries confirmations and every disruptive one a warning', () => {
  for (const p of lib.paths) {
    for (const c of p.checks) {
      if (c.risk !== 'safe') assert.ok((c.confirm || []).length > 0, `${p.id}/${c.id}`);
      if (c.risk === 'disruptive') assert.ok((c.warnings || []).length > 0, `${p.id}/${c.id}`);
    }
  }
});

test('library never instructs the app to run commands for the technician', () => {
  const text = JSON.stringify(lib).toLowerCase();
  assert.ok(!text.includes('remote session'));
  assert.ok(!text.includes('automatically run'));
});

test('symptom tags suggest paths in a stable order', () => {
  const s = suggestPaths(lib, ['wifi-no-internet', 'drops']);
  assert.deepEqual(s.map((x) => x.pathId).sort(), ['intermittent-connectivity', 'wifi-no-internet']);
  assert.equal(suggestPaths(lib, []).length, 0);
  const s2 = suggestPaths(lib, ['black-screen']);
  assert.equal(s2[0].pathId, 'boot-failure');
});
