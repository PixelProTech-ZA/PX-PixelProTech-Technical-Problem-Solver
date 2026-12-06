// caselib.js - pure case helpers shared by the app and the tests. No DOM or storage access.

import { getPath, getCheck, optionLabel, rankCauses, confirmationItems } from './engine.js';

export const CASE_SCHEMA = 1;
export const DEVICE_TYPES = ['Desktop PC', 'Laptop', 'All-in-one', 'Router / modem', 'Printer', 'Other'];
export const URGENCY = [
  { value: 'low', label: 'Low' },
  { value: 'normal', label: 'Normal' },
  { value: 'high', label: 'High' },
  { value: 'critical', label: 'Critical' }
];
export const OUTCOMES = [
  { value: '', label: 'Not yet recorded' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'partially-resolved', label: 'Partially resolved' },
  { value: 'unresolved', label: 'Unresolved' },
  { value: 'referred', label: 'Referred / escalated' }
];
export const VERIFICATION = [
  { value: '', label: 'Not yet recorded' },
  { value: 'passed', label: 'Passed - system operates correctly' },
  { value: 'failed', label: 'Failed - problem remains' },
  { value: 'not-tested', label: 'Not tested' }
];

/* ---------- ids and refs ---------- */

export function newId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function shortCode(len = 4) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = new Uint8Array(len);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => alphabet[x % alphabet.length]).join('');
}

export function caseRef(nowIso, code = shortCode()) {
  const d = String(nowIso).slice(0, 10).replaceAll('-', '');
  return `PPT-${d}-${code}`;
}

/* ---------- construction and edits (all return new objects) ---------- */

export function createCase({ now = new Date().toISOString(), id = newId(), ref, device = {}, customerName = '', urgency = 'normal', symptoms = [], symptomText = '' } = {}) {
  return {
    schema: CASE_SCHEMA,
    id,
    ref: ref || caseRef(now),
    status: 'open',
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    rev: 0,
    customerName: String(customerName || '').trim(),
    urgency,
    device: {
      type: device.type || '',
      make: (device.make || '').trim(),
      model: (device.model || '').trim(),
      os: (device.os || '').trim()
    },
    reported: { symptoms: [...symptoms], text: String(symptomText || '').trim(), answers: {} },
    activePaths: [],
    evidence: [],
    actions: [],
    confirmations: [],
    conclusion: { cause: '', causeFrom: '', outcome: '', recommendations: '', unresolved: '' },
    verification: { status: '', notes: '', at: null },
    aiSummary: null,
    events: [{ at: now, text: 'Case opened' }]
  };
}

function touch(c, now, eventText) {
  c.updatedAt = now;
  if (eventText) c.events.push({ at: now, text: eventText });
  return c;
}

export function updateCase(c, patch, now = new Date().toISOString(), eventText = null) {
  const next = structuredClone(c);
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && next[k] && typeof next[k] === 'object' && !Array.isArray(next[k])) {
      next[k] = { ...next[k], ...v };
    } else {
      next[k] = v;
    }
  }
  return touch(next, now, eventText);
}

export function addPath(c, pathId, now = new Date().toISOString()) {
  if (c.activePaths.includes(pathId)) return c;
  const next = structuredClone(c);
  next.activePaths.push(pathId);
  return touch(next, now, `Diagnostic path added: ${pathId}`);
}

export function removePath(c, pathId, now = new Date().toISOString()) {
  const next = structuredClone(c);
  next.activePaths = next.activePaths.filter((p) => p !== pathId);
  return touch(next, now, `Diagnostic path removed: ${pathId}`);
}

export function cleanAttachments(list) {
  return (list || []).map((a) => ({
    name: String(a.name || '').slice(0, 200),
    type: String(a.type || '').slice(0, 100),
    size: Number.isFinite(a.size) ? a.size : 0
  }));
}

/** Record the result of a library check. Requires the path to be known. */
export function recordCheck(c, lib, { pathId, checkId, value, notes = '', attachments = [], now = new Date().toISOString(), confirmed = null }) {
  const path = getPath(lib, pathId);
  const check = path && getCheck(path, checkId);
  if (!check) throw new Error(`Unknown check ${pathId}/${checkId}`);
  const label = optionLabel(check, value);
  const needs = confirmationItems(check);
  if (needs.length && !(confirmed && confirmed.length === needs.length)) {
    throw new Error('This check requires confirmation before it can be recorded as performed.');
  }
  const next = structuredClone(c);
  if (!next.activePaths.includes(pathId)) next.activePaths.push(pathId);
  next.evidence.push({
    id: newId(),
    kind: 'check',
    pathId,
    pathVersion: path.version,
    checkId,
    testName: check.title,
    value,
    valueLabel: label,
    risk: check.risk,
    notes: String(notes || '').trim(),
    attachments: cleanAttachments(attachments),
    at: now
  });
  return touch(next, now, `Recorded: ${check.title} - ${label}`);
}

