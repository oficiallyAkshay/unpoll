// Reading and writing the on-disk record: .open-sourcerer/meta.json plus one file per stage in
// .open-sourcerer/stages/. advance writes only its own stage file, atomically (temp file, then rename).
import fs from 'node:fs';
import path from 'node:path';
import { STAGES } from './stages.mjs';
import { loadKey, readLog, deriveRelease, cleanStaleTmp } from './releaselog.mjs';
import { STATE_DIR, META_FILE, STAGES_DIR, PACKAGE_NAME, deriveState, validateMeta, validateStageFile } from './state.mjs';

const recDir = (dir) => path.join(dir, STATE_DIR);
export const metaPath = (dir) => path.join(recDir(dir), META_FILE);
export const stagePath = (dir, id) => path.join(recDir(dir), STAGES_DIR, `${id}.json`);

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function initRecord(dir, name, { noProduct = false } = {}) {
  if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) return ['package must be a lowercase package name'];
  if (fs.existsSync(metaPath(dir))) return ['the record already exists'];
  writeAtomic(metaPath(dir), `${JSON.stringify({ package: name, version: 1 }, null, 2)}\n`);
  fs.mkdirSync(path.join(recDir(dir), STAGES_DIR), { recursive: true });
  if (noProduct) {
    // a tool with no product: integrate and test are skipped from the start (they only count once carve is done)
    const reason = 'the tool has no product';
    const at = new Date().toISOString();
    for (const stage of ['integrate', 'test']) writeStageFile(dir, { stage, status: 'skipped', evidence: [{ kind: 'skip-reason', ref: reason, at }], skipReason: reason });
  }
  return [];
}

export function writeStageFile(dir, file) {
  writeAtomic(stagePath(dir, file.stage), `${JSON.stringify(file, null, 2)}\n`);
}

// Returns {problems, state}. state is derived from the files, or null when the record is unreadable.
export function readRecord(dir) {
  const problems = [];
  let meta;
  try { meta = JSON.parse(fs.readFileSync(metaPath(dir), 'utf8')); } catch { return { problems: [`cannot read ${STATE_DIR}/${META_FILE}`], state: null }; }
  problems.push(...validateMeta(meta));
  if (fs.existsSync(path.join(recDir(dir), 'state.json'))) problems.push(`${STATE_DIR}/state.json must not be committed: the record is derived from ${STAGES_DIR}/`);
  const files = {};
  const sdir = path.join(recDir(dir), STAGES_DIR);
  cleanStaleTmp(sdir);
  const names = fs.existsSync(sdir) ? fs.readdirSync(sdir).sort() : [];
  for (const n of names) {
    const id = n.replace(/\.json$/, '');
    if (!n.endsWith('.json') || !STAGES.some((s) => s.id === id)) { problems.push(`${STAGES_DIR}/${n}: not a stage file`); continue; }
    let obj;
    try { obj = JSON.parse(fs.readFileSync(path.join(sdir, n), 'utf8')); } catch { problems.push(`${STAGES_DIR}/${n}: not valid JSON`); continue; }
    const p = validateStageFile(id, obj);
    problems.push(...p);
    if (!p.length) files[id] = obj;
  }
  const done = new Set(Object.keys(files));
  for (const s of STAGES) {
    if (!files[s.id] || files[s.id].status !== 'done') continue;
    const missing = s.after.filter((a) => !done.has(a));
    if (missing.length) problems.push(`${STAGES_DIR}/${s.id}.json: prerequisite ${missing.join(', ')} is not done`);
  }
  const state = meta && typeof meta.package === 'string' ? deriveState(meta, files) : null;
  return { problems, state };
}

// The release record: a hash-chained, HMAC-signed log (see releaselog.mjs). Read with the key from
// opts.keyFile or OSS_RELEASE_KEY_FILE; without a key, or when anything fails to verify, there is no record.
// Returns {release: {evidence, config, head}, problems}.
export function readRelease(file, { keyFile, env = process.env } = {}) {
  const k = loadKey({ keyFile, env });
  if (k.problems.length) return { release: null, problems: k.problems };
  const log = readLog(file, k.key);
  if (log.problems.length) return { release: null, problems: log.problems };
  if (!log.exists) return { release: null, problems: ['cannot read the release record'] };
  const d = deriveRelease(log);
  return d.problems.length ? { release: null, problems: d.problems } : { release: d.release, problems: [] };
}

// The raw stage file, or null when the stage has no file yet.
export function readStageFile(dir, id) {
  try { return JSON.parse(fs.readFileSync(stagePath(dir, id), 'utf8')); } catch { return null; }
}

// A plain atomic whole-file writer (temp file, then rename). The release record itself is appended through
// releaselog.appendBodies; nothing writes it whole.
export function writeRelease(file, release) {
  writeAtomic(file, `${JSON.stringify(release, null, 2)}\n`);
}
