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

test('the phone poster sits under the text and is not cropped', () => {
  const m = html.match(/@media \(max-width:820px\)\{\.stage img\{([^}]*)\}/);
  assert.ok(m);
  assert.match(m[1], /top:max\(/);
  assert.doesNotMatch(m[1], /bottom:6%/);
  assert.doesNotMatch(m[1], /left:-20%/);
});

test('the live phone hero camera sits high enough to meet the text', () => {
  const m = html.match(/var M=\{hero:\{sx:0,sy:(-?[\d.]+),zoom:([\d.]+)\}/);
  assert.ok(m);
  assert.ok(Number(m[1]) >= 0.15, `hero sy is ${m[1]}`);
  assert.ok(Number(m[2]) <= 0.92, `hero zoom is ${m[2]}`);
});
