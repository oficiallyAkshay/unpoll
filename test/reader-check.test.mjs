// docs/reader-check.md is the committed result of the message readers' check: one table for each reader, a row
// for each rule. This test keeps it honest: every rule is there, every row passes and names a test that exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const doc = readFileSync(new URL('docs/reader-check.md', root), 'utf8');

const RULES = {
  imessage: [1, 2, 3, 4, 5, 6, 7, 8, 9, 13, 14, 15, 16],
  whatsapp: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
};

function testNames(file) {
  const text = readFileSync(new URL(file, root), 'utf8');
  const names = [];
  for (const m of text.matchAll(/\btest\(\s*(["`])((?:\\.|(?!\1).)*)\1/gs)) names.push(m[2]);
  return names;
}

const exists = (name, names) => names.some((n) => n === name || (n.includes('${') && new RegExp(`^${n.replace(/[.*+?^()|[\]\\]/g, '\\$&').replace(/\$\{[^}]*\}/g, '.+')}$`).test(name)));

function tables() {
  const out = {};
  for (const reader of Object.keys(RULES)) {
    const start = doc.indexOf(`(\`packages/${reader}/test/${reader}.test.mjs\`)`);
    assert.ok(start >= 0, `no table for ${reader}`);
    const rows = [];
    for (const line of doc.slice(start).split('\n').slice(1)) {
      if (line.startsWith('## ') || line.startsWith('Open faults')) break;
      const cells = line.split('|').map((c) => c.trim());
      if (/^\d+$/.test(cells[1] ?? '')) rows.push({ rule: Number(cells[1]), result: cells[3], tests: cells[4].split('; ') });
    }
    out[reader] = rows;
  }
  return out;
}

test('the reader check names the packed commit and ends with no open fault', () => {
  assert.match(doc, /^Packed commit: `[0-9a-f]{40}`$/m);
  assert.ok(doc.trimEnd().endsWith('Open faults: none'));
});

test('the reader check gives each rule a pass and a test that exists, for each reader it applies to', () => {
  const t = tables();
  for (const [reader, rules] of Object.entries(RULES)) {
    assert.deepEqual(t[reader].map((r) => r.rule), rules, `${reader} rules`);
    const names = testNames(`packages/${reader}/test/${reader}.test.mjs`);
    for (const row of t[reader]) {
      assert.equal(row.result, 'pass', `${reader} rule ${row.rule}`);
      for (const name of row.tests) assert.ok(exists(name, names), `${reader} rule ${row.rule}: no test named "${name}"`);
    }
  }
});

test('the reader check fails when a row names a test that does not exist', () => {
  const names = testNames('packages/whatsapp/test/whatsapp.test.mjs');
  assert.equal(exists('a test nobody wrote', names), false);
  assert.equal(exists('every event kind is named once', names), true);
});
