// Secret content rules and a robust file scanner. A rule reports its id and the line only; the matched text is never kept.
// The scanner reads big files in chunks, decodes UTF-16, reads the printable runs of binary files, and reports a file it
// cannot read (too big, a symbolic link, unreadable) as `unscanned` instead of skipping it quietly.
import fs from 'node:fs';
import path from 'node:path';

export const CHUNK = 1048576;
export const MAX_BYTES = 512 * 1024 * 1024;
export const SECRET_IDS = ['private-key', 'aws-access-key', 'aws-secret', 'password-literal', 'bearer-token', 'github-token', 'slack-token', 'npm-token'];

const RULES = [
  ['private-key', new RegExp(['-----BEGIN ', '(?:[A-Z\\d]+ )*PRIVATE KEY(?: BLOCK)?', '-----'].join(''))],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['aws-secret', /aws_secret_access_key\s*[:=]\s*\S/i],
  // quoted literal (code, json, yaml with quotes), or `password=value` with no space (env and ini files)
  ['password-literal', /(?:password|passwd|secret)["']?\s*[=:]\s*(['"])[^'"\s][^'"]*\1|(?:password|passwd|secret)=[^\s'"$<{(\[=][^\s'"(]*(?=[\s;,)}\]]|$)/i],
  ['bearer-token', /Authorization["']?\s*[:=]\s*["']?Bearer\s+[A-Za-z0-9._~+\/=-]{20,}/i],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
];
// `password = value` and YAML `password: value` are secrets in a config file, only identifiers and types in code, only prose in text.
const CONFIG_STYLE = /(?:password|passwd|secret)\s*[=:]\s+[^\s'"$<{(\[=#][^\s'"(]*(?=\s|$)/i;
const CONFIG_EXT = new Set(['.yml', '.yaml', '.ini', '.cfg', '.conf', '.properties', '.toml', '.env', '.sh', '.bash', '.zsh']);
export const kindOf = (file, isSource = false) => (isSource ? 'source' : CONFIG_EXT.has(path.extname(file).toLowerCase()) ? 'config' : 'text');

export function secretRules(line, kind = 'source') {
  const ids = RULES.filter(([, re]) => re.test(line)).map(([id]) => id);
  if (kind === 'config' && !ids.includes('password-literal') && CONFIG_STYLE.test(line)) ids.push('password-literal');
  return ids;
}

function encodingOf(head) {
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) return 'utf16le-bom';
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) return 'utf16be-bom';
  let nul = 0, odd = 0;
  head.forEach((b, i) => { if (b === 0) { nul++; if (i % 2) odd++; } });
  if (nul === 0) return 'text';
  if (head.length >= 4 && nul >= head.length * 0.3) {
    if (odd >= nul * 0.9) return 'utf16le';
    if (nul - odd >= nul * 0.9) return 'utf16be';
  }
  return 'binary';
}

// Returns {findings: [{rule, line}], unscanned: boolean}.
export function scanFile(full, { kind = 'text', maxBytes = MAX_BYTES } = {}) {
  const found = [];
  const seen = new Set();
  const add = (ids, line) => { for (const id of ids) if (!seen.has(`${id}:${line}`)) { seen.add(`${id}:${line}`); found.push({ rule: id, line }); } };
  let fd;
  try {
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return { findings: [], unscanned: true };
    fd = fs.openSync(full, 'r');
    const head = Buffer.alloc(Math.min(8000, st.size));
    if (head.length) fs.readSync(fd, head, 0, head.length, 0);
    const enc = encodingOf(head);
    const buf = Buffer.alloc(CHUNK);
    let pos = 0, lineNo = 1, rest = '', tail = '';
    if (enc === 'utf16le-bom' || enc === 'utf16be-bom') pos = 2;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      let chunk = buf.subarray(0, n);
      if (enc === 'binary') {
        const text = tail + chunk.toString('latin1');
        for (const m of text.matchAll(/[\x20-\x7e]{8,}/g)) add(secretRules(m[0], 'text'), 1);
        tail = text.slice(-512);
        continue;
      }
      let text;
      if (enc.startsWith('utf16')) {
        const be = enc.startsWith('utf16be');
        const even = n % 2 ? chunk.subarray(0, n - 1) : chunk;
        if (n % 2) pos -= 1;
        chunk = be ? Buffer.from(even).swap16() : even;
        text = chunk.toString('utf16le');
      } else text = chunk.toString('latin1');
      const lines = (rest + text).split('\n');
      rest = lines.pop();
      for (const l of lines) { add(secretRules(l, kind), lineNo); lineNo++; }
      if (rest.length > 2 * CHUNK) { add(secretRules(rest, kind), lineNo); rest = rest.slice(-4096); }
    }
    if (enc !== 'binary') add(secretRules(rest, kind), lineNo);
    return { findings: found, unscanned: false };
  } catch {
    return { findings: [], unscanned: true };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}
