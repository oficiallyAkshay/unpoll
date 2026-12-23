// Stage 5: swap the product from its private copy of a module to the published-to-be package.
import fs from 'node:fs';
import path from 'node:path';

const EXTS = ['.mjs', '.js', '.ts'];
const SKIP_DIRS = new Set(['node_modules', '.git']);
const SPEC = /((?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*))(['"])([^'"\n]+)\2/g;
const DAY = 86400000;
const posix = (p) => p.split(path.sep).join('/');

function sourceFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(full, base, out);
    else if (EXTS.includes(path.extname(e.name))) out.push(posix(path.relative(base, full)));
  }
  return out.sort();
}

function inModule(rel, mod) {
  return rel === mod || rel.startsWith(`${mod}/`) || EXTS.some((e) => rel + e === mod || `${rel}/index${e}` === mod);
}

// Resolve a relative specifier written in `file` to a path relative to the product root.
function resolveSpec(file, spec) {
  if (!spec.startsWith('.')) return null;
  return posix(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
}

function scan(productDir, moduleRelPath, visit) {
  const mod = posix(path.normalize(moduleRelPath)).replace(/\/$/, '');
  for (const file of sourceFiles(productDir)) {
    if (inModule(file, mod)) continue;
    const lines = fs.readFileSync(path.join(productDir, file), 'utf8').split('\n');
    visit(file, lines, (spec) => { const r = resolveSpec(file, spec); return r !== null && inModule(r, mod) ? r : null; });
  }
}

export function findPrivateImports(productDir, moduleRelPath) {
  const out = [];
  scan(productDir, moduleRelPath, (file, lines, hit) => {
    lines.forEach((l, i) => {
      for (const m of l.matchAll(SPEC)) if (hit(m[3])) { out.push({ file, line: i + 1 }); break; }
    });
  });
  return out;
}

// map: path (relative to the product root, as written or resolved) -> subpath export name.
export function rewriteImports(productDir, moduleRelPath, packageName, map = {}) {
  const changed = [];
  scan(productDir, moduleRelPath, (file, lines, hit) => {
    let touched = false;
    const next = lines.map((l) => l.replace(SPEC, (all, pre, q, spec) => {
      const r = hit(spec);
      if (!r) return all;
      const key = [r, ...EXTS.map((e) => r + e), ...EXTS.map((e) => `${r}/index${e}`)].find((k) => k in map);
      touched = true;
      return `${pre}${q}${key ? `${packageName}/${map[key]}` : packageName}${q}`;
    }));
    if (touched) { fs.writeFileSync(path.join(productDir, file), next.join('\n')); changed.push(file); }
  });
  return changed;
}

const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;
const GIT_COMMIT = /^(?:git\+[a-z]+:\/\/|git:\/\/|github:|gitlab:|bitbucket:)[^#\s]+#[0-9a-f]{40}$/;
const TARBALL = /^file:[^\s]+\.tgz$/;

export function checkSwap(productPkg, packageName) {
  const groups = ['dependencies', 'devDependencies', 'optionalDependencies'];
  const found = groups.map((g) => productPkg[g]?.[packageName]).find((v) => v !== undefined);
  if (found === undefined) return [`${packageName} is not a dependency of the product`];
  if (EXACT.test(found) || GIT_COMMIT.test(found) || TARBALL.test(found)) return [];
  return [`${packageName} must be an exact version, a full 40-hex git commit or a file: .tgz path, found ${found}`];
}

export function checkDeletion(state, { productRunDaysRequired = 3 } = {}) {
  const all = Object.values(state.stages || {}).flatMap((s) => s.evidence || []);
  const of = (k) => all.filter((e) => e.kind === k).map((e) => ({ ...e, t: Date.parse(e.at) })).filter((e) => !Number.isNaN(e.t));
  const out = [];
  // v2: all three passes are required; swap-suite-pass is an alias of product-suite-pass.
  if (!of('package-suite-pass').length) out.push('no package-suite-pass evidence: the package suite has not passed');
  if (!of('product-suite-pass').length && !of('swap-suite-pass').length) out.push('no product-suite-pass evidence: the product suites have not passed with the package');
  if (!of('consumer-test-pass').length) out.push('no consumer-test-pass evidence: the consumer test has not passed');
  const runs = of('production-run').map((e) => e.t).sort((a, b) => a - b);
  if (!runs.length) out.push('no production-run evidence');
  else {
    const days = (runs[runs.length - 1] - runs[0]) / DAY;
    if (days < productRunDaysRequired) out.push(`production-run evidence spans ${days.toFixed(1)} days, needs ${productRunDaysRequired} days`);
    if (of('regression').some((e) => e.t > runs[runs.length - 1])) out.push('a regression is recorded after the last production-run');
  }
  return out;
}
