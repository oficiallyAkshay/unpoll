// Public-surface extraction and diff for an npm package.
// Surface = exports map (flattened) + exported names and function signatures
// read from the entry files the map points at. Text-based on purpose: no deps.
import fs from 'node:fs';
import path from 'node:path';
import { parse, bumpBetween, atLeast } from './semver.mjs';

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
}

function balanced(src, openIdx) {
  // src[openIdx] === '('; return index of matching ')'
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function splitTop(s) {
  const out = []; let depth = 0, cur = '';
  for (const c of s) {
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

export function parseParams(text) {
  return splitTop(text).map((p, i) => {
    const rest = p.startsWith('...');
    const optional = rest || /=/.test(p.replace(/[([{][^)\]}]*[)\]}]/g, ''));
    let name = p.replace(/^\.\.\./, '').split('=')[0].trim();
    if (/^[[{]/.test(name)) name = `$${i}`; // destructured: position only
    return { name, optional, rest };
  });
}

function readFileSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function resolveRel(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const c of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

// Returns { name: signature } for one file (following relative re-exports).
export function exportsOfFile(file, seen = new Set()) {
  if (seen.has(file)) return {};
  seen.add(file);
  const raw = readFileSafe(file);
  if (raw == null) return {};
  const src = stripComments(raw);
  const api = {};
  let m;

  const fnRe = /export\s+(default\s+)?(async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(/g;
  while ((m = fnRe.exec(src))) {
    const open = m.index + m[0].length - 1;
    const close = balanced(src, open);
    const name = m[1] ? 'default' : m[3];
    api[name] = { kind: 'function', params: parseParams(src.slice(open + 1, close)) };
  }

  const arrowRe = /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*\*?\s*[\w$]*\s*)?\(/g;
  while ((m = arrowRe.exec(src))) {
    const open = m.index + m[0].length - 1;
    const close = balanced(src, open);
    const after = src.slice(close + 1, close + 12);
    if (/^\s*=>/.test(after) || /function/.test(m[0])) {
      api[m[1]] = { kind: 'function', params: parseParams(src.slice(open + 1, close)) };
    }
  }
  const singleArrow = /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/g;
  while ((m = singleArrow.exec(src))) {
    api[m[1]] = { kind: 'function', params: parseParams(m[2]) };
  }
  const valRe = /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  while ((m = valRe.exec(src))) if (!api[m[1]]) api[m[1]] = { kind: 'value', params: [] };

  const classRe = /export\s+(default\s+)?class\s+([A-Za-z_$][\w$]*)?[^{]*\{/g;
  while ((m = classRe.exec(src))) {
    const name = m[1] ? 'default' : m[2];
    let params = [];
    const body = src.slice(m.index + m[0].length);
    const ctor = /(?:^|[\s;}])constructor\s*\(/.exec(body);
    if (ctor) {
      const open = ctor.index + ctor[0].length - 1;
      params = parseParams(body.slice(open + 1, balanced(body, open)));
    }
    api[name] = { kind: 'class', params };
  }

  const dflt = /export\s+default\s+(?!function|class|async)([A-Za-z_$][\w$]*)\s*;?/g;
  while ((m = dflt.exec(src))) if (!api.default) api.default = { kind: 'value', params: [] };

  const listRe = /export\s*\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?/g;
  while ((m = listRe.exec(src))) {
    const target = m[2] && m[2].startsWith('.') ? resolveRel(file, m[2]) : null;
    const targetApi = target ? exportsOfFile(target, seen) : {};
    for (const part of m[1].split(',').map((x) => x.trim()).filter(Boolean)) {
      const [local, alias] = part.split(/\s+as\s+/).map((x) => x.trim());
      const exported = alias || local;
      api[exported] = (target && targetApi[local]) || api[local] || { kind: 'value', params: [] };
    }
  }

  const starRe = /export\s*\*\s*from\s*['"]([^'"]+)['"]/g;
  while ((m = starRe.exec(src))) {
    const target = m[1].startsWith('.') ? resolveRel(file, m[1]) : null;
    if (target) Object.assign(api, exportsOfFile(target, seen));
  }
  const nsRe = /export\s*\*\s*as\s+([\w$]+)\s*from/g;
  while ((m = nsRe.exec(src))) api[m[1]] = { kind: 'namespace', params: [] };

  return api;
}

// Flatten a package.json exports field into { subpath: { condition: target } }.
export function flattenExports(pkg) {
  const out = {};
  let ex = pkg.exports;
  if (ex === undefined) {
    const main = pkg.module || pkg.main || 'index.js';
    return { '.': { default: main.startsWith('./') ? main : `./${main}` } };
  }
  if (typeof ex === 'string' || Array.isArray(ex) || !Object.keys(ex).some((k) => k.startsWith('.'))) ex = { '.': ex };
  const walk = (val, cond) => {
    if (typeof val === 'string') return { [cond]: val };
    if (Array.isArray(val)) return Object.assign({}, ...val.map((v) => walk(v, cond)));
    if (val && typeof val === 'object') {
      return Object.assign({}, ...Object.entries(val).map(([k, v]) => walk(v, cond === 'default' ? k : `${cond}+${k}`)));
    }
    return {};
  };
  for (const [sub, val] of Object.entries(ex)) out[sub] = walk(val, 'default');
  return out;
}

const CODE_EXT = /\.(?:[cm]?js)$/;

export function surfaceOf(pkgDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const map = flattenExports(pkg);
  const api = {};
  for (const [sub, conds] of Object.entries(map)) {
    api[sub] = {};
    for (const target of Object.values(conds)) {
      if (!CODE_EXT.test(target) || target.includes('*')) continue;
      Object.assign(api[sub], exportsOfFile(path.join(pkgDir, target)));
    }
  }
  return { name: pkg.name, version: pkg.version, exports: map, api };
}

function compareSig(a, b) {
  if (a.kind !== b.kind) return { level: 'breaking', why: `${a.kind} -> ${b.kind}` };
  const req = (s) => s.params.filter((p) => !p.optional).length;
  const pos = (s) => s.params.filter((p) => !p.rest).length;
  const hasRest = (s) => s.params.some((p) => p.rest);
  if (req(b) > req(a)) return { level: 'breaking', why: 'more required parameters' };
  if (pos(b) < pos(a) && !hasRest(b)) return { level: 'breaking', why: 'parameters removed' };
  if (hasRest(a) && !hasRest(b)) return { level: 'breaking', why: 'rest parameter removed' };
  if (pos(b) > pos(a) || req(b) < req(a) || (!hasRest(a) && hasRest(b))) return { level: 'additive', why: 'optional parameters added' };
  const names = (s) => s.params.map((p) => p.name).join(',');
  if (names(a) !== names(b)) return { level: 'cosmetic', why: 'parameter names changed' };
  return null;
}

export function diffSurface(before, after) {
  const breaking = [], additive = [], cosmetic = [];
  const subs = new Set([...Object.keys(before.exports), ...Object.keys(after.exports)]);
  for (const s of subs) {
    if (!(s in after.exports)) { breaking.push(`exports "${s}" removed`); continue; }
    if (!(s in before.exports)) { additive.push(`exports "${s}" added`); continue; }
    const a = before.exports[s], b = after.exports[s];
    for (const c of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(c in b)) breaking.push(`exports "${s}" condition ${c} removed`);
      else if (!(c in a)) additive.push(`exports "${s}" condition ${c} added`);
      else if (a[c] !== b[c]) cosmetic.push(`exports "${s}" condition ${c} retargeted`);
    }
    const x = before.api[s] || {}, y = after.api[s] || {};
    for (const n of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (!(n in y)) breaking.push(`${s} ${n} removed`);
      else if (!(n in x)) additive.push(`${s} ${n} added`);
      else {
        const r = compareSig(x[n], y[n]);
        if (r) ({ breaking, additive, cosmetic })[r.level].push(`${s} ${n}: ${r.why}`);
      }
    }
  }
  return { breaking, additive, cosmetic };
}

// Smallest bump that honestly describes the diff. Before 1.0.0 a breaking
// change needs a minor and an addition needs a patch (0.x convention).
export function requiredBump(diff, fromVersion) {
  const pre1 = parse(fromVersion).major === 0;
  if (diff.breaking.length) return pre1 ? 'minor' : 'major';
  if (diff.additive.length) return pre1 ? 'patch' : 'minor';
  return 'patch';
}

// Fails (ok:false) when the bump taken understates the change.
export function checkBump(before, after) {
  const diff = diffSurface(before, after);
  const taken = bumpBetween(before.version, after.version);
  const need = requiredBump(diff, before.version);
  const problems = [];
  if (taken === 'downgrade') problems.push('version went backwards');
  else if (taken === 'none') problems.push('version not bumped');
  else if (!atLeast(taken, need)) {
    problems.push(`bump ${before.version} -> ${after.version} is ${taken}, change needs at least ${need}`);
  }
  return { ok: problems.length === 0, taken, need, diff, problems };
}
