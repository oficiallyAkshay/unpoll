import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');

test('the range sliders are at least 24 px tall', () => {
  const m = html.match(/\.rt input\[type=range\]\{([^}]*)\}/);
  assert.ok(m, 'slider rule exists');
  const h = m[1].match(/(?:^|;)height:(\d+(?:\.\d+)?)px/);
  assert.ok(h, 'slider rule sets a px height');
  assert.ok(Number(h[1]) >= 24, `height ${h[1]}px`);
  assert.equal((html.match(/type="range"/g) || []).length, 2);
});
