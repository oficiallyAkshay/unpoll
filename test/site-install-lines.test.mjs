import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('every install line of the site for an unreleased package says Not released', () => {
  const html = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  const lines = html.split('\n').filter((l) => l.includes('npm install unpoll'));
  assert.ok(lines.length >= 2);
  for (const l of lines) assert.match(l, /Not released/, l.trim());
});
