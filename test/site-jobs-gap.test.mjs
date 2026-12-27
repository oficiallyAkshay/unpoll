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
  try { pw = await import(spec); break; } catch { /* try the next place; the test is skipped when none loads */ }
}

const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2'};

test('mobile jobs scene sits within 48 px of its card at 360, 390 and 430 px and never overlaps it', {skip: !(pw && chromePath) && !process.env.REQUIRE_SITE_BROWSER && 'no playwright-core or Chromium on this machine'}, async () => {
  const server = http.createServer((req, res) => {
    const f = path.join(site, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
    if (!f.startsWith(site) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404).end(); return; }
    res.writeHead(200, {'content-type': TYPES[path.extname(f)] || 'application/octet-stream'}).end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/index.html`;
  let b;
  try {
    b = await pw.chromium.launch({executablePath: chromePath, args: ['--no-sandbox', '--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']});
    for (const w of [360, 390, 430]) {
      const p = await b.newPage({viewport: {width: w, height: 844}});
      await p.goto(url);
      await p.waitForTimeout(1500);
      await p.evaluate(() => { const e = document.getElementById('jobsWrap'); scrollTo(0, e.getBoundingClientRect().top + scrollY + 300); });
      await p.waitForTimeout(3500);
      const cardTop = await p.evaluate(() => document.querySelector('.jobs .panel').getBoundingClientRect().top);
      await p.addStyleTag({content: '.jobs .panel{visibility:hidden!important}header,.nav{visibility:hidden!important}'});
      await p.waitForTimeout(300);
      const withScene = await p.screenshot();
      await p.addStyleTag({content: '.stage iframe{visibility:hidden!important}'});
      await p.waitForTimeout(200);
      const without = await p.screenshot();
      const bottom = await p.evaluate(async ([a, c]) => {
        const ld = async (u) => { const i = new Image(); i.src = u; await i.decode(); const cv = document.createElement('canvas'); cv.width = i.width; cv.height = i.height; const g = cv.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data; };
        const A = await ld(a), B = await ld(c), wd = innerWidth * (devicePixelRatio || 1);
        let last = -1;
        for (let y = 70; y < innerHeight - 20; y++) {
          let n = 0;
          for (let x = 0; x < wd; x++) { const o = (y * wd + x) * 4; if (Math.abs(A[o] - B[o]) + Math.abs(A[o + 1] - B[o + 1]) + Math.abs(A[o + 2] - B[o + 2]) > 60) n++; }
          if (n > 3) last = y;
        }
        return last;
      }, ['data:image/png;base64,' + withScene.toString('base64'), 'data:image/png;base64,' + without.toString('base64')]);
      const gap = cardTop - bottom;
      assert.ok(bottom > 0, `scene drawn at ${w}px`);
      assert.ok(gap >= 0, `scene overlaps card at ${w}px (gap ${gap})`);
      assert.ok(gap <= 48, `gap ${gap} px at ${w}px`);
      await p.close();
    }
  } finally { await b?.close(); server.close(); }
});
