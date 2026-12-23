#!/usr/bin/env node
// Usage:
//   state.mjs init <dir> <name> [--no-product]     create .open-sourcerer/meta.json and an empty stages/ folder
//   state.mjs show <dir>                           stage table and the next action (derived from the stage files)
//   state.mjs ready <dir>                          the ready stage ids, one per line
//   state.mjs skip <dir> <stage> <reason>          skip a stage with a reason (never release prep or the gate)
//   state.mjs advance <dir> <stage> <kind> <ref>   write only that stage's file; kind "skip" takes the reason as ref
//   state.mjs add-evidence <dir> <stage> <kind> <ref> [--at <iso date>]   append evidence to that stage's own file, even a finished one
//   state.mjs export <dir>                         the derived record as JSON (package, version, stages with status and evidence)
//   state.mjs validate <dir>                       shape and privacy check of every file
//   state.mjs can-publish <dir> [--release-record <file|none>] [--stages-only] [--stages-from <exported.json>]   the release rule; the record lives outside the repository.
//                                                  --stages-only checks stages 1-13 and ignores the release record; it records nothing.
// Exit 0 ok, 1 problems, 2 usage.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STAGES } from './lib/stages.mjs';
import { advance, appendEvidence, canPublish, stagesProblems, validate } from './lib/state.mjs';
import { stageIndex } from './lib/stages.mjs';
import { initRecord, readRecord, readRelease, readStageFile, writeStageFile } from './lib/record.mjs';
import { loadKey, signExport, verifyExport } from './lib/releaselog.mjs';

