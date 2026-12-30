// Serves the site, loads it headless at 1440, 1000 and 700 px, and prints how many
// widths have a headline box that does not overlap the scene box (the #machine frame).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'site');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const WIDTHS = [1440, 1000, 700];
const probe = (w) => `<!doctype html><body style="margin:0"><iframe id=f src="/index.html" style="border:0;width:${w}px;height:900px"></iframe><pre id=out></pre><script>
setTimeout(function(){var d=document.getElementById('f').contentDocument,h=d.querySelector('.heroText').getBoundingClientRect(),e=d.getElementById('machine'),m=e.getBoundingClientRect();if(!m.width){e.style.display='block';m=e.getBoundingClientRect()}
var cl=h.right<=m.left||m.right<=h.left||h.bottom<=m.top||m.bottom<=h.top;
document.getElementById('out').textContent='RES '+JSON.stringify({clear:cl,h:[h.left,h.top,h.right,h.bottom],m:[m.left,m.top,m.right,m.bottom]})},3000)</script>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const m = u.pathname.match(/^\/__probe(\d+)$/);
  if (m) { res.setHeader('content-type', 'text/html'); return res.end(probe(+m[1])); }
  const f = path.join(root, path.normalize(u.pathname === '/' ? '/index.html' : u.pathname));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; return res.end(); }
  res.setHeader('content-type', types[path.extname(f)] || 'application/octet-stream');
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const chrome = ['google-chrome', 'chromium', 'chromium-browser', 'chrome'].find((c) => spawnSync(c, ['--version']).status === 0) || process.env.CHROME;
if (!chrome) { console.error('no headless chrome found'); process.exit(2); }
let clear = 0;
for (const w of WIDTHS) {
  const r = await new Promise((ok) => execFile(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'hc-'))}`, `--window-size=${w},1000`, '--virtual-time-budget=8000', '--dump-dom', `http://127.0.0.1:${port}/__probe${w}`], { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 28 }, (e, stdout) => ok({ stdout })));
  const mm = /RES (\{.*?\})/.exec(r.stdout || '');
  const j = mm && JSON.parse(mm[1]);
  console.error(w, mm ? mm[1] : 'no measurement');
  if (j && j.clear) clear++;
}
server.close();
console.log(clear);
