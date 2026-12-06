// report.js - builds the printable service report from what is recorded in a case. Pure function.
// Only recorded information is included. No costs, parts, labour or repairs are ever invented.

import { getPath } from './engine.js';

export const COMPANY = {
  name: 'PixelProTech Solutions (Pty) Ltd',
  registration: '2026/622131/07',
  website: 'pixelprotechsolutions.co.za',
  email: 'pixelprotechsolutions@proton.me',
  phone: '065 197 1461',
  region: 'Johannesburg • Pretoria • Centurion • Gauteng',
  tagline: 'Field IT Engineering & Digital Systems',
  method: 'Pixel Diagnostic Engine™'
};

export const BRAND = {
  bg: '#07070a',
  card: '#0d0d10',
  line: '#1c1c26',
  text: '#f1eefa',
  body: '#9a90b8',
  muted: '#524b6a',
  mint: '#00d4aa',
  purple: '#7b2fff',
  amber: '#d8b96a'
};

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const TZ = 'Africa/Johannesburg';

export function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'short', timeZone: TZ }).format(d);
}

export function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-ZA', { dateStyle: 'long', timeZone: TZ }).format(d);
}

const OUTCOME_LABEL = {
  resolved: 'Resolved',
  'partially-resolved': 'Partially resolved',
  unresolved: 'Unresolved',
  referred: 'Referred / escalated'
};
const VERIFY_LABEL = {
  passed: 'Passed - the system was tested and operates correctly',
  failed: 'Failed - the problem remains',
  'not-tested': 'Not tested'
};
const URGENCY_LABEL = { low: 'Low', normal: 'Normal', high: 'High', critical: 'Critical' };

function para(text) {
  return String(text || '').split(/\n{2,}/).map((p) => `<p>${esc(p).replaceAll('\n', '<br>')}</p>`).join('');
}

function section(title, inner) {
  return `<section><h2>${esc(title)}</h2>${inner}</section>`;
}

const none = (text = 'None recorded.') => `<p class="none">${esc(text)}</p>`;

export function reportFileName(c) {
  return `PPT-service-report-${String(c.ref).replace(/[^A-Za-z0-9_-]/g, '')}.html`;
}