export function recordConfirmation(c, { pathId, checkId, risk, items, now = new Date().toISOString() }) {
  const next = structuredClone(c);
  next.confirmations.push({ id: newId(), pathId, checkId, risk, items: [...items], at: now });
  return touch(next, now, `Confirmed ${risk} procedure: ${checkId}`);
}

export function recordMeasurement(c, { testName, value, unit = '', notes = '', attachments = [], now = new Date().toISOString() }) {
  if (!String(testName || '').trim()) throw new Error('A test name is required');
  if (!String(value || '').trim()) throw new Error('A measured value is required');
  const next = structuredClone(c);
  next.evidence.push({
    id: newId(), kind: 'measurement', testName: String(testName).trim(),
    value: String(value).trim(), unit: String(unit || '').trim(),
    valueLabel: `${String(value).trim()}${unit ? ' ' + String(unit).trim() : ''}`,
    notes: String(notes || '').trim(), attachments: cleanAttachments(attachments), at: now
  });
  return touch(next, now, `Measurement: ${String(testName).trim()}`);
}

export function recordObservation(c, { text, attachments = [], now = new Date().toISOString() }) {
  if (!String(text || '').trim()) throw new Error('Observation text is required');
  const next = structuredClone(c);
  next.evidence.push({
    id: newId(), kind: 'observation', testName: 'Observation', value: '', valueLabel: '',
    notes: String(text).trim(), attachments: cleanAttachments(attachments), at: now
  });
  return touch(next, now, 'Observation recorded');
}

export function removeEvidence(c, evidenceId, now = new Date().toISOString()) {
  const next = structuredClone(c);
  const before = next.evidence.length;
  next.evidence = next.evidence.filter((e) => e.id !== evidenceId);
  if (next.evidence.length === before) return c;
  return touch(next, now, 'Evidence entry removed');
}

export function addAction(c, text, now = new Date().toISOString()) {
  if (!String(text || '').trim()) throw new Error('Action text is required');
  const next = structuredClone(c);
  next.actions.push({ id: newId(), text: String(text).trim(), at: now });
  return touch(next, now, 'Action recorded');
}

export function removeAction(c, actionId, now = new Date().toISOString()) {
  const next = structuredClone(c);
  next.actions = next.actions.filter((a) => a.id !== actionId);
  return touch(next, now, 'Action removed');
}

export function closeCase(c, now = new Date().toISOString()) {
  const next = structuredClone(c);
  next.status = 'closed';
  next.closedAt = now;
  return touch(next, now, 'Case closed');
}

export function reopenCase(c, now = new Date().toISOString()) {
  const next = structuredClone(c);
  next.status = 'open';
  next.closedAt = null;
  return touch(next, now, 'Case reopened');
}

/* ---------- Pixel Diagnostic Engine stages ---------- */

export const STAGES = [
  { id: 'symptom', label: 'Symptom', question: 'What is the client experiencing?' },
  { id: 'environment', label: 'Environment', question: 'What hardware, software, network and operating conditions exist?' },
  { id: 'test', label: 'Test', question: 'What evidence can confirm or eliminate possible causes?' },
  { id: 'fault', label: 'Fault', question: 'What has actually been established?' },
  { id: 'action', label: 'Action', question: 'What repair, configuration or replacement is appropriate?' },
  { id: 'verification', label: 'Verification', question: 'Does the system now operate correctly?' }
];

export function stageStatus(c) {
  const done = {
    symptom: c.reported.symptoms.length > 0 || c.reported.text.trim().length > 0,
    environment: !!c.device.type && !!(c.device.os || c.device.model || c.device.make),
    test: c.evidence.some((e) => e.kind === 'check' || e.kind === 'measurement'),
    fault: c.conclusion.cause.trim().length > 0,
    action: c.actions.length > 0,
    verification: !!c.verification.status
  };
  let currentSet = false;
  return STAGES.map((s) => {
    let status = 'done';
    if (!done[s.id]) { status = currentSet ? 'todo' : 'current'; currentSet = true; }
    return { ...s, done: done[s.id], status };
  });
}

/* ---------- search ---------- */

export function caseText(c, lib) {
  const tagLabels = (c.reported.symptoms || []).map((id) => {
    const t = (lib && lib.symptomTags || []).find((x) => x.id === id);
    return t ? t.label : id;
  });
  return [
    c.ref, c.customerName, c.device.type, c.device.make, c.device.model, c.device.os,
    c.reported.text, ...tagLabels, c.conclusion.cause, c.conclusion.recommendations,
    ...c.evidence.map((e) => `${e.testName} ${e.valueLabel} ${e.notes}`),
    ...c.actions.map((a) => a.text)
  ].join(' \n ').toLowerCase();
}

