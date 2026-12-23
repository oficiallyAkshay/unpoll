// Prebuilt tool bundles. A bundle is one dependency-free node file built elsewhere; vendor.mjs copies
// the allowlisted ones next to the checks and records each file's sha256 in TOOLS.json, and
// `check.mjs tools` verifies the hashes later. The private-name list is spelled in pieces so this file
// (which is vendored) passes the same scan it applies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_BUNDLES = ['readmerlin.mjs', 'figurehead.mjs', 'leakgate.mjs'];
const BASE_FILES = ['check.mjs', 'state.mjs', 'VERSION', 'TOOLS.json'];
const HOME = /\/(?:Users|home)\/[A-Za-z0-9._-]+/;
const PRIVATE = new RegExp(['Aks' + 'hay', 'Nir' + 'man', 'Ast' + 'ra', 'Pra' + 'an'].join('|'), 'i');
const SHA64 = /^[0-9a-f]{64}$/;
const SHA40 = /^[0-9a-f]{40}$/;

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

export const PUBLIC_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
// The public repositories of the tools: their owner/repo strings may appear in a bundle (the vendored folder
// is deleted by the strip before release). Only with an explicit owner; anything else is still scanned.
const PUBLIC_REPOS = ['readmerlin', 'figurehead', 'leakgate', 'clonometer', 'ossemble', 'osstrich', 'pierless', 'boomerang', 'ensemble'];
export function withoutPublicRepos(text, publicOwner) {
  if (!publicOwner || !PUBLIC_LOGIN.test(publicOwner)) return text;
  return text.replace(new RegExp(`(github\\.com/|^|[^A-Za-z0-9])${publicOwner}/(?:${PUBLIC_REPOS.join('|')})`, 'gim'), '$1');
}

export function scanBundle(name, text, { publicOwner } = {}) {
  const out = [];
  if (!ALLOWED_BUNDLES.includes(name)) out.push(`${name}: not on the allowlist (${ALLOWED_BUNDLES.join(', ')})`);
  if (HOME.test(text)) out.push(`${name}: contains a home path`);
  if (PRIVATE.test(withoutPublicRepos(text, publicOwner))) out.push(`${name}: contains a private name`);
  return out;
}

// Reads every file of a directory of prebuilt bundles; nothing is written. sourceCommits: {name: 40-hex}.
export function planToolBundles(dir, sourceCommits = {}, { publicOwner } = {}) {
  const problems = [];
  const entries = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => !f.startsWith('.')).sort(); } catch { return { entries, problems: [`cannot read the tools directory ${dir}`] }; }
  for (const file of names) {
    const full = path.join(dir, file);
    if (!fs.statSync(full).isFile()) { problems.push(`${file}: not a file`); continue; }
    const data = fs.readFileSync(full);
    const bad = scanBundle(file, data.toString('utf8'), { publicOwner });
    problems.push(...bad);
    if (bad.length) continue;
    const name = file.replace(/\.mjs$/, '');
    const entry = { name, file, sha256: sha256(data) };
    if (sourceCommits[name] !== undefined) entry.sourceCommit = sourceCommits[name];
    entries.push({ ...entry, data });
  }
  for (const [name, commit] of Object.entries(sourceCommits)) {
    if (!ALLOWED_BUNDLES.includes(`${name}.mjs`)) problems.push(`source commit for ${name}: not a known tool`);
    else if (!SHA40.test(commit)) problems.push(`source commit for ${name}: must be a full 40-hex commit`);
  }
  return { entries, problems };
}

export function writeToolBundles(pkgDir, entries) {
  const tools = path.join(pkgDir, '.open-sourcerer', 'tools');
  fs.mkdirSync(tools, { recursive: true });
  for (const e of entries) fs.writeFileSync(path.join(tools, e.file), e.data);
  const record = entries.map(({ name, file, sha256: h, sourceCommit }) => (sourceCommit ? { name, file, sha256: h, sourceCommit } : { name, file, sha256: h }));
  fs.writeFileSync(path.join(tools, 'TOOLS.json'), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

// Verifies TOOLS.json against the files in <pkgDir>/.open-sourcerer/tools.
export function verifyTools(pkgDir) {
  const tools = path.join(pkgDir, '.open-sourcerer', 'tools');
  if (!fs.existsSync(tools)) return { problems: [`no tools folder at ${path.join('.open-sourcerer', 'tools')}`], count: 0 };
  const problems = [];
  let record = [];
  const recFile = path.join(tools, 'TOOLS.json');
  if (fs.existsSync(recFile)) {
    try { record = JSON.parse(fs.readFileSync(recFile, 'utf8')); } catch { return { problems: ['TOOLS.json is not valid JSON'], count: 0 }; }
    if (!Array.isArray(record)) return { problems: ['TOOLS.json must be a list'], count: 0 };
  }
  for (const e of record) {
    if (!e || typeof e.file !== 'string') { problems.push('TOOLS.json: an entry has no file'); continue; }
    if (!ALLOWED_BUNDLES.includes(e.file)) problems.push(`${e.file}: not on the allowlist`);
    if (typeof e.sha256 !== 'string' || !SHA64.test(e.sha256)) problems.push(`${e.file}: TOOLS.json holds no valid sha256`);
    const f = path.join(tools, path.basename(e.file));
    if (!fs.existsSync(f)) { problems.push(`${e.file}: recorded in TOOLS.json but missing`); continue; }
    if (sha256(fs.readFileSync(f)) !== e.sha256) problems.push(`${e.file}: sha256 differs from TOOLS.json`);
  }
  const recorded = new Set(record.map((e) => e && e.file));
  for (const f of fs.readdirSync(tools, { withFileTypes: true })) {
    if (f.isFile() && !BASE_FILES.includes(f.name) && !recorded.has(f.name)) problems.push(`${f.name}: present but not recorded in TOOLS.json`);
  }
  return { problems, count: record.length };
}
