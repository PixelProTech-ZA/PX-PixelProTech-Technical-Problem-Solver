// engine.js - deterministic diagnostic engine (runs in the browser and in Node).
// No DOM, no network, no randomness. Same evidence always gives the same ranking.

export const ENGINE_VERSION = '1.0.0';
export const RISK_LEVELS = ['safe', 'caution', 'disruptive'];
export const UNABLE = 'unable';
export const UNABLE_LABEL = 'Could not perform / not applicable';

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/* ---------- library validation ---------- */

export function validateLibrary(lib) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!lib || typeof lib !== 'object') return { ok: false, errors: ['Library is not an object'] };
  if (lib.schemaVersion !== 1) err('schemaVersion must be 1');
  if (!lib.library || typeof lib.library.version !== 'string') err('library.version is required');
  if (!Array.isArray(lib.paths) || lib.paths.length === 0) {
    err('paths must be a non-empty array');
    return { ok: false, errors };
  }
  const pathIds = new Set();
  for (const p of lib.paths) {
    const where = `path ${p && p.id}`;
    if (!p || !ID_RE.test(p.id || '')) { err(`${where}: invalid id`); continue; }
    if (pathIds.has(p.id)) err(`${where}: duplicate path id`);
    pathIds.add(p.id);
  }
  for (const p of lib.paths) {
    if (!p || !p.id) continue;
    const where = `path ${p.id}`;
    if (!/^\d+\.\d+\.\d+$/.test(p.version || '')) err(`${where}: version must be x.y.z`);
    if (!p.title) err(`${where}: title required`);
    if (!p.source || !p.source.type || !p.source.reviewed) err(`${where}: source.type and source.reviewed required`);
    if (!Array.isArray(p.checks) || p.checks.length === 0) { err(`${where}: checks required`); continue; }
    const checkMap = new Map();
    for (const c of p.checks) {
      const cw = `${where} check ${c && c.id}`;
      if (!c || !ID_RE.test(c.id || '')) { err(`${cw}: invalid id`); continue; }
      if (checkMap.has(c.id)) err(`${cw}: duplicate check id`);
      checkMap.set(c.id, c);
    }
    if (!checkMap.has(p.start)) err(`${where}: start check '${p.start}' does not exist`);
    for (const c of p.checks) {
      if (!c || !c.id) continue;
      const cw = `${where} check ${c.id}`;
      if (!c.title) err(`${cw}: title required`);
      if (!RISK_LEVELS.includes(c.risk)) err(`${cw}: risk must be one of ${RISK_LEVELS.join(', ')}`);
      if (!Array.isArray(c.instructions) || c.instructions.length === 0) err(`${cw}: instructions required`);
      if (!c.expect) err(`${cw}: expect required`);
      if (c.risk !== 'safe' && (!Array.isArray(c.confirm) || c.confirm.length === 0)) {
        err(`${cw}: non-safe checks need at least one confirm statement`);
      }
      if (c.risk === 'disruptive' && (!Array.isArray(c.warnings) || c.warnings.length === 0)) {
        err(`${cw}: disruptive checks need a warning`);
      }
      if (!Array.isArray(c.options) || c.options.length < 2) { err(`${cw}: at least two options required`); continue; }
      const seen = new Set();
      for (const o of c.options) {
        if (!o.value || !o.label) err(`${cw}: option needs value and label`);
        if (o.value === UNABLE) err(`${cw}: option value '${UNABLE}' is reserved`);
        if (seen.has(o.value)) err(`${cw}: duplicate option value '${o.value}'`);
        seen.add(o.value);
        if (o.next === undefined) err(`${cw}: option '${o.value}' needs next (a check id or null)`);
        if (o.next && !checkMap.has(o.next)) err(`${cw}: option '${o.value}' points at unknown check '${o.next}'`);
        if (o.next === null && !o.endNote) err(`${cw}: option '${o.value}' ends the path and needs endNote`);
        if (o.suggestPath && !pathIds.has(o.suggestPath)) err(`${cw}: suggestPath '${o.suggestPath}' unknown`);
      }
      if (c.unableNext && !checkMap.has(c.unableNext)) err(`${cw}: unableNext unknown`);
    }
    // reachability and cycles
    if (checkMap.has(p.start)) {
      const reach = new Set();
      const stack = [p.start];
      while (stack.length) {
        const id = stack.pop();
        if (reach.has(id)) continue;
        reach.add(id);
        const c = checkMap.get(id);
        if (!c || !Array.isArray(c.options)) continue;
        for (const o of c.options) if (o.next) stack.push(o.next);
        if (c.unableNext) stack.push(c.unableNext);
      }
      for (const id of checkMap.keys()) if (!reach.has(id)) err(`${where}: check '${id}' is unreachable from start`);
      const state = new Map();
      const dfs = (id) => {
        if (state.get(id) === 1) return true;
        if (state.get(id) === 2) return false;
        state.set(id, 1);
        const c = checkMap.get(id);
        const nexts = [];
        if (c && Array.isArray(c.options)) for (const o of c.options) if (o.next) nexts.push(o.next);
        if (c && c.unableNext) nexts.push(c.unableNext);
        for (const n of nexts) if (dfs(n)) return true;
        state.set(id, 2);
        return false;
      };
      if (dfs(p.start)) err(`${where}: decision graph contains a cycle`);
    }
    // causes
    if (!Array.isArray(p.causes) || p.causes.length === 0) { err(`${where}: causes required`); continue; }
    const causeIds = new Set();
    for (const cause of p.causes) {
      const cw = `${where} cause ${cause && cause.id}`;
      if (!cause || !ID_RE.test(cause.id || '')) { err(`${cw}: invalid id`); continue; }
      if (causeIds.has(cause.id)) err(`${cw}: duplicate cause id`);
      causeIds.add(cause.id);
      if (!cause.title || !cause.explanation) err(`${cw}: title and explanation required`);
      if (!Array.isArray(cause.actions) || cause.actions.length === 0) err(`${cw}: actions required`);
      if (!Array.isArray(cause.signals) || cause.signals.length === 0) { err(`${cw}: signals required`); continue; }
      if (!cause.signals.some((s) => s.weight > 0)) err(`${cw}: needs at least one positive signal`);
      for (const s of cause.signals) {
        const chk = checkMap.get(s.check);
        if (!chk) { err(`${cw}: signal references unknown check '${s.check}'`); continue; }
        if (!Number.isInteger(s.weight) || s.weight === 0) err(`${cw}: weight must be a non-zero integer`);
        if (!Array.isArray(s.in) || s.in.length === 0) { err(`${cw}: signal needs 'in' values`); continue; }
        const vals = new Set(chk.options.map((o) => o.value));
        for (const v of s.in) if (!vals.has(v)) err(`${cw}: signal value '${v}' not an option of check '${s.check}'`);
      }
      if (cause.distinguishingTest && !checkMap.has(cause.distinguishingTest)) err(`${cw}: distinguishingTest unknown`);
    }
  }
  if (Array.isArray(lib.symptomTags)) {
    const tagIds = new Set();
    for (const t of lib.symptomTags) {
      if (!t.id || !t.label) err('symptom tag needs id and label');
      if (tagIds.has(t.id)) err(`duplicate symptom tag '${t.id}'`);
      tagIds.add(t.id);
      for (const pid of t.paths || []) if (!pathIds.has(pid)) err(`symptom tag '${t.id}' points at unknown path '${pid}'`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/* ---------- lookups ---------- */

export function getPath(lib, id) {
  return (lib && lib.paths || []).find((p) => p.id === id) || null;
}

export function getCheck(path, id) {
  return (path && path.checks || []).find((c) => c.id === id) || null;
}

/** Options for a check, including the implicit "could not perform" option. */
export function optionsFor(check) {
  return check.options.concat([{
    value: UNABLE,
    label: UNABLE_LABEL,
    next: check.unableNext || null,
    endNote: 'This check could not be performed. Continue manually and record what was done instead.',
    implicit: true
  }]);
}

export function optionLabel(check, value) {
  const o = optionsFor(check).find((x) => x.value === value);
  return o ? o.label : String(value);
}

/** Most recent check result for pathId + checkId (evidence is chronological; later wins). */
export function latestResult(evidence, pathId, checkId) {
  let found = null;
  for (const e of evidence || []) {
    if (e && e.kind === 'check' && e.pathId === pathId && e.checkId === checkId) {
      if (!found || String(e.at) >= String(found.at)) found = e;
    }
  }
  return found;
}

/** Confirmation statements a technician must tick before instructions are shown. */
export function confirmationItems(check) {
  if (!check || check.risk === 'safe') return [];
  const base = check.risk === 'disruptive'
    ? ['I understand this procedure can change or remove data or system state and is hard to undo.']
    : ['I understand this procedure can change system state.'];
  return base.concat(check.confirm || []);
}

/* ---------- guided flow ---------- */

export function walkPath(path, evidence) {
  const steps = [];
  const suggest = [];
  const visited = new Set();
  let id = path.start;
  let current = null;
  let finished = false;
  let endNote = null;
  while (id && !visited.has(id)) {
    visited.add(id);
    const check = getCheck(path, id);
    if (!check) break;
    const ev = latestResult(evidence, path.id, id);
    if (!ev) {
      current = check;
      steps.push({ checkId: id, title: check.title, risk: check.risk, status: 'current', value: null, label: null });
      break;
    }
    const opt = optionsFor(check).find((o) => o.value === ev.value);
    steps.push({ checkId: id, title: check.title, risk: check.risk, status: 'done', value: ev.value, label: opt ? opt.label : String(ev.value) });
    if (!opt) break;
    if (opt.suggestPath) suggest.push(opt.suggestPath);
    if (!opt.next) { finished = true; endNote = opt.endNote || null; break; }
    id = opt.next;
  }
  return { steps, current, finished, endNote, suggestPaths: suggest };
}

/* ---------- cause ranking ---------- */

function resultMap(path, evidence) {
  const map = new Map();
  const unable = new Set();
  for (const c of path.checks) {
    const ev = latestResult(evidence, path.id, c.id);
    if (!ev) continue;
    if (ev.value === UNABLE) unable.add(c.id);
    else map.set(c.id, ev.value);
  }
  return { map, unable };
}

function confidenceFor({ supporting, contradicting, ratio, answered }) {
  if (answered === 0) return { level: 'none', label: 'No evidence recorded for this cause yet' };
  if (supporting.length === 0 && contradicting.length > 0) return { level: 'against', label: 'Recorded evidence points away from this cause' };
  if (supporting.length === 0) return { level: 'none', label: 'No supporting evidence yet' };
  if (contradicting.length === 0 && ratio >= 0.7 && supporting.length >= 2) return { level: 'strong', label: 'Strongly indicated by recorded evidence' };
  if (ratio >= 0.4) return { level: 'possible', label: 'Possible - more evidence needed' };
  return { level: 'weak', label: 'Weak indication' };
}

export function rankCauses(path, evidence) {
  const { map, unable } = resultMap(path, evidence);
  const rows = path.causes.map((cause, index) => {
    let score = 0;
    let max = 0;
    let answered = 0;
    const supporting = [];
    const contradicting = [];
    const missing = [];
    for (const s of cause.signals) {
      const check = getCheck(path, s.check);
      if (s.weight > 0) max += s.weight;
      const val = map.get(s.check);
      if (val === undefined) {
        if (s.weight > 0 && !missing.some((m) => m.checkId === s.check)) {
          missing.push({ checkId: s.check, title: check.title, couldNotPerform: unable.has(s.check) });
        }
        continue;
      }
      answered += 1;
      if (s.in.includes(val)) {
        score += s.weight;
        const item = { checkId: s.check, checkTitle: check.title, value: val, valueLabel: optionLabel(check, val), weight: s.weight };
        (s.weight > 0 ? supporting : contradicting).push(item);
      }
    }
    const ratio = max > 0 ? Math.max(0, score) / max : 0;
    return { cause, index, score, max, ratio, answered, supporting, contradicting, missing, confidence: confidenceFor({ supporting, contradicting, ratio, answered }) };
  });
  rows.sort((a, b) => b.score - a.score || b.ratio - a.ratio || a.index - b.index);
  rows.forEach((r, i) => {
    const next = rows[i + 1];
    r.tiedWithNext = !!next && r.score > 0 && next.score === r.score;
  });
  rows.forEach((r) => { r.distinguishing = pickDistinguishing(path, r, rows, map); });
  return rows.map(({ index, ...rest }) => rest);
}

function pickDistinguishing(path, row, rows, answeredMap) {
  const rivals = rows.filter((r) => r !== row && r.score >= 0).slice(0, 3);
  let best = null;
  for (const s of row.cause.signals) {
    if (s.weight <= 0 || answeredMap.has(s.check)) continue;
    const shared = rivals.filter((r) => r.cause.signals.some((x) => x.check === s.check)).length;
    const value = s.weight + shared * 2;
    if (!best || value > best.value) best = { value, checkId: s.check, shared };
  }
  if (!best && row.cause.distinguishingTest && !answeredMap.has(row.cause.distinguishingTest)) {
    best = { value: 0, checkId: row.cause.distinguishingTest, shared: 0 };
  }
  if (!best) return null;
  const check = getCheck(path, best.checkId);
  return {
    checkId: best.checkId,
    title: check.title,
    why: best.shared > 0
      ? `Would help separate this cause from ${best.shared} competing candidate${best.shared > 1 ? 's' : ''}.`
      : 'Would add direct evidence for this cause.'
  };
}

/* ---------- path suggestions from reported symptoms ---------- */

export function suggestPaths(lib, tagIds) {
  const scores = new Map();
  for (const tag of lib.symptomTags || []) {
    if (!(tagIds || []).includes(tag.id)) continue;
    (tag.paths || []).forEach((pid, i) => {
      const entry = scores.get(pid) || { pathId: pid, score: 0, matched: [] };
      entry.score += i === 0 ? 2 : 1;
      entry.matched.push(tag.id);
      scores.set(pid, entry);
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score || a.pathId.localeCompare(b.pathId));
}

/* ---------- summary helper ---------- */

export function evaluatePath(path, evidence) {
  return { flow: walkPath(path, evidence), ranking: rankCauses(path, evidence) };
}
