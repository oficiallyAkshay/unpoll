// The per-package record. On disk it is one file per stage (see lib/record.mjs), so parallel tickets
// never edit the same file; the whole record is derived by reading those files. The functions here
// are pure: advance returns the one stage file to write and never mutates its input.
// Release evidence (soak-start, reviewer-clean, heads-up-sent, stop) is never part of the record:
// it lives in a separate release record that is passed to canPublish.
import { STAGES, EVIDENCE_KINDS, stageIndex, readyStages } from './stages.mjs';

export const STATE_DIR = '.open-sourcerer';
export const META_FILE = 'meta.json';
export const STAGES_DIR = 'stages';
export const RELEASE_KINDS = ['soak-start', 'reviewer-clean', 'heads-up-sent', 'gate-reply', 'audit-run', 'readme-health', 'counter-health', 'tarball-sha256', 'owner-yes', 'history-scan', 'leak-scan', 'stop'];
// Kinds that say whether a check passed: the entry carries result pass or fail.
export const RESULT_KINDS = ['reviewer-clean', 'audit-run', 'readme-health', 'counter-health', 'history-scan', 'leak-scan'];
export const RESULTS = ['pass', 'fail'];
// A Slack timestamp ("1700000000.123456") as milliseconds, or null.
export const slackMs = (ts) => { const n = typeof ts === 'string' && /^\d{6,}\.\d+$/.test(ts) ? Number.parseFloat(ts) * 1000 : NaN; return Number.isFinite(n) ? n : null; };
export const SLACK_PERMALINK = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[A-Za-z0-9]+\/p\d+$/;
const DAY = 86400000;
const SOAK_DAYS = 7;
const HEADS_UP_DAYS = 2;
export const HEADS_UP_EXPIRY_DAYS = 14;
const SHA40 = /^[0-9a-f]{40}$/;
const STATUSES = ['pending', 'done', 'skipped'];
// Stages that may never be skipped on the way to publishing.
// Only these stages may be skipped, and only with a reason; every other stage is a gate on the way to a release.
export const ALLOWED_SKIP = ['integrate', 'test', 'counter'];
const SKIP_MESSAGE = 'only integrate, test and counter may be skipped, with a reason';
export const PACKAGE_NAME = /^[@a-z0-9][a-z0-9._/-]{0,213}$/;

// The one rule for 'latest evidence': the latest recorded time, then the later position in the log.
export const latestOf = (list) => [...list].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).pop();

const clone = (x) => structuredClone(x);
const iso = (now) => new Date(now).toISOString();
// A stage counts as finished when it is done or skipped AND the stages it follows are finished. So a stage
// pre-skipped at init (a tool with no product) only counts once its own prerequisites are done.
const finished = (stages) => {
  const out = new Set();
  for (const s of STAGES) if (stages[s.id] && stages[s.id].status !== 'pending' && s.after.every((a) => out.has(a))) out.add(s.id);
  return out;
};

// meta: {package, version}; files: {stageId: stage file object}. Returns the derived record.
export function deriveState(meta, files = {}) {
  const stages = {};
  for (const s of STAGES) {
    const f = files[s.id];
    stages[s.id] = f
      ? { status: f.status, evidence: clone(f.evidence || []), doneAt: (f.evidence || []).map((e) => e.at).filter(Boolean).sort().pop() || null }
      : { status: 'pending', evidence: [], doneAt: null };
  }
  const state = { package: meta.package, version: meta.version, ready: readyStages(finished(stages)), stages, next: '' };
  state.next = nextAction(state);
  return state;
}

export function newState(name) { return deriveState({ package: name, version: 1 }, {}); }

