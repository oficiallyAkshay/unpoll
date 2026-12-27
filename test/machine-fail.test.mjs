import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {fileURLToPath} from 'node:url';

const site = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'site');
const chromePath = process.env.CHROME || ['/usr/local/bin/chromium', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
let pw;
for (const spec of ['playwright-core', process.env.PLAYWRIGHT_CORE, '/usr/local/lib/node_modules/playwright-core/index.mjs']) {
  if (!spec) continue;
  try { pw = await import(spec); break; } catch { /* skipped when none loads */ }
}
const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json'};

test('the page frame is skipped by keyboard', () => {
  assert.match(fs.readFileSync(path.join(site, 'index.html'), 'utf8'), /<iframe id="machine"[^>]*tabindex="-1"/);
});

test('machine shows a failure line when its models are blocked', {skip: !(pw && chromePath) && !process.env.GITHUB_ACTIONS && 'no playwright-core or Chromium'}, async () => {
  const server = http.createServer((req, res) => {
    const f = path.join(site, decodeURIComponent(req.url.split('?')[0]));
    if (!f.startsWith(site) || !fs.existsSync(f) || fs.statSync(f).isDirectory() || f.endsWith('.glb')) { res.writeHead(404).end(); return; }
    res.writeHead(200, {'content-type': TYPES[path.extname(f)] || 'application/octet-stream'}).end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await pw.chromium.launch({executablePath: chromePath, headless: true, args: ['--no-sandbox']});
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/machine/index.html?bare`);
    await page.waitForSelector('#fail:not([hidden])', {timeout: 10000});
    assert.equal(await page.innerText('#fail'), 'The drawing could not load');
  } finally { await browser.close(); server.close(); }
});