export function buildReport(c, lib, { now = new Date().toISOString() } = {}) {
  const symptomLabels = (c.reported.symptoms || []).map((id) => {
    const t = (lib.symptomTags || []).find((x) => x.id === id);
    return t ? t.label : id;
  });
  const checks = c.evidence.filter((e) => e.kind === 'check' || e.kind === 'measurement');
  const observations = c.evidence.filter((e) => e.kind === 'observation');
  const risky = c.confirmations || [];
  const pathLines = (c.activePaths || []).map((pid) => {
    const p = getPath(lib, pid);
    return p ? `${p.title} (v${p.version}, reviewed ${p.source.reviewed})` : pid;
  });

  const deviceRows = [
    ['Device type', c.device.type], ['Make', c.device.make], ['Model', c.device.model], ['Operating system', c.device.os]
  ].filter(([, v]) => v);

  const reported = (symptomLabels.length || c.reported.text)
    ? `${symptomLabels.length ? `<ul>${symptomLabels.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}${c.reported.text ? para(c.reported.text) : ''}`
    : none('No reported symptoms recorded.');

  const checksTable = checks.length
    ? `<table><thead><tr><th>Time</th><th>Test</th><th>Result</th><th>Notes</th></tr></thead><tbody>${checks.map((e) => `
      <tr><td class="nowrap">${esc(fmtDateTime(e.at))}</td><td>${esc(e.testName)}${e.risk && e.risk !== 'safe' ? ` <span class="risk risk-${esc(e.risk)}">${esc(e.risk)}</span>` : ''}</td><td>${esc(e.valueLabel)}</td><td>${esc(e.notes)}${(e.attachments || []).length ? `<div class="att">Attachment metadata: ${e.attachments.map((a) => esc(a.name)).join(', ')} (file contents not stored)</div>` : ''}</td></tr>`).join('')}</tbody></table>`
    : none('No checks or measurements recorded.');

  const obsList = observations.length
    ? `<ul>${observations.map((e) => `<li><span class="when">${esc(fmtDateTime(e.at))}</span> ${esc(e.notes)}</li>`).join('')}</ul>`
    : none('No observations recorded.');

  const cause = c.conclusion.cause
    ? `${para(c.conclusion.cause)}<p class="src">Recorded by the technician${c.conclusion.causeFrom ? ` (based on: ${esc(c.conclusion.causeFrom)})` : ''}.</p>`
    : none('No likely cause has been recorded yet.');

  const actions = c.actions.length
    ? `<ol>${c.actions.map((a) => `<li><span class="when">${esc(fmtDateTime(a.at))}</span> ${esc(a.text)}</li>`).join('')}</ol>`
    : none('No actions recorded.');

  const riskLog = risky.length
    ? `<ul>${risky.map((r) => `<li><span class="when">${esc(fmtDateTime(r.at))}</span> ${esc(r.risk)} procedure confirmed: ${esc(r.checkId)}</li>`).join('')}</ul>`
    : none('No caution or disruptive procedures were recorded.');

  const verification = c.verification.status
    ? `<p><strong>${esc(VERIFY_LABEL[c.verification.status] || c.verification.status)}</strong>${c.verification.at ? ` <span class="when">${esc(fmtDateTime(c.verification.at))}</span>` : ''}</p>${c.verification.notes ? para(c.verification.notes) : ''}`
    : none('Verification has not been recorded.');

  const outcome = c.conclusion.outcome
    ? `<p><strong>${esc(OUTCOME_LABEL[c.conclusion.outcome] || c.conclusion.outcome)}</strong></p>`
    : none('Outcome has not been recorded.');

  const unresolved = c.conclusion.unresolved ? para(c.conclusion.unresolved) : none('No unresolved items recorded.');
  const recommendations = c.conclusion.recommendations ? para(c.conclusion.recommendations) : none('No recommendations recorded.');

  const ai = c.aiSummary && c.aiSummary.accepted
    ? section('AI-assisted summary (reviewed by the technician)', `${para(c.aiSummary.text)}<p class="src">Drafted with an AI model from the recorded case information${c.aiSummary.model ? ` (${esc(c.aiSummary.model)})` : ''} and accepted by the technician. It is a summary, not additional evidence.</p>`)
    : '';

  const customerLine = c.customerName ? `<div><dt>Customer</dt><dd>${esc(c.customerName)}</dd></div>` : '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Service report ${esc(c.ref)}</title>
<style>
@page { size: A4; margin: 16mm 14mm; }
* { box-sizing: border-box; }
body { margin: 0; font: 11pt/1.45 "Helvetica Neue", Arial, sans-serif; color: #15141c; background: #fff; }
.wrap { max-width: 800px; margin: 0 auto; padding: 24px; }
header.top { border-bottom: 3px solid ${BRAND.mint}; padding-bottom: 12px; margin-bottom: 18px; display: flex; justify-content: space-between; gap: 16px; align-items: flex-end; flex-wrap: wrap; }
.brand .name { font-weight: 800; font-size: 17pt; letter-spacing: .02em; text-transform: uppercase; }
.brand .tag { font: 8.5pt "SFMono-Regular", Consolas, "Courier New", monospace; letter-spacing: .14em; text-transform: uppercase; color: #007a62; margin-top: 2px; }
.ref { text-align: right; font: 9pt "SFMono-Regular", Consolas, "Courier New", monospace; color: #44405a; }
.ref strong { display: block; font-size: 13pt; color: #15141c; letter-spacing: .04em; }
h1 { font-size: 15pt; margin: 0 0 12px; text-transform: uppercase; letter-spacing: .05em; }
h2 { font: 700 9.5pt "SFMono-Regular", Consolas, "Courier New", monospace; letter-spacing: .14em; text-transform: uppercase; color: #5a1fd1; margin: 0 0 6px; border-bottom: 1px solid #d9d6e6; padding-bottom: 3px; }
section { margin: 0 0 14px; break-inside: avoid; }
dl.meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 6px 16px; margin: 0 0 16px; }
dl.meta div { border-left: 3px solid ${BRAND.mint}; padding-left: 8px; }
dt { font: 8pt "SFMono-Regular", Consolas, monospace; letter-spacing: .12em; text-transform: uppercase; color: #6a6580; }
dd { margin: 0; font-weight: 600; }
p { margin: 0 0 6px; }
ul, ol { margin: 0 0 6px; padding-left: 20px; }
table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
th { text-align: left; font: 700 8pt "SFMono-Regular", Consolas, monospace; letter-spacing: .1em; text-transform: uppercase; background: #f1eefa; padding: 5px 6px; border: 1px solid #d9d6e6; }
td { padding: 5px 6px; border: 1px solid #d9d6e6; vertical-align: top; }
tr { break-inside: avoid; }
.nowrap { white-space: nowrap; }
.none { color: #6a6580; font-style: italic; }
.when { font: 8.5pt "SFMono-Regular", Consolas, monospace; color: #6a6580; margin-right: 4px; }
.src, .att { font-size: 8.5pt; color: #6a6580; }
.risk { font: 700 7.5pt "SFMono-Regular", Consolas, monospace; text-transform: uppercase; letter-spacing: .08em; padding: 1px 5px; border-radius: 3px; border: 1px solid #b08a1f; color: #6d5410; background: #fbf3d9; }
.risk-disruptive { border-color: #a31d3a; color: #7d1229; background: #fbe4e9; }
footer { margin-top: 22px; padding-top: 10px; border-top: 1px solid #d9d6e6; font-size: 8.5pt; color: #5a5570; }
footer .co { font-weight: 700; color: #15141c; }
</style>
</head>
<body>
<div class="wrap">
<header class="top">
  <div class="brand"><div class="name">${esc(COMPANY.name.replace(' (Pty) Ltd', ''))}</div><div class="tag">${esc(COMPANY.tagline)}</div></div>
  <div class="ref"><strong>${esc(c.ref)}</strong>Service report<br>Generated ${esc(fmtDateTime(now))}</div>
</header>
<h1>Service report</h1>
<dl class="meta">
  ${customerLine}
  <div><dt>Case status</dt><dd>${esc(c.status === 'closed' ? 'Closed' : 'Open')}</dd></div>
  <div><dt>Opened</dt><dd>${esc(fmtDateTime(c.createdAt))}</dd></div>
  ${c.closedAt ? `<div><dt>Closed</dt><dd>${esc(fmtDateTime(c.closedAt))}</dd></div>` : ''}
  <div><dt>Urgency</dt><dd>${esc(URGENCY_LABEL[c.urgency] || c.urgency)}</dd></div>
  ${deviceRows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}
</dl>
${section('Reported issue (as described by the customer, not verified)', reported)}
${section('Diagnostic paths used', pathLines.length ? `<ul>${pathLines.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : none('No diagnostic path was used.'))}
${section('Checks performed and results', checksTable)}
${section('Technician observations', obsList)}
${section('Likely cause', cause)}
${section('Actions taken', actions)}
${section('Caution and disruptive procedures confirmed', riskLog)}
${section('Verification', verification)}
${section('Outcome', outcome)}
${section('Unresolved items', unresolved)}
${section('Recommendations', recommendations)}
${ai}
<footer>
  <div class="co">${esc(COMPANY.name)} · Reg ${esc(COMPANY.registration)}</div>
  <div>${esc(COMPANY.region)} · ${esc(COMPANY.website)} · ${esc(COMPANY.email)} · ${esc(COMPANY.phone)}</div>
  <div>Prepared only from information recorded in case ${esc(c.ref)}. This report does not include parts, labour or pricing. Structured with the ${esc(COMPANY.method)} workflow: a documented engineering method used to organise field diagnostics, not a certified, automated or independently validated system.</div>
</footer>
</div>
</body>
</html>`;
  return { html, fileName: reportFileName(c) };
}
