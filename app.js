// app.js - Technical Problem Solver UI. All dynamic content is built with DOM APIs (no innerHTML with data).

import { validateLibrary, getPath, getCheck, optionsFor, walkPath, rankCauses, suggestPaths, confirmationItems, UNABLE } from './engine.js';
import {
  DEVICE_TYPES, URGENCY, OUTCOMES, VERIFICATION, STAGES, createCase, updateCase, addPath, removePath,
  recordCheck, recordConfirmation, recordMeasurement, recordObservation, removeEvidence, addAction, removeAction,
  closeCase, reopenCase, stageStatus, searchCases, detectSensitive, buildAIContext, validateCase, exportCases, newId
} from './caselib.js';
import { buildReport, fmtDateTime, COMPANY } from './report.js';
import { openStore } from './store.js';
import { createSync } from './sync.js';

const $ = (sel, root = document) => root.querySelector(sel);

/* ---------- tiny DOM helper ---------- */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/* ---------- state ---------- */
const S = {
  lib: null, kb: null, store: null, sync: null,
  cases: [], view: { name: 'cases' }, tab: 'overview', filter: { q: '', status: 'all' },
  token: '', remember: false, online: navigator.onLine, status: null, syncInfo: null, aiBusy: false,
  draftSteps: {}
};

const TOKEN_KEY = 'ppt-access-token';
function loadToken() {
  try {
    const l = localStorage.getItem(TOKEN_KEY);
    if (l) { S.token = l; S.remember = true; return; }
    S.token = sessionStorage.getItem(TOKEN_KEY) || '';
  } catch { /* storage unavailable */ }
}
function saveToken(token, remember) {
  S.token = token; S.remember = remember;
  try { localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  if (!token) return;
  try { (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, token); } catch { /* ignore */ }
}

/* ---------- toasts, banner, dialog ---------- */
const liveToasts = new Map();
function toast(text, kind = '') {
  const key = `${kind}:${text}`;
  // The same message arriving twice (boot status check plus first sync, both without a token) must not
  // stack two identical errors. Refresh the visible one instead of adding a twin.
  const seen = liveToasts.get(key);
  if (seen && seen.isConnected) { seen.style.animation = 'none'; seen.setAttribute('role', 'status'); return; }
  const t = h('div', { class: `toast ${kind}`, role: 'status' }, text);
  $('#toasts').append(t);
  liveToasts.set(key, t);
  setTimeout(() => { t.remove(); if (liveToasts.get(key) === t) liveToasts.delete(key); }, kind === 'error' ? 7000 : 3500);
}
function banner(text, kind = '') {
  const b = $('#banner');
  if (!text) { b.hidden = true; return; }
  b.hidden = false; b.className = `banner ${kind}`; b.textContent = text;
}
function showDialog(build) {
  const d = $('#dialog');
  d.replaceChildren();
  const close = () => { if (d.open) d.close(); };
  d.append(build(close));
  if (!d.open) d.showModal();
}
function confirmDialog({ title, body, confirmText = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    showDialog((close) => {
      $('#dialog').addEventListener('close', () => done(false), { once: true });
      return h('div', {}, h('h2', {}, title), h('p', {}, body),
        h('div', { class: 'row' },
          h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => { done(true); close(); } }, confirmText),
          h('button', { class: 'btn', onclick: () => { done(false); close(); } }, 'Cancel')));
    });
  });
}

/* ---------- persistence ---------- */
async function reloadCases() { S.cases = await S.store.listRecords('case'); }
const currentCase = () => (S.view.name === 'case' ? S.cases.find((c) => c.id === S.view.id) : null);

let syncTimer = null;
function scheduleSync() {
  if (!S.token) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync(true), 2500);
}
async function persist(c) {
  await S.sync.saveLocal('case', c);
  const i = S.cases.findIndex((x) => x.id === c.id);
  if (i >= 0) S.cases[i] = c; else S.cases.push(c);
  scheduleSync();
}
async function mutate(fn, afterRender = true) {
  const c = currentCase();
  if (!c) return;
  try {
    const next = fn(c);
    if (next && next !== c) await persist(next);
  } catch (e) { toast(e.message || 'Could not save', 'error'); return; }
  if (afterRender) render();
}

/* ---------- api + sync ---------- */
// API root. Empty means same origin, which is correct when the Worker serves the app (and when the app is
// opened from file://). Static hosting on a subpath (GitHub Pages) cannot serve the API at "/", so index.html
// declares the Worker origin in <meta name="px-api-base">. Absolute paths would otherwise send every request
// to the hosting domain's root and 404.
const API_BASE = (() => {
  const meta = document.querySelector('meta[name="px-api-base"]');
  const raw = (meta && meta.getAttribute('content')) || '';
  const v = raw.trim();
  if (!v || v === '.' || v === '/') return '';
  try {
    const u = new URL(v, location.href);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) return '';
    return u.href.replace(/\/+$/, '');
  } catch { return ''; }
})();
const apiUrl = (path) => `${API_BASE}${path}`;

