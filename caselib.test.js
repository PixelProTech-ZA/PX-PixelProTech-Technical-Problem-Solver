import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createCase, recordCheck, recordMeasurement, recordObservation, addAction, closeCase, reopenCase,
  stageStatus, searchCases, detectSensitive, redactText, buildAIContext, validateCase, exportCases,
  removeEvidence, updateCase, addPath, recordConfirmation, caseRef
} from './caselib.js';
import { confirmationItems, getPath, getCheck } from './engine.js';

const lib = JSON.parse(readFileSync(new URL('./rules.json', import.meta.url), 'utf8'));
const T0 = '2026-12-06T08:00:00.000Z';
const mk = (extra = {}) => createCase({ now: T0, id: 'case-0001-abcdef', ref: 'PPT-20261206-TEST', device: { type: 'Laptop', make: 'Acme', model: 'X1', os: 'Windows 11' }, ...extra });

test('new case separates reported symptoms from evidence', () => {
  const c = mk({ symptoms: ['slow'], symptomText: 'It takes ages to start' });
  assert.deepEqual(c.reported.symptoms, ['slow']);
  assert.equal(c.reported.text, 'It takes ages to start');
  assert.equal(c.evidence.length, 0);
  assert.equal(c.status, 'open');
  assert.equal(validateCase(c).length, 0);
});

test('caseRef is date based and stable in format', () => {
  assert.match(caseRef('2026-12-06T10:00:00Z', 'AB12'), /^PPT-20261206-AB12$/);
});

test('recording a check stores test name, result, notes, timestamp and attachment metadata only', () => {
  let c = mk();
  c = recordCheck(c, lib, {
    pathId: 'wifi-no-internet', checkId: 'other-devices', value: 'this-device-only', notes: 'Phone works',
    attachments: [{ name: 'ipconfig.png', type: 'image/png', size: 1234, data: 'SHOULD-NOT-BE-KEPT' }],
    now: '2026-12-06T08:10:00.000Z'
  });
  const e = c.evidence[0];
  assert.equal(e.kind, 'check');
  assert.equal(e.testName, 'Do other devices on the same Wi-Fi have internet?');
  assert.equal(e.valueLabel, 'Only this device is affected');
  assert.equal(e.at, '2026-12-06T08:10:00.000Z');
  assert.equal(e.pathVersion, '1.0.0');
  assert.deepEqual(e.attachments, [{ name: 'ipconfig.png', type: 'image/png', size: 1234 }]);
  assert.ok(c.activePaths.includes('wifi-no-internet'));
});

test('risky checks cannot be recorded without every confirmation', () => {
  const c = mk();
  const check = getCheck(getPath(lib, 'windows-update'), 'cache-reset');
  const items = confirmationItems(check);
  assert.throws(() => recordCheck(c, lib, { pathId: 'windows-update', checkId: 'cache-reset', value: 'updates-install' }), /confirmation/);
  assert.throws(() => recordCheck(c, lib, { pathId: 'windows-update', checkId: 'cache-reset', value: 'updates-install', confirmed: items.slice(1) }), /confirmation/);
  const ok = recordCheck(c, lib, { pathId: 'windows-update', checkId: 'cache-reset', value: 'updates-install', confirmed: items });
  assert.equal(ok.evidence[0].risk, 'disruptive');
});

test('unknown checks are rejected', () => {
  assert.throws(() => recordCheck(mk(), lib, { pathId: 'no-power', checkId: 'nope', value: 'x' }), /Unknown check/);
});

test('measurements and observations need real content', () => {
  const c = mk();
  assert.throws(() => recordMeasurement(c, { testName: '', value: '5' }));
  assert.throws(() => recordMeasurement(c, { testName: 'Ping', value: '' }));
  assert.throws(() => recordObservation(c, { text: '   ' }));
  const c2 = recordMeasurement(c, { testName: 'Ping gateway', value: '12', unit: 'ms' });
  assert.equal(c2.evidence[0].valueLabel, '12 ms');
  const c3 = recordObservation(c2, { text: 'Fan loud' });
  assert.equal(c3.evidence[1].kind, 'observation');
});

test('edits do not mutate the original object', () => {
  const c = mk();
  const c2 = addAction(c, 'Replaced adapter');
  assert.equal(c.actions.length, 0);
  assert.equal(c2.actions.length, 1);
  assert.equal(removeEvidence(c, 'nope'), c);
});

test('close and reopen work and set timestamps', () => {
  let c = mk();
  c = closeCase(c, '2026-12-06T12:00:00.000Z');
  assert.equal(c.status, 'closed');
  assert.equal(c.closedAt, '2026-12-06T12:00:00.000Z');
  c = reopenCase(c, '2026-12-06T13:00:00.000Z');
  assert.equal(c.status, 'open');
  assert.equal(c.closedAt, null);
  assert.ok(c.events.some((e) => e.text === 'Case closed') && c.events.some((e) => e.text === 'Case reopened'));
});