export function runState(argv) {
  const args = [...argv];
  let releaseFile;
  let noProduct = false;
  const ni = args.indexOf('--no-product');
  if (ni >= 0) { noProduct = true; args.splice(ni, 1); }
  let stagesFrom;
  const fi = args.indexOf('--stages-fr' + 'om');
  if (fi >= 0) {
    if (fi + 1 >= args.length) { console.error('usage: --stages-from needs an exported file'); return 2; }
    stagesFrom = args[fi + 1];
    args.splice(fi, 2);
  }
  let stagesOnly = false;
  const si = args.indexOf('--stages-only');
  if (si >= 0) { stagesOnly = true; args.splice(si, 1); }
  const ri = args.indexOf('--release-record');
  if (ri >= 0) {
    if (ri + 1 >= args.length) { console.error('usage: --release-record needs a file'); return 2; }
    releaseFile = args[ri + 1] === 'none' ? undefined : args[ri + 1];
    args.splice(ri, 2);
  }
  let keyFile;
  const ki = args.indexOf('--key-file');
  if (ki >= 0) {
    if (ki + 1 >= args.length) { console.error('usage: --key-file needs a file'); return 2; }
    keyFile = args[ki + 1];
    args.splice(ki, 2);
  }
  let allowUnverifiedSlack = false;
  const ui = args.indexOf('--allow-unverified-slack');
  if (ui >= 0) { allowUnverifiedSlack = true; args.splice(ui, 1); }
  let at;
  const ai = args.indexOf('--at');
  if (ai >= 0) {
    if (ai + 1 >= args.length || Number.isNaN(Date.parse(args[ai + 1]))) { console.error('usage: --at needs a date'); return 2; }
    at = new Date(args[ai + 1]).toISOString();
    args.splice(ai, 2);
  }
  const [cmd, dir, a, b, c] = args;
  const usage = () => { console.error('usage: state.mjs init <dir> <name> [--no-product] | show <dir> | ready <dir> | export <dir> [--key-file <file>] | skip <dir> <stage> <reason> | advance <dir> <stage> <kind> <ref> | add-evidence <dir> <stage> <kind> <ref> [--at <date>] | validate <dir> | can-publish <dir> [--release-record <file|none>] [--key-file <file>] [--stages-only] [--stages-from <exported.json>] [--allow-unverified-slack]'); return 2; };
  if (!['init', 'show', 'ready', 'export', 'skip', 'advance', 'add-evidence', 'validate', 'can-publish'].includes(cmd) || !dir) return usage();
  const report = (problems) => { for (const p of problems) console.error(`FAIL: ${p}`); console.log(problems.length ? `${problems.length} problem(s)` : 'ok'); return problems.length ? 1 : 0; };
  if (cmd === 'init') {
    if (!a) return usage();
    const p = initRecord(dir, a, { noProduct });
    if (!p.length) console.log('created .open-sourcerer/meta.json and stages/');
    return report(p);
  }
  if (cmd === 'can-publish' && stagesFrom) {
    // After the strip the folder is gone: the stage statuses come from a file produced by `export`.
    let exp;
    try { exp = JSON.parse(fs.readFileSync(stagesFrom, 'utf8')); } catch { return report(['cannot read the exported stages file']); }
    const k = loadKey({ keyFile });
    if (k.problems.length) return report(k.problems);
    const sig = verifyExport(exp, k.key);
    if (sig.length) return report(sig);
    const bad = STAGES.filter((s) => !['pending', 'done', 'skipped'].includes(exp?.stages?.[s.id]?.status)).map((s) => `exported file: stage ${s.id} has no valid status`);
    if (bad.length) return report(bad);
    if (stagesOnly) return report(stagesProblems(exp, 13));
    let release;
    if (releaseFile) { const rr = readRelease(releaseFile, { keyFile }); if (rr.problems.length) return report(rr.problems); release = rr.release; }
    return report(canPublish(exp, new Date(), release, { gateInRecord: true, allowUnverifiedSlack }));
  }
  const rec = readRecord(dir);
  if (cmd === 'validate') return report(rec.problems);
  if (rec.problems.length || !rec.state) return report(rec.problems);
  const state = rec.state;
  if (cmd === 'export') {
    const stages = {};
    for (const s of STAGES) stages[s.id] = { status: state.stages[s.id].status, evidence: state.stages[s.id].evidence };
    const out = { package: state.package, version: state.version, stages };
    // Signed with the release key so `--stages-from` can trust it; unsigned (with a warning) when no key is given.
    const k = loadKey({ keyFile });
    if (k.problems.length) console.error(`warning: export is unsigned (${k.problems[0]}); --stages-from will refuse it`);
    console.log(JSON.stringify(k.key ? signExport(out, k.key) : out, null, 2));
    return 0;
  }
  if (cmd === 'ready') { for (const id of state.ready) console.log(id); return 0; }
  if (cmd === 'show') {
    for (const s of STAGES) console.log(`${String(s.n).padStart(2)} ${s.id.padEnd(16)} ${state.stages[s.id].status.padEnd(8)}${state.ready.includes(s.id) ? ' <- ready' : ''}`);
    console.log(`next: ${state.next}`);
    return 0;
  }
  if (cmd === 'skip') {
    if (!a || b === undefined) return usage();
    const r = advance(state, a, [], new Date(), { skip: true, reason: b });
    if (r.problems.length) return report(r.problems);
    const bad = validate(r.state);
    if (bad.length) return report(bad);
    writeStageFile(dir, r.file);
    console.log(`stage ${a} skipped; next: ${r.state.next}`);
    return 0;
  }
  if (cmd === 'advance') {
    if (!a || !b || !c) return usage();
    const now = new Date();
    const r = b === 'skip'
      ? advance(state, a, [], now, { skip: true, reason: c })
      : advance(state, a, [{ kind: b, ref: c, at: now.toISOString() }], now);
    if (r.problems.length) return report(r.problems);
    const bad = validate(r.state);
    if (bad.length) return report(bad);
    writeStageFile(dir, r.file);
    console.log(`stage ${a} recorded; next: ${r.state.next}`);
    return 0;
  }
  if (cmd === 'add-evidence') {
    if (!a || !b || !c) return usage();
    if (stageIndex(a) < 0) return report([`unknown stage ${a}`]);
    if (at) {
      // production-run days must not be backdated: --at is accepted only within the last 48 hours, never in the future
      const ms = Date.parse(at);
      const now = Date.now();
      if (ms > now) return report(['--at is in the future']);
      if (now - ms > 48 * 3600000) return report(['--at is older than 48 hours: evidence cannot be backdated; add a production-run entry once per day, on that day']);
    }
    const r = appendEvidence(readStageFile(dir, a), { kind: b, ref: c, at: at || new Date().toISOString() });
    if (r.problems.length) return report(r.problems);
    writeStageFile(dir, r.file);
    console.log(`evidence added to stage ${a}`);
    return 0;
  }
  // can-publish
  if (stagesOnly) return report(stagesProblems(state, 13));
  let release;
  if (releaseFile) {
    const rr = readRelease(releaseFile, { keyFile });
    if (rr.problems.length) return report(rr.problems);
    release = rr.release;
  }
  return report(canPublish(state, new Date(), release, { allowUnverifiedSlack }));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exit(runState(process.argv.slice(2)));