export function searchCases(cases, query, { status = 'all', lib = null } = {}) {
  const tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return cases
    .filter((c) => status === 'all' || c.status === status)
    .filter((c) => {
      if (!tokens.length) return true;
      const text = caseText(c, lib);
      return tokens.every((t) => text.includes(t));
    })
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/* ---------- privacy ---------- */

function luhn(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const NUMBER_RUN = /(?<![\d])(?:\d[ -]?){12,18}\d(?![\d])/g;
const PASSWORD_RE = /\b(pass(?:word|code|phrase)?|pwd|pin)\s*(?:is|[:=])\s*\S+/gi;
const PASSWORD_TEST = new RegExp(PASSWORD_RE.source, 'i');
const EMAIL_RE =/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\d)(?:\+27|0)[\s-]?\d{2}[\s-]?\d{3}[\s-]?\d{4}(?!\d)/g;

/** Returns a list of {type} findings for text that should not be stored in case notes. */
export function detectSensitive(text) {
  const found = [];
  const s = String(text || '');
  for (const m of s.matchAll(NUMBER_RUN)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) { found.push({ type: 'card-or-id-number' }); break; }
  }
  if (PASSWORD_TEST.test(s)) found.push({ type: 'password' });
  return found;
}

/** Redact sensitive-looking content before text is sent to an AI provider. */
export function redactText(text) {
  let s = String(text || '');
  s = s.replace(NUMBER_RUN, (m) => {
    const digits = m.replace(/[ -]/g, '');
    return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? '[redacted number]' : m;
  });
  s = s.replace(PASSWORD_RE, '[redacted credential]');
  s = s.replace(EMAIL_RE, '[redacted email]');
  s = s.replace(PHONE_RE, '[redacted phone]');
  return s;
}

/* ---------- AI context (minimum necessary, no customer identity) ---------- */

export const AI_LIMITS = { evidence: 40, candidates: 8, text: 1200, note: 300, field: 100 };

const clip = (s, n) => redactText(String(s || '')).slice(0, n);

export function buildAIContext(c, lib, mode = 'technician') {
  const tagLabels = (c.reported.symptoms || []).map((id) => {
    const t = (lib.symptomTags || []).find((x) => x.id === id);
    return t ? t.label : id;
  });
  const evidence = c.evidence.slice(-AI_LIMITS.evidence).map((e) => ({
    kind: e.kind,
    test: clip(e.testName, AI_LIMITS.field),
    result: clip(e.valueLabel, AI_LIMITS.field),
    notes: clip(e.notes, AI_LIMITS.note)
  }));
  const candidates = [];
  for (const pid of c.activePaths) {
    const path = getPath(lib, pid);
    if (!path) continue;
    for (const r of rankCauses(path, c.evidence)) {
      if (r.score <= 0) continue;
      candidates.push({
        path: path.title,
        title: r.cause.title,
        confidence: r.confidence.label,
        supporting: r.supporting.map((s) => `${s.checkTitle}: ${s.valueLabel}`).slice(0, 6),
        missing: r.missing.map((m) => m.title).slice(0, 4)
      });
    }
  }
  return {
    mode,
    device: {
      type: clip(c.device.type, AI_LIMITS.field), make: clip(c.device.make, AI_LIMITS.field),
      model: clip(c.device.model, AI_LIMITS.field), os: clip(c.device.os, AI_LIMITS.field)
    },
    reported: { symptoms: tagLabels.map((t) => clip(t, AI_LIMITS.field)), text: clip(c.reported.text, AI_LIMITS.text) },
    evidence,
    candidates: candidates.slice(0, AI_LIMITS.candidates),
    actions: c.actions.slice(-20).map((a) => clip(a.text, AI_LIMITS.note)),
    conclusion: {
      cause: clip(c.conclusion.cause, AI_LIMITS.note),
      outcome: c.conclusion.outcome || '',
      verification: c.verification.status || ''
    }
  };
}

/* ---------- validation of cases arriving from outside (import / sync) ---------- */

export function validateCase(c) {
  const errors = [];
  if (!c || typeof c !== 'object') return ['Case is not an object'];
  if (c.schema !== CASE_SCHEMA) errors.push(`Unsupported case schema ${c.schema}`);
  if (typeof c.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(c.id)) errors.push('Invalid case id');
  if (typeof c.ref !== 'string' || !c.ref) errors.push('Missing case reference');
  if (!['open', 'closed'].includes(c.status)) errors.push('Invalid status');
  for (const k of ['evidence', 'actions', 'confirmations', 'events', 'activePaths']) {
    if (!Array.isArray(c[k])) errors.push(`${k} must be an array`);
  }
  if (!c.device || typeof c.device !== 'object') errors.push('device missing');
  if (!c.reported || !Array.isArray(c.reported.symptoms)) errors.push('reported.symptoms missing');
  if (!c.conclusion || typeof c.conclusion !== 'object') errors.push('conclusion missing');
  if (!c.verification || typeof c.verification !== 'object') errors.push('verification missing');
  return errors;
}

/* ---------- export ---------- */

export function exportCases(cases, notes = [], meta = {}) {
  return JSON.stringify({
    format: 'pixelprotech-diagnostic-export',
    version: 1,
    exportedAt: meta.now || new Date().toISOString(),
    libraryVersion: meta.libraryVersion || null,
    cases,
    notes
  }, null, 2);
}