function evidenceProblems(list, stageId) {
  const out = [];
  if (!Array.isArray(list)) return ['evidence must be a list'];
  list.forEach((e, i) => {
    if (!e || typeof e.kind !== 'string' || !e.kind.trim()) out.push(`evidence ${i}: kind missing`);
    if (!e || typeof e.ref !== 'string' || !e.ref.trim()) out.push(`evidence ${i}: ref missing`);
    if (!e || typeof e.at !== 'string' || Number.isNaN(Date.parse(e.at))) out.push(`evidence ${i}: at must be a date`);
    if (e && RELEASE_KINDS.includes(e.kind)) out.push(`evidence ${i}: ${e.kind} belongs in the release record, not the repository`);
    else if (e && stageId && EVIDENCE_KINDS[stageId] && typeof e.kind === 'string' && e.kind.trim() && e.kind !== 'skip-reason' && !EVIDENCE_KINDS[stageId].includes(e.kind)) {
      out.push(`evidence ${i}: kind ${e.kind} is not allowed for stage ${stageId} (allowed: ${EVIDENCE_KINDS[stageId].join(', ')})`);
    }
  });
  return out;
}

// Any ready stage may be advanced, in any order. Returns {state, file, problems}.
export function advance(state, id, evidence, now, { skip = false, reason = '' } = {}) {
  const fail = (p) => ({ state, problems: Array.isArray(p) ? p : [p] });
  const i = stageIndex(id);
  if (i < 0) return fail(`unknown stage ${id}`);
  if (skip && !ALLOWED_SKIP.includes(id)) return fail(`stage ${id} may not be skipped (${SKIP_MESSAGE})`);
  if (state.stages[id].status !== 'pending') return fail(`stage ${id} is already ${state.stages[id].status}`);
  const done = finished(state.stages);
  const missing = STAGES[i].after.filter((a) => !done.has(a));
  if (missing.length) return fail(`stage ${id} is not ready: needs ${missing.join(', ')} first`);
  const at = iso(now);
  let file;
  if (skip) {
    if (typeof reason !== 'string' || !reason.trim()) return fail('a stage may be skipped only with a reason');
    file = { stage: id, status: 'skipped', evidence: [{ kind: 'skip-reason', ref: reason.trim(), at }], skipReason: reason.trim() };
  } else {
    if (!Array.isArray(evidence) || !evidence.length) return fail('no evidence: a stage is done only with evidence');
    const bad = evidenceProblems(evidence, id);
    if (bad.length) return fail(bad);
    file = { stage: id, status: 'done', evidence: clone(evidence) };
  }
  const next = clone(state);
  next.stages[id] = { status: file.status, evidence: clone(file.evidence), doneAt: file.evidence.map((e) => e.at).sort().pop() };
  next.ready = readyStages(finished(next.stages));
  next.next = nextAction(next);
  return { state: next, file, problems: [] };
}

// Append one evidence entry to a stage file (done or skipped), e.g. repeated production-run entries.
// Returns {file, problems}: the whole updated file to write; the input is not mutated.
export function appendEvidence(file, entry) {
  if (!file || typeof file !== 'object') return { problems: ['the stage has no file yet; advance it first'] };
  if (!entry || typeof entry !== 'object') return { problems: ['evidence entry missing'] };
  const problems = [...evidenceProblems([entry], file.stage), ...scanPrivacy(JSON.stringify(entry)).map((p) => `evidence: ${p}`)];
  if (problems.length) return { problems };
  const next = clone(file);
  next.evidence = [...(Array.isArray(next.evidence) ? next.evidence : []), { kind: entry.kind, ref: entry.ref, at: entry.at }];
  return { file: next, problems: [] };
}

// The release rule. `release` is the separate release record: {evidence: [{kind, ref, at}]}.
// Stages 1-14 done (or skipped with a reason), a full soak, a clean reviewer and a heads-up sent at
// least two days earlier, both naming the soak-start commit, and no stop.
// Stages 1..upTo must be done, or skipped with a reason (never the gate or release prep).
export function stagesProblems(state, upTo) {
  const out = [];
  for (const s of STAGES.slice(0, upTo)) {
    const st = state.stages?.[s.id]?.status;
    const ok = st === 'done' || (st === 'skipped' && ALLOWED_SKIP.includes(s.id));
    if (!ok) out.push(`stage ${s.n} ${s.id} is not done`);
  }
  return out;
}