test('Pixel Diagnostic Engine stages follow what is actually recorded', () => {
  let c = createCase({ now: T0, id: 'case-0002-abcdef', device: {} });
  assert.equal(stageStatus(c)[0].status, 'current');
  c = updateCase(c, { reported: { text: 'No internet' }, device: { type: 'Laptop', os: 'Windows 11' } });
  let s = stageStatus(c);
  assert.deepEqual(s.map((x) => x.done), [true, true, false, false, false, false]);
  assert.equal(s[2].status, 'current');
  c = recordObservation(c, { text: 'Wi-Fi icon shows connected' });
  assert.equal(stageStatus(c)[2].done, false, 'an observation alone is not a test');
  c = recordCheck(c, lib, { pathId: 'wifi-no-internet', checkId: 'other-devices', value: 'this-device-only' });
  c = updateCase(c, { conclusion: { cause: 'DNS fault' } });
  c = addAction(c, 'Set DNS');
  c = updateCase(c, { verification: { status: 'passed' } });
  assert.ok(stageStatus(c).every((x) => x.done));
});

test('search covers reference, device, symptoms, evidence and filters by status', () => {
  const a = recordObservation(mk({ customerName: 'Thandi' }), { text: 'Cracked hinge' });
  const b = closeCase(createCase({ now: T0, id: 'case-0003-abcdef', ref: 'PPT-20261206-BBBB', device: { type: 'Desktop PC', make: 'Dell' }, symptoms: ['printer'] }), '2026-12-07T00:00:00.000Z');
  const all = [a, b];
  assert.equal(searchCases(all, 'hinge').length, 1);
  assert.equal(searchCases(all, 'thandi laptop').length, 1);
  assert.equal(searchCases(all, 'dell').length, 1);
  assert.equal(searchCases(all, 'printer', { lib }).length, 1);
  assert.equal(searchCases(all, '', { status: 'closed' }).length, 1);
  assert.equal(searchCases(all, 'zzzz').length, 0);
  assert.equal(searchCases(all, 'ppt-20261206-test')[0].id, a.id);
});

test('sensitive data detection: card/ID numbers (Luhn) and passwords', () => {
  assert.deepEqual(detectSensitive('card 4539 1488 0343 6467 here').map((x) => x.type), ['card-or-id-number']);
  assert.equal(detectSensitive('order number 1234 5678 9012 3456').length, 0, 'fails Luhn');
  assert.deepEqual(detectSensitive('password: hunter2').map((x) => x.type), ['password']);
  assert.deepEqual(detectSensitive('PIN is 4821').map((x) => x.type), ['password']);
  assert.equal(detectSensitive('Wi-Fi password was reset by the customer').length, 0);
  assert.equal(detectSensitive('').length, 0);
});

test('redaction removes numbers, credentials, email and phone', () => {
  const r = redactText('Card 4539 1488 0343 6467, password: abc123, mail me@example.com, call 065 197 1461');
  assert.ok(!r.includes('4539'));
  assert.ok(!r.includes('abc123'));
  assert.ok(!r.includes('me@example.com'));
  assert.ok(!r.includes('197 1461'));
});

test('AI context carries the minimum: no customer name, no attachments, redacted text', () => {
  let c = mk({ customerName: 'Thandi Mokoena', symptoms: ['wifi-no-internet'], symptomText: 'Phone 065 197 1461, password: secret99' });
  c = recordCheck(c, lib, {
    pathId: 'wifi-no-internet', checkId: 'other-devices', value: 'this-device-only',
    notes: 'screenshot taken', attachments: [{ name: 'secret-name.png', type: 'image/png', size: 5 }]
  });
  c = recordCheck(c, lib, { pathId: 'wifi-no-internet', checkId: 'ip-config', value: 'valid-address' });
  c = recordCheck(c, lib, { pathId: 'wifi-no-internet', checkId: 'ping-gateway', value: 'gateway-replies' });
  c = recordCheck(c, lib, { pathId: 'wifi-no-internet', checkId: 'ping-internet-ip', value: 'ip-replies' });
  c = recordCheck(c, lib, { pathId: 'wifi-no-internet', checkId: 'ping-name', value: 'name-fails' });
  const ctx = buildAIContext(c, lib, 'technician');
  const json = JSON.stringify(ctx);
  assert.ok(!json.includes('Thandi'));
  assert.ok(!json.includes('secret-name'));
  assert.ok(!json.includes('secret99'));
  assert.ok(!json.includes('197 1461'));
  assert.equal(ctx.device.type, 'Laptop');
  assert.equal(ctx.evidence.length, 5);
  assert.equal(ctx.candidates[0].title, 'DNS resolution fault');
  assert.deepEqual(ctx.reported.symptoms, ['Connected to Wi-Fi but no internet']);
});

test('validateCase accepts good cases and flags malformed ones', () => {
  assert.deepEqual(validateCase(mk()), []);
  assert.ok(validateCase({}).length > 0);
  assert.ok(validateCase({ ...mk(), id: '../../etc' }).some((e) => /id/.test(e)));
  assert.ok(validateCase({ ...mk(), status: 'weird' }).length > 0);
  assert.ok(validateCase(null).length > 0);
});

test('export contains the cases and a library version', () => {
  const out = JSON.parse(exportCases([mk()], [], { now: T0, libraryVersion: lib.library.version }));
  assert.equal(out.format, 'pixelprotech-diagnostic-export');
  assert.equal(out.cases.length, 1);
  assert.equal(out.libraryVersion, '2026.12.1');
});

test('confirmations are logged against the case', () => {
  let c = addPath(mk(), 'windows-update');
  c = recordConfirmation(c, { pathId: 'windows-update', checkId: 'cache-reset', risk: 'disruptive', items: ['a', 'b'] });
  assert.equal(c.confirmations.length, 1);
  assert.equal(c.confirmations[0].risk, 'disruptive');
});