const api = {
  async request(method, path, body) {
    if (!S.token) return { status: 401, json: { error: { code: 'unauthorized' } } };
    let res;
    try {
      res = await fetch(apiUrl(path), {
        method,
        headers: { authorization: `Bearer ${S.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch { throw { code: 'offline' }; }
    let json = {};
    try { json = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, json };
  }
};

async function refreshStatus() {
  S.syncInfo = await S.sync.status();
  updatePill();
}
function updatePill() {
  const p = $('#sync-pill');
  const info = S.syncInfo || { pending: 0, conflicts: [] };
  let text = 'Local only'; let state = '';
  if (info.conflicts.length) { text = `${info.conflicts.length} conflict${info.conflicts.length > 1 ? 's' : ''}`; state = 'conflict'; }
  else if (!S.online) { text = info.pending ? `Offline - ${info.pending} queued` : 'Offline'; state = 'pending'; }
  else if (info.pending) { text = `${info.pending} waiting to sync`; state = 'pending'; }
  else if (S.token && info.lastSync) { text = 'Synced ' + fmtDateTime(info.lastSync).split(',').pop().trim(); state = 'ok'; }
  else if (S.token) { text = 'Sync ready'; state = 'ok'; }
  p.textContent = text; p.dataset.state = state;
}
async function runSync(quiet = false) {
  // No token is a setup state, not a failure: say it once, in neutral tone.
  if (!S.token) { if (!quiet) toast('Add the access token in Settings to sync.'); return; }
  if (!S.online) { if (!quiet) toast('You are offline. Changes are saved on this device and will sync later.'); return; }
  let r;
  try { r = await S.sync.syncNow(); } catch (e) { if (!quiet) toast('Sync failed: ' + (e.message || 'unexpected error'), 'error'); return; }
  await reloadCases();
  await refreshStatus();
  if (r.stopped === 'auth') banner('Sync stopped: the access token was not accepted. Check it in Settings.', 'error');
  else if (r.stopped === 'not-configured') banner('Sync is not configured on the server yet (see the deployment notes).', 'error');
  else if (r.stopped === 'server') banner('The server is busy or unavailable. Your changes are safe on this device and will retry.');
  else if (r.conflicts) banner(`${r.conflicts} record${r.conflicts > 1 ? 's' : ''} changed on another device. Open Settings to choose which version to keep.`, 'error');
  else banner('');
  if (!quiet && !r.stopped) toast(`Synced. Sent ${r.sent}, received ${r.pulled}.`);
  render();
}

/* ---------- navigation ---------- */
function go(view) { S.view = view; if (view.name === 'case') S.tab = view.tab || 'overview'; render(); window.scrollTo(0, 0); }

/* ---------- reusable pieces ---------- */
function field(label, input, hint) { return h('div', { class: 'field' }, h('label', {}, label), input, hint ? h('div', { class: 'small faint' }, hint) : null); }
function riskTag(r) { return h('span', { class: `tag ${r}` }, r); }
function textInput(value, onchange, attrs = {}) { return h('input', { type: 'text', value: value || '', onchange: (e) => onchange(e.target.value), ...attrs }); }
function sensitiveWarning(text) {
  const found = detectSensitive(text);
  return found.length ? h('div', { class: 'callout warn small' }, 'This looks like it may contain a password, PIN or card/ID number. Do not store credentials in case notes. Ask the customer to enter them themselves, and remove this before saving.') : null;
}
function fileMeta(input) { return [...(input.files || [])].map((f) => ({ name: f.name, type: f.type, size: f.size })); }

/* ---------- views: cases ---------- */
function viewCases() {
  const list = searchCases(S.cases, S.filter.q, { status: S.filter.status, lib: S.lib });
  return h('div', {},
    h('div', { class: 'eyebrow' }, '// Case workbench'),
    h('h1', {}, 'Technical problem solver'),
    h('hr', { class: 'rule' }),
    h('p', { class: 'muted' }, 'Capture the symptom, record the environment, test, establish the fault, act, then verify. Every conclusion is backed by evidence you record here.'),
    h('div', { class: 'row between', style: 'margin:1rem 0' },
      h('button', { class: 'btn primary', onclick: () => go({ name: 'new' }) }, '+ New case'),
      h('div', { class: 'row', style: 'flex:1;min-width:220px;justify-content:flex-end' },
        h('input', { type: 'search', placeholder: 'Search cases, devices, evidence', value: S.filter.q, 'aria-label': 'Search cases', style: 'max-width:340px', oninput: (e) => { S.filter.q = e.target.value; renderList(); } }),
        h('select', { 'aria-label': 'Status filter', style: 'width:auto', onchange: (e) => { S.filter.status = e.target.value; render(); } },
          ['all', 'open', 'closed'].map((s) => h('option', { value: s, selected: S.filter.status === s }, s[0].toUpperCase() + s.slice(1)))))),
    h('div', { id: 'case-list' }, caseListNodes(list)));
}
function caseListNodes(list) {
  if (!list.length) {
    return h('div', { class: 'empty' }, S.cases.length ? 'No cases match your search.' : 'No cases yet. Start one when a client reports a problem. Cases are stored on this device and work offline.');
  }
  return list.map((c) => {
    const tests = c.evidence.filter((e) => e.kind !== 'observation').length;
    return h('button', { class: 'case-item', onclick: () => go({ name: 'case', id: c.id }) },
      h('div', { class: 'row between' }, h('span', { class: 'case-ref' }, c.ref), h('span', { class: `tag ${c.status === 'closed' ? '' : 'purple'}` }, c.status)),
      h('div', { class: 'case-title' }, [c.device.type, c.device.make, c.device.model].filter(Boolean).join(' ') || 'Device not recorded', c.customerName ? ` - ${c.customerName}` : ''),
      h('div', { class: 'small muted' }, (c.reported.text || 'No description').slice(0, 120)),
      h('div', { class: 'small faint' }, `${tests} test${tests === 1 ? '' : 's'} recorded - updated ${fmtDateTime(c.updatedAt)}`));
  });
}
function renderList() { const box = $('#case-list'); if (box) box.replaceChildren(...[caseListNodes(searchCases(S.cases, S.filter.q, { status: S.filter.status, lib: S.lib }))].flat()); }

/* ---------- views: new case ---------- */
function viewNew() {
  const draft = { symptoms: new Set() };
  const f = { customer: '', type: '', make: '', model: '', os: '', urgency: 'normal', text: '' };
  const warn = h('div');
  const suggest = h('div');
  const chipBox = h('div', { class: 'chips' });
  function paintSuggest() {
    const s = suggestPaths(S.lib, [...draft.symptoms]);
    suggest.replaceChildren(s.length ? h('div', { class: 'callout' }, h('strong', {}, 'Suggested diagnostic paths: '), s.map((x) => getPath(S.lib, x.pathId)?.title).filter(Boolean).join(', '), h('div', { class: 'small muted' }, 'Based only on the symptoms you ticked. You choose which path to follow.')) : '');
  }
  S.lib.symptomTags.forEach((t) => {
    const b = h('button', { type: 'button', class: 'chip', 'aria-pressed': 'false', onclick: () => {
      if (draft.symptoms.has(t.id)) draft.symptoms.delete(t.id); else draft.symptoms.add(t.id);
      b.setAttribute('aria-pressed', draft.symptoms.has(t.id)); paintSuggest();
    } }, t.label);
    chipBox.append(b);
  });
  return h('div', {},
    h('div', { class: 'eyebrow' }, '// 01 Symptom - 02 Environment'),
    h('h1', {}, 'New case'), h('hr', { class: 'rule' }),
    h('form', { onsubmit: async (e) => {
      e.preventDefault();
      const c = createCase({ customerName: f.customer, urgency: f.urgency, device: { type: f.type, make: f.make, model: f.model, os: f.os }, symptoms: [...draft.symptoms], symptomText: f.text });
      const first = suggestPaths(S.lib, [...draft.symptoms])[0];
      const withPath = first ? addPath(c, first.pathId) : c;
      await persist(withPath);
      go({ name: 'case', id: withPath.id, tab: first ? 'diagnose' : 'overview' });
    } },
      h('div', { class: 'card' }, h('h2', {}, 'What is the client experiencing?'),
        field('Tick what was reported', chipBox, 'These are the customer\'s words, recorded as reported and not verified.'),
        suggest,
        field('Description in the client\'s words', h('textarea', { oninput: (e) => { f.text = e.target.value; warn.replaceChildren(sensitiveWarning(f.text) || ''); } }), 'Do not enter passwords, PINs or card/ID numbers.'), warn),
      h('div', { class: 'card' }, h('h2', {}, 'Environment'),
        h('div', { class: 'grid two' },
          field('Customer name (optional)', textInput('', (v) => { f.customer = v; })),
          field('Urgency', h('select', { onchange: (e) => { f.urgency = e.target.value; } }, URGENCY.map((u) => h('option', { value: u.value, selected: u.value === 'normal' }, u.label)))),
          field('Device type', h('select', { onchange: (e) => { f.type = e.target.value; } }, h('option', { value: '' }, 'Select...'), DEVICE_TYPES.map((t) => h('option', { value: t }, t)))),
          field('Operating system / firmware', textInput('', (v) => { f.os = v; }, { placeholder: 'e.g. Windows 11 23H2' })),
          field('Make', textInput('', (v) => { f.make = v; })),
          field('Model', textInput('', (v) => { f.model = v; })))),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, 'Open case'), h('button', { class: 'btn', type: 'button', onclick: () => go({ name: 'cases' }) }, 'Cancel'))));
}

/* ---------- views: case ---------- */
function viewCase() {
  const c = currentCase();
  if (!c) return h('div', { class: 'empty' }, 'Case not found.', h('div', {}, h('button', { class: 'btn', onclick: () => go({ name: 'cases' }) }, 'Back to cases')));
  const tabs = [['overview', 'Overview'], ['diagnose', 'Diagnose'], ['evidence', 'Evidence'], ['conclude', 'Conclusion'], ['report', 'Report']];
  const conflict = (S.syncInfo?.conflicts || []).find((x) => x.id === c.id);
  return h('div', {},
    h('div', { class: 'row between' }, h('div', {}, h('div', { class: 'eyebrow' }, c.ref), h('h1', {}, [c.device.type, c.device.make, c.device.model].filter(Boolean).join(' ') || 'Case')),
      h('div', { class: 'row' }, h('span', { class: `tag ${c.status === 'closed' ? '' : 'purple'}` }, c.status), h('button', { class: 'btn small', onclick: () => go({ name: 'cases' }) }, 'All cases'))),
    conflict ? h('div', { class: 'callout bad' }, 'This case was changed on another device. ', h('button', { class: 'btn small', onclick: () => go({ name: 'settings' }) }, 'Resolve in Settings')) : null,
    h('div', { class: 'tabs', role: 'tablist' }, tabs.map(([id, label]) => h('button', { class: 'tab', role: 'tab', 'aria-selected': S.tab === id, onclick: () => { S.tab = id; render(); } }, label))),
    S.tab === 'overview' ? tabOverview(c) : S.tab === 'diagnose' ? tabDiagnose(c) : S.tab === 'evidence' ? tabEvidence(c) : S.tab === 'conclude' ? tabConclude(c) : tabReport(c));
}

function tabOverview(c) {
  const stages = stageStatus(c);
  const edit = (patch, ev) => mutate((x) => updateCase(x, patch, undefined, ev), false);
  const warn = h('div');
  return h('div', {},
    h('div', { class: 'stages' }, stages.map((s, i) => h('div', { class: `stage ${s.status}`, title: s.question }, h('div', { class: 'n' }, `0${i + 1}`), h('div', { class: 't' }, s.label)))),
    h('div', { class: 'small muted' }, 'Pixel Diagnostic Engine™ stages fill in as you record real information. Nothing is ticked automatically.'),
    h('div', { class: 'card', style: 'margin-top:1rem' }, h('h2', {}, 'Reported by the client (not verified)'),
      h('div', { class: 'chips', style: 'margin-bottom:.6rem' }, S.lib.symptomTags.map((t) => h('button', { type: 'button', class: 'chip', 'aria-pressed': c.reported.symptoms.includes(t.id), onclick: () => edit({ reported: { symptoms: c.reported.symptoms.includes(t.id) ? c.reported.symptoms.filter((x) => x !== t.id) : [...c.reported.symptoms, t.id] } }).then(render) }, t.label))),
      field('Description', h('textarea', { onchange: (e) => edit({ reported: { text: e.target.value } }), oninput: (e) => warn.replaceChildren(sensitiveWarning(e.target.value) || '') }, c.reported.text)), warn),
    h('div', { class: 'card' }, h('h2', {}, 'Environment'),
      h('div', { class: 'grid two' },
        field('Customer', textInput(c.customerName, (v) => edit({ customerName: v.trim() }))),
        field('Urgency', h('select', { onchange: (e) => edit({ urgency: e.target.value }) }, URGENCY.map((u) => h('option', { value: u.value, selected: u.value === c.urgency }, u.label)))),
        field('Device type', h('select', { onchange: (e) => edit({ device: { type: e.target.value } }) }, h('option', { value: '' }, 'Select...'), DEVICE_TYPES.map((t) => h('option', { value: t, selected: t === c.device.type }, t)))),
        field('Operating system / firmware', textInput(c.device.os, (v) => edit({ device: { os: v.trim() } }))),
        field('Make', textInput(c.device.make, (v) => edit({ device: { make: v.trim() } }))),
        field('Model', textInput(c.device.model, (v) => edit({ device: { model: v.trim() } }))))),
    h('div', { class: 'card' }, h('h2', {}, 'Case history'),
      h('ul', { class: 'step-list' }, [...c.events].reverse().slice(0, 25).map((e) => h('li', {}, h('span', { class: 'dot' }), h('div', {}, e.text, h('div', { class: 'small faint' }, fmtDateTime(e.at))))))),
    h('div', { class: 'row' },
      c.status === 'open'
        ? h('button', { class: 'btn', onclick: async () => { if (await confirmDialog({ title: 'Close this case?', body: 'You can reopen it later. Record verification first if you have not.', confirmText: 'Close case' })) mutate((x) => closeCase(x)); } }, 'Close case')
        : h('button', { class: 'btn', onclick: () => mutate((x) => reopenCase(x)) }, 'Reopen case'),
      h('button', { class: 'btn danger', onclick: async () => {
        if (!await confirmDialog({ title: 'Delete this case?', body: 'This removes the case from this device and, once synced, from your other devices. Export it first if you need a copy.', confirmText: 'Delete case', danger: true })) return;
        await S.sync.removeLocal('case', c.id); S.cases = S.cases.filter((x) => x.id !== c.id); scheduleSync(); toast('Case deleted'); go({ name: 'cases' });
      } }, 'Delete case')));
}

/* ---- diagnose ---- */
function tabDiagnose(c) {
  const used = c.activePaths;
  const available = S.lib.paths.filter((p) => !used.includes(p.id));
  const sugg = suggestPaths(S.lib, c.reported.symptoms).filter((s) => !used.includes(s.pathId));
  return h('div', {},
    used.length === 0 ? h('div', { class: 'callout' }, 'Choose a diagnostic path to start testing.', sugg.length ? h('div', { class: 'small muted' }, 'Suggested from the reported symptoms: ' + sugg.map((s) => getPath(S.lib, s.pathId).title).join(', ')) : null) : null,
    used.map((pid) => pathPanel(c, pid)),
    h('div', { class: 'card flat' }, h('h3', {}, 'Add a diagnostic path'),
      h('div', { class: 'chips' }, available.map((p) => h('button', { class: 'chip', title: p.summary, onclick: () => mutate((x) => addPath(x, p.id)) }, p.title))),
      available.length === 0 ? h('div', { class: 'small muted' }, 'All paths are already in this case.') : null));
}

function pathPanel(c, pid) {
  const path = getPath(S.lib, pid);
  if (!path) return h('div', { class: 'callout bad' }, `Diagnostic path "${pid}" is not in this version of the library.`);
  const flow = walkPath(path, c.evidence);
  const ranking = rankCauses(path, c.evidence);
  const upgraded = c.evidence.some((e) => e.pathId === pid && e.pathVersion && e.pathVersion !== path.version);
  const body = h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('div', {}, h('div', { class: 'eyebrow' }, path.category), h('h2', {}, path.title)),
      h('button', { class: 'btn small', onclick: async () => { if (await confirmDialog({ title: 'Remove this path from the case?', body: 'Evidence already recorded stays in the case.', confirmText: 'Remove path' })) mutate((x) => removePath(x, pid)); } }, 'Remove path')),
    h('p', { class: 'small muted' }, `${path.summary} Library v${S.lib.library.version}, path v${path.version}, reviewed ${path.source.reviewed}.`),
    upgraded ? h('div', { class: 'callout warn small' }, 'Some evidence was recorded against an earlier version of this path. Results are still valid; check them against the current instructions.') : null,
    path.prerequisites?.length ? h('details', {}, h('summary', { class: 'small muted' }, 'Before you start'), h('ul', { class: 'small' }, path.prerequisites.map((p) => h('li', {}, p)))) : null,
    h('h3', { style: 'margin-top:1rem' }, 'Guided checks'),
    h('ul', { class: 'step-list' }, flow.steps.map((s) => h('li', { class: s.status }, h('span', { class: 'dot' }), h('div', {}, h('strong', {}, s.title), ' ', riskTag(s.risk), s.label ? h('div', { class: 'small muted' }, 'Recorded: ' + s.label) : h('div', { class: 'small' }, 'Next check'))))),
    flow.current ? checkForm(c, path, flow.current) : null,
    flow.finished ? h('div', { class: 'callout end' }, h('strong', {}, 'End of this branch. '), flow.endNote, flow.suggestPaths.map((sp) => { const p = getPath(S.lib, sp); return p && !c.activePaths.includes(sp) ? h('div', {}, h('button', { class: 'btn small', onclick: () => mutate((x) => addPath(x, sp)) }, `Add path: ${p.title}`)) : null; })) : null,
    h('h3', { style: 'margin-top:1rem' }, 'Possible causes (ranked from recorded evidence)'),
    h('p', { class: 'small muted' }, 'These are hypotheses ranked by a fixed rule set, not findings. A cause is only established when you record it in the Conclusion tab.'),
    ranking.map((r, i) => causeCard(r, i === 0 && r.score > 0)));
  return body;
}

function checkForm(c, path, check) {
  const key = `${path.id}/${check.id}`;
  const draft = (S.draftSteps[key] ||= { value: '', notes: '', confirmed: new Set(), unlocked: false });
  const needs = confirmationItems(check);
  const gate = needs.length > 0 && !draft.unlocked;
  const fileIn = h('input', { type: 'file', multiple: true, accept: 'image/*,.txt,.log,.pdf' });
  const warn = h('div');
  const wrap = h('div', { class: 'card flat', style: 'border-color:#3b2a66' });
  const options = optionsFor(check);
  if (gate) {
    const boxes = needs.map((t, i) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: draft.confirmed.has(i), onchange: (e) => { if (e.target.checked) draft.confirmed.add(i); else draft.confirmed.delete(i); go2.disabled = draft.confirmed.size !== needs.length; } }), t));
    const go2 = h('button', { class: 'btn purple', disabled: true, onclick: () => { draft.unlocked = true; mutate((x) => recordConfirmation(x, { pathId: path.id, checkId: check.id, risk: check.risk, items: needs }), false).then(render); } }, 'Confirm and show instructions');
    wrap.append(h('div', { class: 'row' }, h('h3', {}, check.title), riskTag(check.risk)),
      check.warnings?.length ? h('div', { class: 'callout warn' }, check.warnings.map((w) => h('div', {}, w))) : null,
      h('p', { class: 'small muted' }, 'This check can change system state. Tick every statement before the instructions are shown.'), ...boxes, go2);
    return wrap;
  }
  wrap.append(h('div', { class: 'row' }, h('h3', {}, check.title), riskTag(check.risk)),
    check.warnings?.length ? h('div', { class: 'callout warn' }, check.warnings.map((w) => h('div', {}, w))) : null,
    h('ol', { class: 'instr' }, check.instructions.map((i) => h('li', {}, i))),
    h('div', { class: 'small muted' }, h('strong', {}, 'Expected when healthy: '), check.expect),
    h('div', { class: 'options', role: 'radiogroup', 'aria-label': 'Observed result' }, options.map((o) => h('label', { class: 'option' }, h('input', { type: 'radio', name: `opt-${key}`, value: o.value, checked: draft.value === o.value, onchange: () => { draft.value = o.value; save.disabled = false; } }), o.label))),
    field('Notes (what you actually saw)', h('textarea', { oninput: (e) => { draft.notes = e.target.value; warn.replaceChildren(sensitiveWarning(draft.notes) || ''); } }, draft.notes)), warn,
    field('Attach screenshot or log (name and size only are stored)', fileIn));
  const save = h('button', { class: 'btn primary', disabled: !draft.value, onclick: () => {
    if (detectSensitive(draft.notes).length && !confirm('The notes may contain a password or card/ID number. Save anyway?')) return;
    const confirmed = needs.length ? needs : null;
    mutate((x) => recordCheck(x, S.lib, { pathId: path.id, checkId: check.id, value: draft.value, notes: draft.notes, attachments: fileMeta(fileIn), confirmed }));
    delete S.draftSteps[key];
  } }, 'Record result');
  wrap.append(save);
  return wrap;
}

function causeCard(r, top) {
  const pct = Math.round(Math.max(0, r.ratio) * 100);
  return h('div', { class: `cause ${top ? 'top' : ''}`, 'data-level': r.confidence.level },
    h('div', { class: 'row between' }, h('strong', { class: 'case-title' }, r.cause.title), h('span', { class: 'tag' }, r.confidence.label)),
    h('div', { class: 'bar', role: 'img', 'aria-label': `${pct}% of this cause's evidence recorded` }, h('span', { style: `width:${pct}%` })),
    r.tiedWithNext ? h('div', { class: 'small', style: 'color:var(--amber)' }, 'Tied with the next cause on the recorded evidence.') : null,
    r.supporting.length ? h('div', {}, h('div', { class: 'small muted' }, 'Supported by'), h('ul', {}, r.supporting.map((s) => h('li', {}, `${s.checkTitle}: ${s.valueLabel}`)))) : null,
    r.contradicting.length ? h('div', {}, h('div', { class: 'small muted' }, 'Evidence against'), h('ul', {}, r.contradicting.map((s) => h('li', {}, `${s.checkTitle}: ${s.valueLabel}`)))) : null,
    r.missing.length && r.score >= 0 ? h('div', { class: 'small muted' }, 'Not yet recorded: ' + r.missing.map((m) => m.title + (m.couldNotPerform ? ' (could not perform)' : '')).join('; ')) : null,
    r.distinguishing && r.score > 0 ? h('div', { class: 'small', style: 'color:var(--purple-soft)' }, 'Next best check: ' + r.distinguishing.title + '. ' + r.distinguishing.why) : null,
    top ? h('details', {}, h('summary', { class: 'small muted' }, 'Suggested actions if this is confirmed'), h('ul', { class: 'small' }, r.cause.actions.map((a) => h('li', {}, a)))) : null);
}

/* ---- evidence ---- */
function tabEvidence(c) {
  const ev = [...c.evidence].reverse();
  const m = { name: '', value: '', unit: '', notes: '' }; const o = { text: '' };
  const mf = h('input', { type: 'file', multiple: true, accept: 'image/*,.txt,.log,.pdf' });
  const of = h('input', { type: 'file', multiple: true, accept: 'image/*,.txt,.log,.pdf' });
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, `Evidence timeline (${c.evidence.length})`),
      ev.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Time', 'Test', 'Result', 'Notes', ''].map((t) => h('th', {}, t)))),
        h('tbody', {}, ev.map((e) => h('tr', {}, h('td', {}, fmtDateTime(e.at)), h('td', {}, e.testName, ' ', e.risk && e.risk !== 'safe' ? riskTag(e.risk) : null, h('div', { class: 'small faint' }, e.kind)),
          h('td', {}, e.valueLabel), h('td', {}, e.notes, (e.attachments || []).length ? h('div', { class: 'small faint' }, 'Attachments: ' + e.attachments.map((a) => `${a.name} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(', ') + ' - file contents are not stored') : null),
          h('td', {}, h('button', { class: 'btn small danger', 'aria-label': 'Remove entry', onclick: async () => { if (await confirmDialog({ title: 'Remove this evidence entry?', body: 'It will no longer count towards cause ranking.', confirmText: 'Remove', danger: true })) mutate((x) => removeEvidence(x, e.id)); } }, 'Remove'))))))) : h('div', { class: 'empty' }, 'Nothing recorded yet. Record results in the Diagnose tab, or add a measurement or observation below.')),
    h('div', { class: 'grid two' },
      h('form', { class: 'card', onsubmit: (e) => { e.preventDefault(); mutate((x) => recordMeasurement(x, { testName: m.name, value: m.value, unit: m.unit, notes: m.notes, attachments: fileMeta(mf) })); } },
        h('h2', {}, 'Add a measurement'),
        field('Test name', textInput('', (v) => { m.name = v; }, { placeholder: 'e.g. Ping to gateway' })),
        h('div', { class: 'grid two' }, field('Value', textInput('', (v) => { m.value = v; }, { placeholder: '12' })), field('Unit', textInput('', (v) => { m.unit = v; }, { placeholder: 'ms' }))),
        field('Notes', textInput('', (v) => { m.notes = v; })), field('Attachment (metadata only)', mf),
        h('button', { class: 'btn', type: 'submit' }, 'Add measurement')),
      h('form', { class: 'card', onsubmit: (e) => { e.preventDefault(); mutate((x) => recordObservation(x, { text: o.text, attachments: fileMeta(of) })); } },
        h('h2', {}, 'Add an observation'),
        field('What you saw or were told by the customer', h('textarea', { onchange: (e) => { o.text = e.target.value; } })),
        field('Attachment (metadata only)', of), h('button', { class: 'btn', type: 'submit' }, 'Add observation'))));
}

/* ---- conclusion ---- */
function causeOptions(c) {
  const out = [];
  for (const pid of c.activePaths) {
    const p = getPath(S.lib, pid); if (!p) continue;
    for (const r of rankCauses(p, c.evidence)) if (r.score > 0) out.push({ title: r.cause.title, path: p.title, label: r.confidence.label });
  }
  return out;
}
function tabConclude(c) {
  const edit = (patch, ev) => mutate((x) => updateCase(x, patch, undefined, ev), false);
  const opts = causeOptions(c);
  const aiHint = !S.token ? 'Add the access token in Settings to use AI assistance.' : null;
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, '04 Fault - what has been established'),
      h('p', { class: 'small muted' }, 'Write the cause you have actually established. If the evidence does not establish one, say so.'),
      opts.length ? h('div', { class: 'chips', style: 'margin-bottom:.6rem' }, opts.map((o) => h('button', { class: 'chip', title: o.label, onclick: () => edit({ conclusion: { cause: o.title, causeFrom: `${o.path} - ${o.label}` } }).then(render) }, `Use: ${o.title}`))) : null,
      field('Likely cause', h('textarea', { onchange: (e) => edit({ conclusion: { cause: e.target.value } }) }, c.conclusion.cause)),
      field('Outcome', h('select', { onchange: (e) => edit({ conclusion: { outcome: e.target.value } }) }, OUTCOMES.map((o) => h('option', { value: o.value, selected: o.value === c.conclusion.outcome }, o.label)))),
      field('Unresolved items', h('textarea', { onchange: (e) => edit({ conclusion: { unresolved: e.target.value } }) }, c.conclusion.unresolved)),
      field('Recommendations', h('textarea', { onchange: (e) => edit({ conclusion: { recommendations: e.target.value } }) }, c.conclusion.recommendations))),
    h('div', { class: 'card' }, h('h2', {}, '05 Action - what was done'),
      c.actions.length ? h('ul', { class: 'step-list' }, c.actions.map((a) => h('li', {}, h('span', { class: 'dot' }), h('div', { style: 'flex:1' }, a.text, h('div', { class: 'small faint' }, fmtDateTime(a.at))), h('button', { class: 'btn small danger', onclick: () => mutate((x) => removeAction(x, a.id)) }, 'Remove')))) : h('p', { class: 'muted small' }, 'No actions recorded.'),
      (() => { const t = h('input', { type: 'text', placeholder: 'e.g. Replaced AC adapter with matching 65 W unit', 'aria-label': 'New action' }); return h('div', { class: 'row' }, h('div', { style: 'flex:1;min-width:200px' }, t), h('button', { class: 'btn', onclick: () => { if (t.value.trim()) mutate((x) => addAction(x, t.value)); } }, 'Add action')); })()),
    h('div', { class: 'card' }, h('h2', {}, '06 Verification - does it work now?'),
      field('Result', h('select', { onchange: (e) => edit({ verification: { status: e.target.value, at: e.target.value ? new Date().toISOString() : null } }, 'Verification recorded').then(render) }, VERIFICATION.map((o) => h('option', { value: o.value, selected: o.value === c.verification.status }, o.label)))),
      field('How it was tested', h('textarea', { onchange: (e) => edit({ verification: { notes: e.target.value } }) }, c.verification.notes))),
    aiCard(c, aiHint));
}

function aiCard(c, hint) {
  const out = h('div');
  const paint = () => {
    out.replaceChildren();
    if (c.aiSummary) {
      out.append(h('div', { class: 'ai-box' }, c.aiSummary.text),
        h('div', { class: 'small faint' }, `AI-generated draft${c.aiSummary.model ? ` (${c.aiSummary.model})` : ''}, ${c.aiSummary.accepted ? 'accepted by technician and included in the report' : 'not yet accepted'}. Unverified.`),
        h('div', { class: 'row', style: 'margin-top:.5rem' },
          c.aiSummary.accepted ? h('button', { class: 'btn small', onclick: () => mutate((x) => updateCase(x, { aiSummary: { accepted: false } })) }, 'Remove from report') : h('button', { class: 'btn small primary', onclick: () => mutate((x) => updateCase(x, { aiSummary: { accepted: true } })) }, 'Accept into report'),
          h('button', { class: 'btn small danger', onclick: () => mutate((x) => updateCase(x, { aiSummary: null })) }, 'Discard')));
    }
  };
  paint();
  const ask = async (mode) => {
    if (S.aiBusy) return;
    S.aiBusy = true; render();
    try {
      const ctx = buildAIContext(c, S.lib, mode);
      const res = await api.request('POST', '/api/ai/assist', { context: ctx });
      if (res.status === 200) {
        if (mode === 'followups') { showDialog((close) => h('div', {}, h('h2', {}, 'Follow-up questions (AI draft, unverified)'), h('div', { class: 'ai-box' }, res.json.text), h('div', { class: 'row', style: 'margin-top:.8rem' }, h('button', { class: 'btn', onclick: close }, 'Close')))); }
        else { await persist(updateCase(c, { aiSummary: { text: res.json.text, mode, model: res.json.model, accepted: false, at: res.json.generatedAt } }, undefined, 'AI draft generated')); toast('AI draft ready. Review it before accepting.'); }
      } else {
        const e = res.json?.error || {};
        const msg = res.status === 401 ? 'The access token was not accepted.'
          : e.code === 'not-configured' ? `AI is not configured on the server${e.problems?.length ? `: ${e.problems.join('; ')}` : '.'}`
          : e.code === 'provider-no-credit' ? 'The AI account is out of credit on the server. Use Workers AI or top up the provider account.'
          : e.code === 'provider-model-not-found' ? 'The configured AI model does not exist at the provider. Check AI_MODEL.'
          : e.message || 'AI request failed.';
        toast(msg, 'error');
      }
    } catch (e) { toast(e && e.code === 'offline' ? 'You are offline. AI assistance needs a connection; the rest of the app still works.' : 'AI request failed.', 'error'); }
    S.aiBusy = false; render();
  };
  return h('div', { class: 'card' }, h('div', { class: 'eyebrow' }, 'Optional'), h('h2', {}, 'AI explanation assistant'),
    h('p', { class: 'small muted' }, 'Drafts wording from the evidence you recorded. It cannot add test results, and nothing is sent unless you press a button. Customer name and attachments are never sent; sensitive-looking text is redacted.'),
    hint ? h('div', { class: 'small', style: 'color:var(--amber)' }, hint) : null,
    h('div', { class: 'row' }, ['technician', 'customer', 'followups'].map((m) => h('button', { class: 'btn small', disabled: S.aiBusy || !S.token || !S.online, onclick: () => ask(m) }, S.aiBusy ? 'Working...' : m === 'technician' ? 'Explain for technician' : m === 'customer' ? 'Plain-language summary' : 'Follow-up questions'))),
    out);
}

/* ---- report ---- */
function tabReport(c) {
  const { html, fileName } = buildReport(c, S.lib);
  const frame = h('iframe', { title: 'Service report preview', sandbox: '', style: 'width:100%;height:70vh;border:1px solid var(--line-2);border-radius:10px;background:#fff' });
  frame.srcdoc = html;
  return h('div', {},
    h('div', { class: 'row', style: 'margin-bottom:.8rem' },
      h('button', { class: 'btn primary', onclick: () => download(fileName, html, 'text/html') }, 'Download report'),
      h('button', { class: 'btn', onclick: () => printHtml(html) }, 'Print / save as PDF'),
      h('button', { class: 'btn', onclick: () => download(`PPT-case-${c.ref}.json`, exportCases([c], [], { libraryVersion: S.lib.library.version }), 'application/json') }, 'Export case data')),
    h('p', { class: 'small muted' }, 'The report is built only from what is recorded in this case. Unrecorded sections say so. It contains no pricing.'),
    frame);
}
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function printHtml(html) {
  const f = h('iframe', { style: 'position:fixed;right:0;bottom:0;width:0;height:0;border:0', 'aria-hidden': 'true' });
  document.body.append(f); f.srcdoc = html;
  f.onload = () => { try { f.contentWindow.focus(); f.contentWindow.print(); } finally { setTimeout(() => f.remove(), 2000); } };
}

/* ---------- views: knowledge base ---------- */
function viewKB() {
  const state = { q: '' };
  const list = h('div');
  const paint = () => {
    const toks = state.q.toLowerCase().split(/\s+/).filter(Boolean);
    const items = S.kb.entries.filter((e) => toks.every((t) => (e.title + ' ' + e.tags.join(' ') + ' ' + e.body.join(' ')).toLowerCase().includes(t)));
    list.replaceChildren(...(items.length ? items.map(kbCard) : [h('div', { class: 'empty' }, 'No entries match.')]));
  };
  paint();
  return h('div', {}, h('div', { class: 'eyebrow' }, `// Knowledge base v${S.kb.version}`), h('h1', {}, 'Knowledge'), h('hr', { class: 'rule' }),
    h('p', { class: 'muted small' }, 'Reference notes. Vendor entries are PixelProTech summaries of publicly documented practice: verify against the vendor\'s current documentation. Commands are shown for you to run yourself; this app never runs commands.'),
    h('input', { type: 'search', placeholder: 'Search the knowledge base', 'aria-label': 'Search knowledge base', oninput: (e) => { state.q = e.target.value; paint(); }, style: 'margin-bottom:.8rem' }), list);
}
function kbCard(e) {
  return h('details', { class: 'card' }, h('summary', {}, h('strong', { class: 'case-title' }, e.title), ' ', h('span', { class: 'tag purple' }, e.kind === 'vendor' ? `Vendor: ${e.vendor}` : 'PixelProTech practice')),
    h('div', { class: 'kb-body', style: 'margin-top:.6rem' }, e.body.map((p) => h('p', {}, p)),
      e.commands.length ? h('div', {}, e.commands.map((cm) => h('div', { style: 'margin:.4rem 0' }, h('code', {}, cm.cmd), ' ', riskTag(cm.risk), h('div', { class: 'small muted' }, cm.purpose)))) : null,
      h('div', { class: 'small faint' }, e.kind === 'vendor' ? 'Summarised by PixelProTech; not a substitute for vendor documentation.' : 'Authored by PixelProTech.')));
}

/* ---------- views: settings ---------- */
function viewSettings() {
  const info = S.syncInfo || { pending: 0, failed: 0, conflicts: [] };
  const tokenIn = h('input', { type: 'password', value: S.token, autocomplete: 'off', 'aria-label': 'Access token' });
  const rem = h('input', { type: 'checkbox', checked: S.remember });
  const importIn = h('input', { type: 'file', accept: 'application/json,.json' });
  return h('div', {},
    h('div', { class: 'eyebrow' }, '// Settings'), h('h1', {}, 'Settings'), h('hr', { class: 'rule' }),
    info.conflicts.length ? h('div', { class: 'card', style: 'border-color:#5a2430' }, h('h2', {}, 'Sync conflicts'), h('p', { class: 'small muted' }, 'These records changed on this device and on another. Nothing has been overwritten. Choose what to keep.'), info.conflicts.map(conflictRow)) : null,
    h('div', { class: 'card' }, h('h2', {}, 'Sync and AI access'),
      h('p', { class: 'small muted' }, 'Cases are always saved on this device first and work offline. To sync between devices or use AI assistance, enter the access token set on your deployment. The token is kept in this browser only. This is NOT your AI key: a Gemini, OpenAI or Anthropic key is never typed here. It is stored on the server as the AI_API_KEY secret (npx wrangler secret put AI_API_KEY).'),
      field('Access token', tokenIn), h('label', { class: 'check' }, rem, 'Remember on this device (stored in this browser)'),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: async () => { saveToken(tokenIn.value.trim(), rem.checked); await checkStatus(); await runSync(); render(); } }, 'Save and sync now'),
        h('button', { class: 'btn', onclick: () => { saveToken('', false); banner(''); S.status = null; updatePill(); toast('Token removed from this browser'); render(); } }, 'Remove token')),
      S.status ? h('div', { class: 'small', style: 'margin-top:.6rem' }, `Server: sync ${S.status.sync.configured ? 'configured' : 'not configured'}, AI ${S.status.ai.configured ? `configured (${S.status.ai.provider}${S.status.ai.model ? ` - ${S.status.ai.model}` : ''})` : `not configured${S.status.ai.missing?.length ? ` - missing ${S.status.ai.missing.join(', ')}` : ''}${S.status.ai.problems?.length ? ` - ${S.status.ai.problems.join('; ')}` : ''}`}${S.status.auth.authenticated ? '' : ', token not accepted'}.`) : null,
      // Which build is actually serving. A deploy that "succeeded" against a different copy shows up here.
      S.status?.build ? h('div', { class: 'small faint', style: 'margin-top:.3rem' }, `Live build ${String(S.status.build.id || S.status.build.tag || 'unknown').slice(0, 12)}${S.status.build.timestamp ? ` - ${fmtDateTime(S.status.build.timestamp)}` : ''}. Compare with the Version ID wrangler printed on deploy.`) : null,
      h('div', { class: 'small faint' }, `Queued changes: ${info.pending}${info.failed ? ` (${info.failed} rejected by server)` : ''}. Last sync: ${info.lastSync ? fmtDateTime(info.lastSync) : 'never'}.`)),
    h('div', { class: 'card' }, h('h2', {}, 'Backup and restore'),
      h('p', { class: 'small muted' }, 'Export every case on this device as a JSON file. Import adds cases and never overwrites an existing case with the same id.'),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: async () => download(`PPT-cases-${new Date().toISOString().slice(0, 10)}.json`, exportCases(await S.store.listRecords('case'), [], { libraryVersion: S.lib.library.version }), 'application/json') }, 'Export all cases'), importIn,
        h('button', { class: 'btn', onclick: () => importCases(importIn) }, 'Import file'))),
    h('div', { class: 'card' }, h('h2', {}, 'About'),
      h('p', { class: 'small' }, `Diagnostic library v${S.lib.library.version} (${S.lib.paths.length} paths). Knowledge base v${S.kb.version}. ${S.store.persistent ? 'Storage: this device (IndexedDB).' : 'Storage: temporary memory only - your browser blocked persistent storage, so export your cases before closing.'}`),
      h('p', { class: 'small muted' }, `${COMPANY.name} - Reg ${COMPANY.registration} - ${COMPANY.region}`),
      h('p', { class: 'small muted' }, `${COMPANY.website} - ${COMPANY.email} - ${COMPANY.phone}`),
      h('p', { class: 'small faint' }, `${COMPANY.method} is a documented engineering workflow used internally to structure field diagnostics. It is not a certified, automated or independently validated system. Cause rankings are decision support from the evidence you record, not findings.`)),
    h('div', { class: 'card' }, h('h2', {}, 'Privacy'),
      h('p', { class: 'small muted' }, 'Case data stays on this device unless you sync it to your own deployment. Attachments are recorded by name, type and size only; file contents are never stored or uploaded. AI requests send only the minimum case information, with customer name removed and sensitive-looking text redacted, and only when you press an AI button.'),
      h('button', { class: 'btn danger', onclick: async () => { if (await confirmDialog({ title: 'Erase all data on this device?', body: 'This deletes every case stored in this browser. Synced copies on the server are not touched. Export first if you need a backup.', confirmText: 'Erase everything', danger: true })) { await S.store.clearAll(); S.cases = []; await refreshStatus(); toast('Local data erased'); go({ name: 'cases' }); } } }, 'Erase local data')));
}
async function checkStatus() {
  if (!S.token || !S.online) return;
  try { const r = await fetch(apiUrl('/api/status'), { headers: { authorization: `Bearer ${S.token}` } }); if (r.ok) S.status = await r.json(); } catch { /* offline */ }
}
function conflictRow(cf) {
  const local = S.cases.find((x) => x.id === cf.id);
  const resolve = async (choice) => { await S.sync.resolve(cf.kind, cf.id, choice); await reloadCases(); await refreshStatus(); scheduleSync(); toast('Conflict resolved'); render(); };
  return h('div', { class: 'cause' }, h('strong', { class: 'case-title' }, local ? local.ref : cf.id),
    h('div', { class: 'small muted' }, cf.deleted ? 'It was deleted on another device.' : `Server revision ${cf.serverRev}, updated ${cf.serverRecord ? fmtDateTime(cf.serverRecord.updatedAt) : 'unknown'}. Your copy was updated ${local ? fmtDateTime(local.updatedAt) : 'unknown'}.`),
    h('div', { class: 'row', style: 'margin-top:.5rem' },
      h('button', { class: 'btn small primary', onclick: () => resolve('mine') }, 'Keep mine'),
      h('button', { class: 'btn small', onclick: () => resolve('server') }, cf.deleted ? 'Accept deletion' : 'Take server copy'),
      h('button', { class: 'btn small', onclick: () => resolve('both') }, 'Keep both')));
}
async function importCases(input) {
  const file = input.files && input.files[0];
  if (!file) { toast('Choose a file first', 'error'); return; }
  if (file.size > 20 * 1024 * 1024) { toast('That file is too large.', 'error'); return; }
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('That file is not valid JSON.', 'error'); return; }
  if (!data || data.format !== 'pixelprotech-diagnostic-export' || !Array.isArray(data.cases)) { toast('That is not a PixelProTech export file.', 'error'); return; }
  let added = 0; let skipped = 0;
  for (const c of data.cases) {
    if (validateCase(c).length) { skipped++; continue; }
    if (await S.store.getRecord('case', c.id)) { skipped++; continue; }
    await persist({ ...c, rev: 0 }); added++;
  }
  toast(`Imported ${added} case${added === 1 ? '' : 's'}${skipped ? `, skipped ${skipped}` : ''}.`);
  render();
}

/* ---------- render ---------- */
function render() {
  const main = $('#main');
  for (const b of document.querySelectorAll('.nav-btn')) {
    const active = (S.view.name === 'settings' && b.dataset.nav === 'settings') || (S.view.name === 'kb' && b.dataset.nav === 'kb') || (['cases', 'new', 'case'].includes(S.view.name) && b.dataset.nav === 'cases');
    if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  const view = S.view.name === 'new' ? viewNew() : S.view.name === 'case' ? viewCase() : S.view.name === 'kb' ? viewKB() : S.view.name === 'settings' ? viewSettings() : viewCases();
  main.replaceChildren(view);
  updatePill();
}

/* ---------- boot ---------- */
async function loadJson(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.json();
}
async function boot() {
  loadToken();
  for (const b of document.querySelectorAll('.nav-btn')) b.addEventListener('click', () => go({ name: b.dataset.nav }));
  $('#sync-pill').addEventListener('click', () => (S.syncInfo?.conflicts.length ? go({ name: 'settings' }) : runSync()));
  try {
    [S.lib, S.kb] = await Promise.all([loadJson('rules.json'), loadJson('kb.json')]);
  } catch {
    $('#main').replaceChildren(h('div', { class: 'callout bad' }, 'The diagnostic library could not be loaded. Check your connection and reload. If you have used the app before, reopen it once while online so it can cache itself for offline use.'));
    return;
  }
  const v = validateLibrary(S.lib);
  if (!v.ok) { $('#main').replaceChildren(h('div', { class: 'callout bad' }, 'The diagnostic library failed validation and was not loaded.', h('pre', { class: 'small' }, v.errors.slice(0, 5).join('\n')))); return; }
  S.store = await openStore();
  S.sync = createSync({ store: S.store, api });
  S.sync.onChange(() => { refreshStatus(); });
  if (!S.store.persistent) banner('This browser blocked persistent storage. Cases are kept in memory only and will be lost when you close the tab. Export them from Settings.', 'error');
  await reloadCases();
  await refreshStatus();
  window.addEventListener('online', () => { S.online = true; updatePill(); runSync(true); });
  window.addEventListener('offline', () => { S.online = false; updatePill(); });
  render();
  // Static hosting on a subpath (GitHub Pages /repo-name/) with no declared API base cannot reach the Worker:
  // requests would go to the hosting domain's root. Say so once, plainly, instead of showing sync failures that
  // look like server faults.
  const pageDir = new URL('.', location.href).pathname;
  if (!API_BASE && location.protocol.startsWith('http') && pageDir !== '/') {
    banner('Static copy: sync and AI are unavailable because no API address is configured for this subfolder. Cases still work on this device.', 'info');
  }
  if (S.token) { checkStatus(); runSync(true); }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('service-worker.js').catch(() => { /* offline support unavailable */ });
  }
}
boot();
