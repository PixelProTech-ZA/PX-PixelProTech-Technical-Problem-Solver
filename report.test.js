import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildReport, esc, COMPANY, fmtDateTime } from './report.js';
import { createCase, recordCheck, recordObservation, addAction, updateCase, closeCase } from './caselib.js';

const lib = JSON.parse(readFileSync(new URL('./rules.json', import.meta.url), 'utf8'));
const T0 = '2026-12-06T08:00:00.000Z';
const base = () => createCase({ now: T0, id: 'case-0001-abcdef', ref: 'PPT-20261206-TEST', device: { type: 'Laptop', make: 'Acme', model: 'X1', os: 'Windows 11' }, customerName: 'Thandi', symptoms: ['wifi-no-internet'], symptomText: 'No internet since Monday' });

test('empty case: every unrecorded section says so and nothing is invented', () => {
  const { html } = buildReport(base(), lib, { now: T0 });
  assert.match(html, /No checks or measurements recorded\./);
  assert.match(html, /No likely cause has been recorded yet\./);
  assert.match(html, /No actions recorded\./);
  assert.match(html, /Verification has not been recorded\./);
  assert.match(html, /Outcome has not been recorded\./);
  assert.match(html, /No unresolved items recorded\./);
  assert.match(html, /No recommendations recorded\./);
  assert.ok(!/\bR\s?\d/.test(html), 'no price figures');
  assert.ok(!/invoice|labour cost|parts cost|warranty approved/i.test(html));
});

test('report contains the company details from the profile', () => {
  const { html, fileName } = buildReport(base(), lib, { now: T0 });
  assert.ok(html.includes('2026/622131/07'));
  assert.ok(html.includes('pixelprotechsolutions.co.za'));
  assert.ok(html.includes('pixelprotechsolutions@proton.me'));
  assert.ok(html.includes('065 197 1461'));
  assert.ok(html.includes('PixelProTech Solutions (Pty) Ltd'));
  assert.equal(fileName, 'PPT-service-report-PPT-20261206-TEST.html');
  assert.equal(COMPANY.registration, '2026/622131/07');
});

test('report includes only what was recorded, and labels reported symptoms as unverified', () => {
  let c = base();
  c = recordCheck(c, lib, { pathId: 'wifi-no-internet', checkId: 'ping-name', value: 'name-fails', notes: 'nslookup timed out', now: '2026-12-06T09:00:00.000Z' });
  c = recordObservation(c, { text: 'Router lights all green', now: '2026-12-06T09:05:00.000Z' });
  c = addAction(c, 'Set DNS servers manually', '2026-12-06T09:10:00.000Z');
  c = updateCase(c, { conclusion: { cause: 'DNS resolution fault', outcome: 'resolved', recommendations: 'Check router DNS', unresolved: 'Router firmware not checked' }, verification: { status: 'passed', notes: 'Browsed 3 sites', at: '2026-12-06T09:20:00.000Z' } });
  c = closeCase(c, '2026-12-06T09:30:00.000Z');
  const { html } = buildReport(c, lib, { now: '2026-12-06T10:00:00.000Z' });
  assert.match(html, /not verified/);
  assert.match(html, /Connected to Wi-Fi but no internet/);
  assert.match(html, /nslookup timed out/);
  assert.match(html, /Resolve a website name/);
  assert.match(html, /Name does not resolve/);
  assert.match(html, /Router lights all green/);
  assert.match(html, /Set DNS servers manually/);
  assert.match(html, /DNS resolution fault/);
  assert.match(html, /Resolved/);
  assert.match(html, /Router firmware not checked/);
  assert.match(html, /Check router DNS/);
  assert.match(html, /Browsed 3 sites/);
  assert.match(html, /Closed/);
  // nothing that was not recorded
  assert.ok(!html.includes('Proxy, VPN'), 'unrecorded candidate causes are not listed');
  assert.ok(!html.includes('AI-assisted'));
});

test('AI summary appears only when accepted, and is labelled', () => {
  const draft = updateCase(base(), { aiSummary: { text: 'A draft summary', accepted: false, model: 'm', at: T0 } });
  assert.ok(!buildReport(draft, lib).html.includes('A draft summary'));
  const accepted = updateCase(base(), { aiSummary: { text: 'An accepted summary', accepted: true, model: 'm', at: T0 } });
  const html = buildReport(accepted, lib).html;
  assert.ok(html.includes('An accepted summary'));
  assert.match(html, /AI-assisted summary \(reviewed by the technician\)/);
  assert.match(html, /not additional evidence/);
});

test('report escapes HTML in every recorded field', () => {
  let c = createCase({ now: T0, id: 'case-0009-abcdef', ref: 'PPT-X', device: { type: 'Laptop', make: '<img src=x onerror=alert(1)>' }, customerName: '<script>alert(1)</script>' });
  c = recordObservation(c, { text: '"><svg onload=alert(2)>' });
  c = addAction(c, '<b>bold</b>');
  const { html } = buildReport(c, lib);
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<svg onload'));
  assert.ok(!html.includes('<b>bold</b>'));
  assert.equal(esc(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
});

test('times are shown in South African time', () => {
  assert.match(fmtDateTime('2026-12-06T08:00:00.000Z'), /10:00/);
});
