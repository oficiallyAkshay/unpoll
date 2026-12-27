import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');

test('phone state labels are at least 12 px', () => {
  const sizes = [...html.matchAll(/\.state\{font-size:([\d.]+)px/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 0);
  for (const s of sizes) assert.ok(s >= 12, `state label is ${s}px`);
});

test('the In development words stay visible on phones', () => {
  assert.doesNotMatch(html, /\.oss \.more\{display:none\}/);
});