export function canPublish(state, now, release, { gateInRecord = false, firstPackage = false, allowUnverifiedSlack = false } = {}) {
  // After the strip the folder is gone: stages 1-13 come from an exported file and the gate is proved by the release record.
  const out = stagesProblems(state, gateInRecord ? 13 : 14);
  if (!release || !Array.isArray(release.evidence)) out.push('no release record given');
  const ev = Array.isArray(release?.evidence) ? release.evidence.filter((e) => e && typeof e.kind === 'string') : [];
  const named = (kind) => ev.filter((e) => e.kind === kind);
  // A record read from the signed log carries its pinned configuration; the first-package rule comes from it
  // and no argument can switch it off. The argument can only add the rule (plain objects built by callers).
  const pinned = release?.config && typeof release.config === 'object' ? release.config : null;
  const first = firstPackage || pinned?.firstPackage === true;
  const start = latestOf(named('soak-start'));
  const commit = start && SHA40.test(start.ref) ? start.ref : null;
  if (!start || !commit) out.push('soak has not started: the release record needs soak-start naming the release commit');
  else {
    const days = (new Date(now) - new Date(start.at)) / DAY;
    if (days < SOAK_DAYS) out.push(`soak needs ${SOAK_DAYS} full days, ${Math.max(0, days).toFixed(1)} so far`);
  }
  // result: a record from the signed log needs a pass; a fail in the latest entry of a kind always fails.
  const passes = (e) => e.result === 'pass' || (!pinned && e.result === undefined);
  const failedLast = (kind, list) => { const l = latestOf(list); if (l && l.result === 'fail') out.push(`the latest ${kind} recorded a fail result`); };
  const reviewers = named('reviewer-clean');
  if (!reviewers.length) out.push('no reviewer-clean evidence');
  else if (commit && !reviewers.some((e) => e.ref === commit)) out.push('reviewer-clean must name the same commit as the soak start');
  else if (!reviewers.some((e) => (!commit || e.ref === commit) && passes(e))) out.push('reviewer-clean has no pass result');
  failedLast('reviewer-clean', reviewers.filter((e) => !commit || e.ref === commit));
  const heads = named('heads-up-sent');
  const headsFor = heads.filter((e) => e.ref === commit);
  const lastHeads = latestOf(headsFor);
  if (!heads.length) out.push('no heads-up-sent evidence');
  else if (commit && !headsFor.length) out.push('heads-up-sent must name the same commit as the soak start');
  else if (commit) {
    if (new Date(now) - Date.parse(lastHeads.at) < HEADS_UP_DAYS * DAY) out.push(`the heads-up must be sent at least ${HEADS_UP_DAYS} days before the release`);
    if (pinned) {
      if (new Date(now) - Date.parse(lastHeads.at) > HEADS_UP_EXPIRY_DAYS * DAY) out.push(`the heads-up expired (older than ${HEADS_UP_EXPIRY_DAYS} days): send a new one`);
      if (!start.tarball || lastHeads.tarball !== start.tarball) out.push('the heads-up must name the same tarball hash as the soak start');
      const hms = slackMs(lastHeads.slackTs);
      if (hms !== null && hms < Date.parse(start.at) + SOAK_DAYS * DAY) out.push(`the heads-up message is dated before soak-start + ${SOAK_DAYS} days`);
    }
  }
  // An audit must run during the soak: at or after soak-start, and before the heads-up goes out.
  const allAudits = named('audit-run').filter((e) => typeof e.ref === 'string' && e.ref.trim() && !Number.isNaN(Date.parse(e.at)));
  const audits = allAudits.filter(passes);
  failedLast('audit-run', allAudits);
  if (!audits.length) out.push(allAudits.length ? 'audit-run has no pass result' : 'no audit-run evidence: an audit must run during the soak, before heads-up-sent');
  else {
    const startMs = start && commit ? Date.parse(start.at) : null;
    const headsMs = lastHeads ? Date.parse(lastHeads.at) : null;
    const afterStart = audits.filter((e) => startMs === null || Date.parse(e.at) >= startMs);
    if (!afterStart.length) out.push('audit-run must be at or after soak-start');
    else if (headsMs !== null && !afterStart.some((e) => Date.parse(e.at) < headsMs)) out.push('audit-run must come before heads-up-sent');
  }
  // Health checks: the README writer's own check always; the counter's unless the counter stage was skipped with a reason.
  const healthy = (kind) => named(kind).some((e) => typeof e.ref === 'string' && e.ref.trim() && passes(e));
  failedLast('readme-health', named('readme-health'));
  if (!healthy('readme-health')) out.push(named('readme-health').length ? 'readme-health has no pass result' : 'no readme-health evidence: the README\'s own check must pass');
  if (state.stages?.counter?.status !== 'skipped') {
    failedLast('counter-health', named('counter-health'));
    if (!healthy('counter-health')) out.push(named('counter-health').length ? 'counter-health has no pass result' : 'no counter-health evidence: the counter\'s own check must pass (or skip the counter stage with a reason)');
  }
  const replies = named('gate-reply');
  if (!replies.length) out.push('no gate-reply evidence: the owner\'s review reply starts the soak');
  else if (!replies.some((e) => SLACK_PERMALINK.test(e.ref || ''))) out.push('gate-reply must be a Slack permalink (https://<workspace>.slack.com/archives/<channel>/p<digits>)');
  // The first package only: an explicit yes from the owner, a Slack permalink, naming the soak-start commit (field `commit`).
  const yes = named('owner-yes');
  if (first) {
    if (!yes.length) out.push('no owner-yes evidence: the first package needs his explicit yes naming the commit');
    else if (!yes.some((e) => SLACK_PERMALINK.test(e.ref || ''))) out.push('owner-yes must be a Slack permalink');
    else if (commit && !yes.some((e) => e.commit === commit)) out.push('owner-yes must name the same commit as the soak start');
  }
  // The Slack message times stored with verified links must run in order: gate-reply, heads-up, owner-yes.
  if (pinned) {
    const gateMs = slackMs(latestOf(replies)?.slackTs);
    const headsMs = slackMs(lastHeads?.slackTs);
    if (gateMs !== null && headsMs !== null && gateMs >= headsMs) out.push('the gate-reply message must be dated before the heads-up message');
    if (first) {
      const y = latestOf(yes.filter((e) => e.commit === commit));
      const yesMs = slackMs(y?.slackTs);
      if (yesMs !== null && headsMs !== null && yesMs <= headsMs) out.push('the owner-yes message must be dated after the heads-up message');
      if (y && replies.some((r) => r.ref === y.ref)) out.push('the owner-yes message must be a different message than the gate-reply');
    }
  }
  // Slack links read from the signed log must have been checked against the pinned channel and author.
  if (pinned && !allowUnverifiedSlack) {
    const used = [latestOf(replies), lastHeads, first ? latestOf(yes.filter((e) => e.commit === commit)) : null].filter(Boolean);
    if (used.some((e) => e.slackStatus !== 'verified')) out.push('a Slack link in the record is unverified (gate-reply, heads-up or owner-yes); verify it, or pass --allow-unverified-slack for a release done by hand');
  }
  if (ev.some((e) => e.kind === 'stop')) out.push('the owner recorded a stop');
  return out;
}

