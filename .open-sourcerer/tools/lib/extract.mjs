// Stage 1/2 helper: how ready is one directory of a bigger repository to be taken out as a package.
// Pure reads. Findings for anything that could hold a secret carry rule id, file and line only, never the matched text.
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { scanFile, secretRules, kindOf, SECRET_IDS, MAX_BYTES } from './secrets.mjs';

const SRC = new Set(['.mjs', '.js', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx']);
// The vendored checks of a package (.open-sourcerer) are tooling, not the module's own code.
const SKIP = new Set(['node_modules', '.git']);
const BUILTINS = new Set(builtinModules);
// Languages without an import parser are still read as text for leaks; Python and shell also get an outside-import check.
const SH = new Set(['.sh', '.bash', '.zsh']);
const CODE_LANG = new Set(['.swift', '.rb', '.go', '.rs', '.java', '.kt', '.kts', '.c', '.h', '.cc', '.cpp', '.hpp', '.m', '.mm', '.php', '.lua', '.pl', '.r', '.scala', '.cs', '.dart', '.ex', '.exs', '.zig', '.clj', '.hs', '.erl', '.sql', '.ps1']);
const DOC = new Set(['.md', '.markdown', '.rst']);
const PY_STD = new Set('abc argparse array ast asyncio base64 binascii bisect builtins calendar cmath codecs collections concurrent configparser contextlib copy csv ctypes dataclasses datetime decimal difflib email enum errno fcntl fnmatch fractions functools gc getpass glob gzip hashlib heapq hmac html http importlib inspect io ipaddress itertools json keyword locale logging lzma math mimetypes multiprocessing numbers operator os pathlib pickle platform pprint queue random re secrets select shlex shutil signal socket sqlite3 ssl stat string struct subprocess sys tempfile textwrap threading time timeit tokenize traceback types typing unicodedata unittest urllib uuid warnings weakref xml zipfile zlib'.split(' '));
const GENERIC = new Set(['index', 'main', 'mod', 'init', '__init__', 'utils', 'util', 'types', 'readme', 'test', 'tests', 'spec', 'config', 'constants', 'helpers', 'common']);
const TEST_NAME = /(^|[._-])(test|tests|spec)([._-]|$)/i;
const TEST_DIR = /^(tests?|__tests__|specs?)$/i;
const PY_FROM = /^\s*from\s+(\.*)([\w.]*)\s+import\b/;
const PY_IMPORT = /^\s*import\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)/;
const SH_SOURCE = /^\s*(?:source|\.)\s+(\S.*)$/;
const SH_DIRNAME = /\$\(\s*dirname\s+"?\$(?:0|\{BASH_SOURCE\[0\]\})"?\s*\)"?\/([^\s"';&|]+)/;
const ENV_OTHER = [/\bos\.environ(?:\.get)?\s*[\[(]\s*(['"])(\w+)\1/g, /\bos\.getenv\(\s*(['"])(\w+)\1/g, /environment\[\s*"(\w+)"\s*\]/g, /\bENV\[\s*(['"])(\w+)\1\s*\]/g, /os\.Getenv\(\s*"(\w+)"/g];
const posix = (p) => p.split(path.sep).join('/');

const SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;
const HOME = /\/Users\/[\w.-]+|\/home\/[\w.-]+|[A-Za-z]:\\Users\\|(['"`])~\//;
const ABS = /(['"`])\/(?:[\w.@-]+\/)+[\w.@-]*\1/;
const URL_RE = /https?:\/\/[^\s'"`)]+/;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}/;
const IP = /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])/;
const LONG = /(?<![\w/.-])[A-Za-z0-9_+=-]{32,}(?![\w/.-])/g;
const PREFIXED = /\b(?:sk|ghp|gho|ghs|xox[bap]|AKIA)[-_A-Za-z0-9]{16,}/;
const ENV_DOT = /\bprocess\.env\.([A-Za-z_]\w*)/g;
const ENV_IDX = /\bprocess\.env\[\s*(['"])([A-Za-z_]\w*)\1\s*\]/g;
const ENV_DESTRUCT = /\{([^}]*)\}\s*=\s*process\.env\b/;
const ENV_GET = /\bDeno\.env\.get\(\s*(['"])([A-Za-z_]\w*)\1/g;
const PORT = /(?:(?:^|[^A-Za-z])port\w*|[a-z]Port\w*)\s*[:=]\s*\d{2,5}\b/i;
const THRESHOLD = /\b\w*(?:timeout|threshold|limit|max|min|interval|retries|ttl|delay|budget)\w*\s*[:=]\s*\d/i;
const PATHLIT = /(['"`])(?:\.{1,2}\/[^'"`\n]*|[^'"`\n]*\.(?:json|ya?ml|toml|db|sqlite|log|csv))\1/;

// node_modules and .git are skipped at any depth; the vendored tools folder (.open-sourcerer) only at the root of the module.
function walk(dir, base, out = [], root = dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    if (e.name === '.open-sourcerer' && dir === root) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out, root);
    else out.push(posix(path.relative(base, full)));
  }
  return out.sort();
}

// The text of a plain source file, or null when it is large, UTF-16, binary, a link or unreadable (then it is scanned for secrets only).
function readPlainSource(full, limit = 1000000) {
  try {
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile() || st.size > limit) return null;
    const buf = fs.readFileSync(full);
    const head = buf.subarray(0, 8000);
    if (head.includes(0) || (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) return null;
    return buf.toString('utf8');
  } catch { return null; }
}

const pkgName = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
const isComment = (l) => /^\s*(\/\/|\*|\/\*)/.test(l);
const hasLongToken = (l) => [...l.matchAll(LONG)].some((m) => /[A-Za-z]/.test(m[0]) && /\d/.test(m[0]));


// Test files outside the module that are named after one of its files or import it. A hint: nothing is counted from it
// unless the caller names the directory.
function findTestsElsewhere(repoDir, mod, moduleFiles, isFile) {
  if (mod === '.') return [];
  const stemOf = (f) => path.posix.basename(f).replace(/\.[^.]*$/, '').toLowerCase();
  const bases = new Set(moduleFiles.filter((f) => !TEST_NAME.test(path.posix.basename(f))).map(stemOf).filter((b) => b.length >= 3 && !GENERIC.has(b)));
  const dirName = path.posix.basename(mod).replace(/\.[^.]*$/, '').toLowerCase();
  if (dirName.length >= 3 && !GENERIC.has(dirName)) bases.add(dirName);
  if (!bases.size) return [];
  const inModule = (f) => f === mod || f.startsWith(`${mod}/`);
  const candidates = [];
  const seen = { n: 0 };
  const visit = (dir, rel, inTestDir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name) || seen.n > 20000) continue;
      if (e.name === '.open-sourcerer' && rel === '') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!inModule(r)) visit(path.join(dir, e.name), r, inTestDir || TEST_DIR.test(e.name)); continue; }
      seen.n++;
      if (inModule(r) || e.isSymbolicLink()) continue;
      if (TEST_NAME.test(e.name.replace(/\.[^.]*$/, '') + '.') || inTestDir) candidates.push(r);
    }
  };
  visit(repoDir, '', false);
  const stripTest = (stem) => stem.replace(/(^|[._-])(test|tests|spec)(?=[._-]|$)/gi, '').replace(/^[._-]+|[._-]+$/g, '').toLowerCase();
  const out = [];
  for (const file of candidates) {
    const stem = path.posix.basename(file).replace(/\.[^.]*$/, '');
    const stripped = stripTest(stem);
    if (stripped && (bases.has(stripped) || [...bases].some((b) => b.length >= 4 && stripped.includes(b)))) { out.push({ file, reason: 'name' }); continue; }
    const text = readPlainSource(path.join(repoDir, file));
    if (text === null) continue;
    const hits = (spec) => spec.split(/[\/\\.]/).some((s) => s && bases.has(s.toLowerCase()) && (s.length >= 4 || s.toLowerCase() === dirName));
    let ref = false;
    for (const l of text.split('\n')) {
      for (const m of l.matchAll(SPEC)) {
        const spec = m[2];
        if (spec.startsWith('.')) {
          const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
          if (inModule(target) || (isFile && [...SRC].some((e) => target + e === mod))) ref = true;
        } else if (hits(spec)) ref = true;
      }
      const pf = PY_FROM.exec(l);
      if (pf) {
        if (pf[1]) {
          const ups = Array(pf[1].length - 1).fill('..');
          const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(file), ...ups, pf[2].split('.').join('/'))));
          if (inModule(target)) ref = true;
        } else if (hits(pf[2])) ref = true;
      }
      const pi = PY_IMPORT.exec(l);
      if (pi && pi[1].split(',').some((x) => hits(x.trim().split(/\s+/)[0]))) ref = true;
      if (ref) break;
    }
    if (ref) out.push({ file, reason: 'imp' + 'ort' }); // spelled in two parts: the vendor scan reads quoted words after `import` as specifiers
  }
  return out.sort((a, b) => a.file.localeCompare(b.file)).slice(0, 500);
}

export function analyzeModule(repoDir, modulePath, { maxBytes = MAX_BYTES, testsDir } = {}) {
  const mod = posix(path.normalize(modulePath)).replace(/\/$/, '');
  const root = mod === '.';
  const within = (t) => t === mod || t.startsWith(`${mod}/`) || (root && !t.startsWith('..'));
  const abs = path.join(repoDir, mod);
  if (!fs.existsSync(abs)) throw new Error(`module not found: ${mod}`);
  const isFile = fs.statSync(abs).isFile();
  const files = isFile ? [mod] : walk(abs, repoDir, [], abs).filter((f) => root || f.startsWith(`${mod}/`));
  const sources = files.filter((f) => SRC.has(path.extname(f)));

  const outsideImports = [];
  const depMap = new Map();
  const findings = [];
  const envVars = [];
  const settings = [];
  let lineCount = 0;

  // Secrets only: for files that are not plain source text (large, UTF-16, binary, links, unreadable).
  const secretsOnly = (file, kind) => {
    const r = scanFile(path.join(repoDir, file), { kind, maxBytes });
    if (r.unscanned) findings.push({ rule: 'unscanned', file, line: 0 });
    for (const f of r.findings) findings.push({ rule: f.rule, file, line: f.line });
  };

  for (const file of sources) {
    const plain = readPlainSource(path.join(repoDir, file), Math.min(maxBytes, 1000000));
    if (plain === null) { secretsOnly(file, 'source'); continue; }
    const lines = plain.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    lineCount += lines.length;
    lines.forEach((l, i) => {
      const n = i + 1;
      const at = { file, line: n };
      const rules = new Set();
      const kinds = new Set();
      if (!isComment(l)) {
        for (const m of l.matchAll(SPEC)) {
          const spec = m[2];
          if (spec.startsWith('.')) {
            const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
            if (!(within(target) || (isFile && [...SRC].some((e) => target + e === mod)))) outsideImports.push({ ...at, target });
          } else if (!spec.startsWith('/')) {
            const name = pkgName(spec.replace(/^node:/, ''));
            const d = depMap.get(name) || { name, builtin: spec.startsWith('node:') || BUILTINS.has(name), uses: [] };
            d.uses.push(at);
            depMap.set(name, d);
          }
        }
      }
      if (HOME.test(l)) rules.add('home-path');
      else if (ABS.test(l)) rules.add('absolute-path');
      if (URL_RE.test(l)) { rules.add('url'); kinds.add('url'); }
      if (EMAIL.test(l)) rules.add('email');
      if (IP.test(l)) rules.add('ip-address');
      if (PREFIXED.test(l) || hasLongToken(l)) rules.add('token-like');
      for (const id of secretRules(l)) rules.add(id);
      for (const re of [ENV_DOT, ENV_IDX, ENV_GET]) for (const m of l.matchAll(re)) { envVars.push({ name: m[2] || m[1], ...at }); rules.add('env-read'); }
      const d = l.match(ENV_DESTRUCT);
      if (d) for (const part of d[1].split(',')) {
        const name = part.split(':')[0].split('=')[0].trim();
        if (/^[A-Za-z_]\w*$/.test(name)) { envVars.push({ name, ...at }); rules.add('env-read'); }
      }
      for (const rule of rules) findings.push({ rule, ...at });
      const importLine = /\b(?:from|import|require)\b/.test(l);
      if (PORT.test(l)) kinds.add('port');
      else if (THRESHOLD.test(l)) kinds.add('threshold');
      if (!importLine && (PATHLIT.test(l) || rules.has('absolute-path') || rules.has('home-path'))) kinds.add('path');
      for (const kind of kinds) settings.push({ kind, ...at });
    });
  }

  // Every other file is read as text: leak rules, the secret rules, env reads; Python and shell also get an outside-import
  // check. Languages without an import parser are counted and reported as not parsed.
  const lang = new Map();
  let parsedExtra = 0;
  let unparsedCode = 0;
  let docFiles = 0;
  const addDep = (name, builtin, at) => { const d = depMap.get(name) || { name, builtin, uses: [] }; d.uses.push(at); depMap.set(name, d); };
  for (const file of files.filter((f) => !SRC.has(path.extname(f)))) {
    const ext = path.extname(file).toLowerCase();
    const isPy = ext === '.py', isSh = SH.has(ext), isCode = isPy || isSh || CODE_LANG.has(ext), isDoc = DOC.has(ext);
    const plain = readPlainSource(path.join(repoDir, file), Math.min(maxBytes, 1000000));
    if (plain === null) { secretsOnly(file, kindOf(file)); continue; }
    const lines = plain.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (isPy || isSh) { parsedExtra++; lineCount += lines.length; }
    else if (CODE_LANG.has(ext)) {
      unparsedCode++;
      lineCount += lines.length;
      const e = lang.get(ext) || { ext: ext.slice(1), files: 0, lines: 0 };
      e.files++; e.lines += lines.length; lang.set(ext, e);
    } else if (isDoc) {
      docFiles++;
      const e = lang.get(ext) || { ext: ext.slice(1), files: 0, lines: 0, doc: true };
      e.files++; e.lines += lines.length; lang.set(ext, e);
    }
    const kind = isCode ? 'source' : kindOf(file);
    lines.forEach((l, i) => {
      const at = { file, line: i + 1 };
      const rules = new Set();
      if (HOME.test(l)) rules.add('home-path');
      if (EMAIL.test(l)) rules.add('email');
      if (IP.test(l)) rules.add('ip-address');
      if (isCode && (PREFIXED.test(l) || hasLongToken(l))) rules.add('token-like');
      for (const id of secretRules(l, kind)) rules.add(id);
      if (isCode) for (const re of ENV_OTHER) for (const m of l.matchAll(re)) { envVars.push({ name: m[m.length - 1] && /^\w+$/.test(m[m.length - 1]) ? m[m.length - 1] : m[1], ...at }); rules.add('env-read'); }
      if (isPy && !/^\s*#/.test(l)) {
        const pf = PY_FROM.exec(l);
        if (pf) {
          if (pf[1]) {
            const ups = Array(pf[1].length - 1).fill('..');
            const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(file), ...ups, pf[2].split('.').join('/'))));
            if (!within(target)) outsideImports.push({ ...at, target });
          } else if (pf[2]) { const top = pf[2].split('.')[0]; addDep(top, PY_STD.has(top), at); }
        } else {
          const pi = PY_IMPORT.exec(l);
          if (pi) for (const part of pi[1].split(',')) { const top = part.trim().split(/\s+/)[0].split('.')[0]; if (top) addDep(top, PY_STD.has(top), at); }
        }
      }
      if (isSh && !/^\s*#/.test(l)) {
        const m = SH_SOURCE.exec(l);
        if (m) {
          const dn = SH_DIRNAME.exec(m[1]);
          const rel = dn ? dn[1] : m[1].replace(/^["']/, '').split(/[\s"';&|]/)[0];
          if (rel.startsWith('./') || rel.startsWith('../')) {
            const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(file), rel)));
            if (!within(target)) outsideImports.push({ ...at, target });
          }
        }
      }
      for (const rule of rules) findings.push({ rule, ...at });
    });
  }
  const parsedCount = sources.length + parsedExtra;
  const partial = unparsedCode > 0 || (parsedCount === 0 && docFiles > 0);
  const languagesNotParsed = [...lang.values()].filter((e) => !e.doc || parsedCount === 0).map(({ ext, files: f, lines: n }) => ({ ext, files: f, lines: n })).sort((x, y) => y.files - x.files || x.ext.localeCompare(y.ext));
  const sizeFiles = parsedCount + unparsedCode;

  const testFiles = files.filter((f) => /\.(test|spec)\./.test(path.posix.basename(f)) || /(^|\/)test_[^/]*\.py$|_test\.py$/.test(f));
  const testsElsewhere = isFile && false ? [] : findTestsElsewhere(repoDir, mod, files, isFile);
  let counted = [];
  if (testsDir !== undefined) {
    const resolved = path.resolve(repoDir, testsDir);
    const rel = posix(path.relative(path.resolve(repoDir), resolved));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory() || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`tests dir not found or outside the repository: ${testsDir}`);
    counted = testsElsewhere.filter((x) => rel === '' || x.file === rel || x.file.startsWith(`${rel}/`));
    var testsDirRel = rel || '.';
  }
  const outsideDistinct = new Set(outsideImports.map((x) => x.target)).size;
  const count = (rule) => findings.filter((f) => f.rule === rule).length;
  const numbers = {
    outsideImports: outsideImports.length,
    outsideDistinct,
    dependencies: depMap.size,
    leakFindings: count('home-path') + count('email') + count('ip-address') + count('token-like') + count('unscanned') + SECRET_IDS.reduce((n, id) => n + count(id), 0),
    tests: testFiles.length + counted.length,
    testsElsewhere: testsElsewhere.length,
  };
  let verdict = 'ready';
  if (partial) verdict = numbers.leakFindings > 0 || sizeFiles === 0 ? 'needs-work' : 'ready'; // leak rules and size only
  else if (outsideDistinct > 3) verdict = 'entangled';
  else if (numbers.outsideImports > 0 || numbers.leakFindings > 0 || numbers.tests === 0) verdict = 'needs-work';

  return {
    module: mod,
    outsideImports,
    outsideDistinct,
    dependencies: [...depMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    findings,
    envVars,
    tests: { files: testFiles, counted, dir: testsDir === undefined ? null : testsDirRel },
    testsElsewhere,
    partial,
    languagesNotParsed,
    hasPackageJson: !isFile && files.includes(root ? 'package.json' : `${mod}/package.json`),
    size: { files: sizeFiles, lines: lineCount },
    settings,
    verdict,
    numbers,
  };
}

export function formatReport(r) {
  const out = [];
  const rules = {};
  for (const f of r.findings) (rules[f.rule] ||= []).push(f.rule === 'unscanned' ? f.file : `${f.file}:${f.line}`);
  out.push(`module ${r.module}: ${r.size.files} file(s), ${r.size.lines} line(s); package.json ${r.hasPackageJson ? 'yes' : 'no'}; ${r.tests.files.length} test file(s)`);
  out.push(`outside imports: ${r.numbers.outsideImports} (${r.outsideDistinct} distinct)`);
  for (const x of r.outsideImports) out.push(`  ${x.file}:${x.line} -> ${x.target}`);
  const ext = r.dependencies.filter((d) => !d.builtin).map((d) => d.name);
  const bi = r.dependencies.filter((d) => d.builtin).map((d) => d.name);
  out.push(`dependencies: ${ext.join(', ') || 'none'}; built-ins: ${bi.join(', ') || 'none'}`);
  for (const [rule, at] of Object.entries(rules)) if (rule !== 'env-read') out.push(`${rule}: ${at.join(' ')}`);
  if (r.envVars.length) out.push(`env reads: ${r.envVars.map((v) => `${v.name}@${v.file}:${v.line}`).join(' ')}`);
  if (r.settings.length) out.push(`settings candidates: ${r.settings.map((s) => `${s.kind}@${s.file}:${s.line}`).join(' ')}`);
  if (r.tests.dir !== null && r.tests.dir !== undefined) out.push(`tests elsewhere counted from ${r.tests.dir}: ${r.tests.counted.length} file(s)`);
  else if (r.testsElsewhere.length) {
    const names = r.testsElsewhere.map((x) => x.file);
    out.push(`tests elsewhere (hint): ${names.length} file(s): ${names.slice(0, 10).join(', ')}${names.length > 10 ? ', ...' : ''}; pass --tests-dir <path> to count them`);
  }
  if (r.languagesNotParsed.length) {
    out.push(`languages: not parsed (${r.languagesNotParsed.map((l) => l.ext).join(', ')})`);
    for (const l of r.languagesNotParsed) out.push(`  ${l.ext}: ${l.files} file(s), ${l.lines} line(s)`);
  }
  const n = r.numbers;
  if (r.partial) out.push(`verdict: ${r.verdict} (partial: from leak rules and size only; leak findings ${n.leakFindings}, ${r.size.files} file(s), tests ${n.tests})`);
  else out.push(`verdict: ${r.verdict} (outside imports ${n.outsideImports}, distinct ${n.outsideDistinct}, leak findings ${n.leakFindings}, tests ${n.tests})`);
  return out.join('\n');
}
