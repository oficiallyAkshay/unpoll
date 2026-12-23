// The release record as an append-only, hash-chained, HMAC-signed log (one JSON entry per line), plus the
// signed stage export. Entry: {seq, prev, body, hmac}. prev is the sha256 of the previous entry (all zeros
// for the first); hmac is HMAC-SHA256 over canonical({seq, prev, body}) under a key read from a file.
// A sidecar <file>.head records the tip (seq and hash), itself signed, so a truncated tail is detected.
// Writers take an O_EXCL lock file (stale: older than 60 s and its pid gone; a stale lock is taken by renaming
// it to a unique name, checking it is the one judged stale, then creating the lock with O_EXCL) and may pass
// the tip they read (expectHead): if the log moved since, nothing is written, so a concurrent stop is never lost.
// Readers retry a bounded number of times when the log and its head file disagree (a writer is between its two
// renames) before they report a truncation.
// The time on an entry is the writer's clock; a caller cannot set it. Limits: whoever holds the key can
// forge anything; whoever can restore both the log and its head file to an older pair can roll back.
// Keep the key and the record where a build session cannot write.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ZERO = '0'.repeat(64);
const STALE_MS = 60000;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const mac = (key, s) => crypto.createHmac('sha256', key).update(s).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const iso = (d) => new Date(d).toISOString();

export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