export function nextAction(state) {
  const ready = state.ready || [];
  if (!ready.length) return 'Nothing is pending; maintain the package as changes arrive.';
  const parts = ready.map((id) => { const s = STAGES[stageIndex(id)]; return s ? `${s.n} ${s.id} (${s.who})` : id; });
  const tail = ready.includes('soak-release') ? '; the release is the owner\'s, checked by can-publish with a release record' : '';
  return `Ready: ${parts.join(', ')}${tail}.`;
}

const HOME = /\/(?:Users|home)\/[A-Za-z0-9._-]+/;
const TICKET = /\b(?!(?:SHA|UTF|ISO|RFC|CVE|MD|TLS|AES)-)[A-Z][A-Z0123456789]{1,9}-\d+\b/;
const TRANSCRIPT = /\b(?:Human|Assistant|Claude)\s*:\s|<\/?(?:transcript|system-reminder|antml)/i;

// Private-word protections for any text that lands in the repository.
export function scanPrivacy(text) {
  const out = [];
  if (HOME.test(text)) out.push('home path found');
  if (TICKET.test(text)) out.push('ticket-id pattern found (hints at a private board)');
  if (TRANSCRIPT.test(text.replace(/\\n/g, '\n'))) out.push('transcript marker found');
  return out;
}

