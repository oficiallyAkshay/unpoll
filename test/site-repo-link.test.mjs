import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
const REPO = 'https://github.com/oficiallyAkshay/unpoll';

test('the footer and the top bar link to the source repository', () => {
  const foot = html.slice(html.indexOf('<footer class="foot">'), html.indexOf('</footer>'));
  const top = html.slice(html.indexOf('<div class="top">'), html.indexOf('<div class="top">') + 600);
  assert.ok(foot.includes(`href="${REPO}"`), 'footer link');
  assert.ok(top.includes(`href="${REPO}"`), 'top bar link');
  assert.match(html, /\.foot a:focus-visible/);
  assert.match(html, /\.oss a:focus-visible/);
});