// The key: from the given path or OSS_RELEASE_KEY_FILE. The file must be mode 600. Never returned in messages.
export function loadKey({ keyFile, env = process.env } = {}) {
  const file = keyFile || env?.OSS_RELEASE_KEY_FILE;
  if (!file) return { key: null, problems: ['no key: pass --key-file or set OSS_RELEASE_KEY_FILE (a file with mode 600)'] };
  let st;
  try { st = fs.statSync(file); } catch { return { key: null, problems: ['cannot read the key file'] }; }
  if (!st.isFile()) return { key: null, problems: ['the key file is not a regular file'] };
  if ((st.mode & 0o777) !== 0o600) return { key: null, problems: ['the key file must have mode 600'] };
  const key = fs.readFileSync(file, 'utf8').trim();
  if (key.length < 16) return { key: null, problems: ['the key must be at least 16 characters'] };
  return { key, problems: [] };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Remove temp files (<name>.<pid>.tmp) left by a writer that died: the pid is gone, or the file is old.
export function cleanStaleTmp(dir, { prefix = '', nowMs = Date.now(), isAlive = alive } = {}) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    const m = /^(.+)\.(\d+)\.tmp$/.exec(n);
    if (!m || !n.startsWith(prefix)) continue;
    try {
      const age = nowMs - fs.statSync(path.join(dir, n)).mtimeMs;
      if (age > STALE_MS || !isAlive(Number(m[2]))) fs.rmSync(path.join(dir, n), { force: true });
    } catch { /* gone already */ }
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const entryHash = (e) => sha(canonical(e));
const entryMac = (key, e) => mac(key, canonical({ seq: e.seq, prev: e.prev, body: e.body }));
const headMac = (key, seq, hash) => mac(key, canonical({ kind: 'head', seq, hash }));
const headPath = (f) => `${f}.head`;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Problems a writer caught between its two renames can cause; an edited or forged entry is never retried.
const RACY = /truncat|head file|head says|entries replaced|head file exists/;

// Read and verify the whole log, retrying a few times when only the head file disagrees with the log.
// Returns {exists, entries, tip:{seq,hash}, problems}.
export function readLog(file, key, { retries = 5, sleep = sleepSync, sleepMs = 20 } = {}) {
  let res = readOnce(file, key);
  for (let i = 0; i < retries && res.problems.length && res.problems.some((p) => RACY.test(p)); i++) {
    sleep(sleepMs);
    res = readOnce(file, key);
  }
  return res;
}

function readOnce(file, key) {
  const fail = (...p) => ({ exists: fs.existsSync(file), entries: [], tip: { seq: 0, hash: ZERO }, problems: p });
  if (!key) return fail('no key: the release record is not read without one');
  cleanStaleTmp(path.dirname(file), { prefix: `${path.basename(file)}.` });
  const hasHead = fs.existsSync(headPath(file));
  if (!fs.existsSync(file)) return hasHead ? fail('the release record is missing but its head file exists (truncated or deleted)') : { exists: false, entries: [], tip: { seq: 0, hash: ZERO }, problems: [] };
  const text = fs.readFileSync(file, 'utf8');
  const raw = text.split('\n');
  if (raw[raw.length - 1] === '') raw.pop();
  const entries = [];
  const problems = [];
  let prev = ZERO;
  for (let i = 0; i < raw.length; i++) {
    let e;
    try { e = JSON.parse(raw[i]); } catch { return fail(`entry ${i + 1} is unreadable (a truncated or edited line)`); }
    if (!e || typeof e !== 'object' || typeof e.body !== 'object' || e.body === null) return fail(`entry ${i + 1} is malformed`);
    if (e.seq !== i + 1) problems.push(`entry ${i + 1}: seq is ${e.seq} (reordered or removed entry; chain broken)`);
    else if (!same(e.prev, prev)) problems.push(`entry ${i + 1}: prev hash does not match the chain`);
    else if (!same(e.hmac, entryMac(key, e))) problems.push(`entry ${i + 1}: hmac does not verify (edited entry or wrong key)`);
    if (problems.length) return fail(...problems);
    entries.push(e);
    prev = entryHash(e);
  }
  const tip = { seq: entries.length, hash: entries.length ? prev : ZERO };
  if (entries.length || hasHead) {
    let head;
    try { head = JSON.parse(fs.readFileSync(headPath(file), 'utf8')); } catch { return fail('the head file is missing or unreadable (tail may be truncated)'); }
    if (!head || !same(head.mac, headMac(key, head.seq, head.hash))) return fail('the head file hmac does not verify');
    if (entries.length < head.seq) return fail(`the record is truncated: head says ${head.seq} entries, found ${entries.length}`);
    if (head.seq > 0 && !same(entryHash(entries[head.seq - 1]), head.hash)) return fail('the head file does not match the chain (entries replaced)');
  }
  return { exists: true, entries, tip, problems: [] };
}

// Derived view: {evidence:[{kind, ref, at, ..., seq}], config, head}. config is the one pinned-at-start entry.
export function deriveRelease(log) {
  const evidence = [];
  let config = null;
  const problems = [];
  for (const e of log.entries) {
    const { type, ...rest } = e.body;
    if (type === 'config') { if (config) problems.push('the record pins its configuration twice'); config = rest; } else if (type === 'evidence') evidence.push({ ...rest, seq: e.seq });
    else problems.push(`entry ${e.seq}: unknown entry type`);
  }
  if (log.entries.length && !config) problems.push('the record has no pinned configuration (soak start was never recorded)');
  return { release: { evidence, config, head: log.tip }, problems };
}

// Take the lock. A live or young lock blocks until waitMs. A stale one (older than 60 s, holder gone) is taken by
// renaming it to a name only this attempt uses: rename is atomic, so of two takers one gets ENOENT. The renamed
// file is then compared with what was judged stale; if it is another taker's fresh lock it is put back with link
// (which cannot overwrite) and this attempt does not hold the lock. Only then is the lock created with O_EXCL.
export function acquireLock(file, { waitMs = 3000, nowMs = () => Date.now(), isAlive = alive, hooks = {} } = {}) {
  const lock = `${file}.lock`;
  const token = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const t0 = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, token }));
      fs.closeSync(fd);
      return { lock, token };
    } catch (e) {
      if (e.code !== 'EEXIST') return { problem: `cannot take the lock: ${e.code || 'error'}` };
    }
    let stale = false; let seen = null;
    try {
      const st = fs.statSync(lock);
      const content = fs.readFileSync(lock, 'utf8');
      let pid = NaN;
      try { pid = JSON.parse(content).pid; } catch { /* unreadable */ }
      stale = nowMs() - st.mtimeMs > STALE_MS && !(Number.isInteger(pid) && isAlive(pid));
      seen = { content, mtimeMs: st.mtimeMs };
    } catch { continue; } // vanished: try again
    if (stale) {
      if (hooks.afterStaleCheck) hooks.afterStaleCheck();
      const mine = `${lock}.take-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      try { fs.renameSync(lock, mine); } catch { continue; } // another taker was first
      let same = false;
      try { same = fs.readFileSync(mine, 'utf8') === seen.content && fs.statSync(mine).mtimeMs === seen.mtimeMs; } catch { /* unreadable: not ours to keep */ }
      if (!same) { try { fs.linkSync(mine, lock); } catch { /* a newer lock exists already */ } }
      try { fs.rmSync(mine, { force: true }); } catch { /* gone */ }
      continue;
    }
    if (Date.now() - t0 >= waitMs) return { problem: 'the release record is locked by another writer; try again' };
    sleepSync(25);
  }
}

function releaseLock(got) {
  try {
    const held = JSON.parse(fs.readFileSync(got.lock, 'utf8'));
    if (held.token === got.token) fs.rmSync(got.lock, { force: true });
  } catch { /* already gone */ }
}

// Append bodies ({type:'evidence'|'config', ...}). The time is `now`. expectHead is the tip the caller read.
export function appendBodies(file, key, bodies, { now = new Date(), expectHead, waitMs, isAlive, nowMs } = {}) {
  if (!key) return { problems: ['no key: the release record is not written without one'] };
  if (!Array.isArray(bodies) || !bodies.length) return { problems: ['nothing to write'] };
  const got = acquireLock(file, { waitMs, isAlive, nowMs });
  if (got.problem) return { problems: [got.problem] };
  try {
    const cur = readLog(file, key, { retries: 0 });
    if (cur.problems.length) return { problems: cur.problems };
    if (expectHead && (expectHead.seq !== cur.tip.seq || expectHead.hash !== cur.tip.hash)) return { problems: ['the release record changed while this command ran (another writer appended); read it again and rerun'] };
    const hasConfig = cur.entries.some((e) => e.body.type === 'config');
    if (bodies.filter((b) => b.type === 'config').length > 1 || (hasConfig && bodies.some((b) => b.type === 'config'))) return { problems: ['the configuration is pinned once at soak start and cannot change'] };
    const entries = [...cur.entries];
    let prev = cur.tip.hash;
    for (const b of bodies) {
      if (!b || (b.type !== 'config' && b.type !== 'evidence')) return { problems: ['entry type must be config or evidence'] };
      const e = { seq: entries.length + 1, prev, body: { ...b, at: iso(now) } };
      e.hmac = entryMac(key, e);
      entries.push(e);
      prev = entryHash(e);
    }
    writeAtomic(file, `${entries.map(canonical).join('\n')}\n`);
    const tip = { seq: entries.length, hash: prev };
    writeAtomic(headPath(file), `${JSON.stringify({ seq: tip.seq, hash: tip.hash, mac: headMac(key, tip.seq, tip.hash) })}\n`);
    return { problems: [], tip };
  } finally {
    releaseLock(got);
  }
}

// Stage export: {package, version, stages} plus hmac over the canonical rest.
export function signExport(obj, key) {
  const { hmac, ...rest } = obj;
  void hmac;
  return { ...rest, hmac: mac(key, canonical(rest)) };
}
export function verifyExport(obj, key) {
  if (!key) return ['no key: the exported stages file is not read without one'];
  if (!obj || typeof obj !== 'object' || typeof obj.hmac !== 'string') return ['the exported stages file has no hmac (export it with --key-file)'];
  const { hmac, ...rest } = obj;
  return same(hmac, mac(key, canonical(rest))) ? [] : ['the exported stages file hmac does not verify (edited file or wrong key)'];
}