export function validateMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return ['meta.json must be an object'];
  const out = [];
  if (typeof meta.package !== 'string' || !PACKAGE_NAME.test(meta.package)) out.push('package must be a lowercase package name');
  if (meta.version !== 1) out.push('version must be 1');
  return [...out, ...scanPrivacy(JSON.stringify(meta))];
}

// One stage file, as read from stages/<id>.json.
export function validateStageFile(id, f) {
  const at = `stages/${id}.json`;
  if (stageIndex(id) < 0) return [`${at}: not a known stage`];
  if (!f || typeof f !== 'object' || Array.isArray(f)) return [`${at}: must be an object`];
  const out = [];
  if (f.stage !== id) out.push(`${at}: stage field must be ${id}`);
  if (!['done', 'skipped'].includes(f.status)) out.push(`${at}: status must be done or skipped`);
  out.push(...evidenceProblems(f.evidence, id).map((p) => `${at}: ${p}`));
  if (f.status === 'done' && Array.isArray(f.evidence) && !f.evidence.length) out.push(`${at}: a done stage needs evidence`);
  if (f.status === 'skipped' && !ALLOWED_SKIP.includes(id)) out.push(`${at}: ${id} may not be skipped (${SKIP_MESSAGE})`);
  if (f.status === 'skipped' && (typeof f.skipReason !== 'string' || !f.skipReason.trim())) out.push(`${at}: skipReason missing`);
  out.push(...scanPrivacy(JSON.stringify(f)).map((p) => `${at}: ${p}`));
  return out;
}

// A derived record, as returned by deriveState.
export function validate(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ['state must be an object'];
  const out = [];
  if (typeof obj.package !== 'string' || !PACKAGE_NAME.test(obj.package)) out.push('package must be a lowercase package name');
  if (obj.version !== 1) out.push('version must be 1');
  if (!Array.isArray(obj.ready) || obj.ready.some((r) => stageIndex(r) < 0)) out.push('ready must be a list of known stage ids');
  if (typeof obj.next !== 'string') out.push('next must be a sentence');
  if (!obj.stages || typeof obj.stages !== 'object') out.push('stages must be an object');
  else {
    for (const s of STAGES) {
      const e = obj.stages[s.id];
      if (!e) { out.push(`stages.${s.id} missing`); continue; }
      if (!STATUSES.includes(e.status)) out.push(`stages.${s.id}.status must be pending, done or skipped`);
      out.push(...evidenceProblems(e.evidence, s.id).map((p) => `stages.${s.id}: ${p}`));
    }
    for (const k of Object.keys(obj.stages)) if (stageIndex(k) < 0) out.push(`stages.${k} is not a known stage`);
    if (Array.isArray(obj.ready) && STAGES.every((s) => obj.stages[s.id])) {
      const want = readyStages(finished(obj.stages));
      if (want.join() !== obj.ready.join()) out.push(`ready is out of date, expected: ${want.join(', ') || 'none'}`);
    }
  }
  return [...out, ...scanPrivacy(JSON.stringify(obj))];
}
