// Stage 8: the landing page. Checks on the brief, the Pages workflow, the built site and the change set.
import fs from 'node:fs';
import path from 'node:path';

const PLACEHOLDER = /\b(?:TODO|TBD|FIXME|XXX|lorem ipsum|placeholder)\b/i;
const SHA40 = /^[0-9a-f]{40}$/;

function section(text, label) {
  const t = text.replace(/\r\n/g, '\n');
  const lab = label.replace(/ /g, '\\s+');
  const h = new RegExp(`^#{1,6}[ \\t]*${lab}[ \\t]*:?[ \\t]*$`, 'im').exec(t);
  if (h) {
    const rest = t.slice(h.index + h[0].length);
    const end = rest.search(/\n#{1,6}\s/);
    return (end < 0 ? rest : rest.slice(0, end)).trim();
  }
  const l = new RegExp(`^[ \\t]*${lab}[ \\t]*:[ \\t]*(.*)$`, 'im').exec(t);
  if (l) {
    const rest = t.slice(l.index + l[0].length);
    const more = rest.startsWith('\n') ? rest.slice(1).split(/\n[ \t]*\n/)[0] : '';
    const cont = /^(?:[A-Za-z][A-Za-z ]{0,30}:|#)/.test(more.trim()) ? '' : more;
    return `${l[1]}\n${cont}`.trim();
  }
  return null;
}

const OWNER_LINE = /^[ \t]*Owner:[ \t]*(\S.*?)[ \t]+\d{4}-\d{2}-\d{2}[ \t]*$/m;

export function checkSiteBrief(text) {
  const out = [];
  const get = {};
  for (const label of ['Value statement', 'Audience', 'Demo']) {
    const body = section(text, label);
    get[label] = body;
    if (body === null) out.push(`${label}: section missing`);
    else if (!body.replace(OWNER_LINE, '').trim()) out.push(`${label}: empty`);
    else if (PLACEHOLDER.test(body)) out.push(`${label}: placeholder text (TODO, TBD) is not allowed`);
  }
  const vs = get['Value statement'];
  if (vs) {
    const body = vs.replace(OWNER_LINE, '').trim();
    if (body && !PLACEHOLDER.test(body)) {
      if (body.length < 20) out.push('Value statement: under 20 characters');
      if (body.length > 400) out.push('Value statement: over 400 characters');
      const sentences = body.split(/(?<=[.!?])\s+/).filter(Boolean).length;
      if (sentences > 3) out.push(`Value statement: ${sentences} sentences, keep it to three at most`);
    }
    if (!OWNER_LINE.test(text)) out.push('Value statement: needs the line "Owner: <name> <YYYY-MM-DD>" showing the owner supplied it');
  }
  const demo = get.Demo;
  if (demo && !PLACEHOLDER.test(demo) && !/`[^`\n]+`|^\s*(?:\$|npx|npm|node)\s|\S+\.(?:gif|mp4|webm|cast|svg|png)\b/im.test(demo)) {
    out.push('Demo: give a command or a path to a recorded demo');
  }
  return out;
}

function stripComments(text) { return text.split('\n').map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n'); }

function blockOf(lines, start) {
  const base = lines[start].match(/^\s*/)[0].length;
  const body = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (lines[i].match(/^\s*/)[0].length <= base) break;
    body.push(lines[i]);
  }
  return body;
}

const PERMS = { contents: 'read', pages: 'write', 'id-token': 'write' };

export function checkPagesWorkflow(yml, { allowPlaceholderPins = false } = {}) {
  const out = [];
  const text = stripComments(yml);
  const lines = text.split('\n');
  // permissions
  let topPerms = false;
  lines.forEach((l, i) => {
    const m = /^(\s*)permissions:\s*(.*)$/.exec(l);
    if (!m) return;
    if (!m[1]) topPerms = true;
    if (m[2].trim()) { out.push(`permission: "${m[2].trim()}" is not allowed, list contents: read, pages: write, id-token: write`); return; }
    for (const b of blockOf(lines, i)) {
      const kv = /^\s*([a-z-]+):\s*(\S+)\s*$/.exec(b);
      if (!kv || PERMS[kv[1]] !== kv[2]) out.push(`permission ${kv ? `${kv[1]}: ${kv[2]}` : 'line'} is not allowed (only contents: read, pages: write, id-token: write)`);
    }
  });
  if (!topPerms) out.push('permission block missing at the top level');
  // triggers
  const onAt = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (onAt < 0) out.push('trigger block "on:" missing or not in block form');
  else {
    const on = blockOf(lines, onAt);
    const indent = on[0].match(/^\s*/)[0].length;
    const keys = on.filter((l) => l.match(/^\s*/)[0].length === indent).map((l) => /^\s*([a-z_]+):/.exec(l)?.[1]);
    for (const k of keys) {
      if (k === 'push') out.push('trigger push is not allowed: Pages stays off until release (release published and workflow_dispatch only)');
      else if (!['release', 'workflow_dispatch'].includes(k)) out.push(`trigger ${k} is not allowed (release published and workflow_dispatch only)`);
    }
    if (!keys.includes('release')) out.push('trigger release published missing');
    if (!keys.includes('workflow_dispatch')) out.push('trigger workflow_dispatch missing');
    const relAt = on.findIndex((l) => /^\s*release:/.test(l));
    if (relAt >= 0) {
      const joined = blockOf(on, relAt).join('\n');
      const inline = /types:\s*\[([^\]]*)\]/.exec(joined);
      const types = inline ? inline[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')) : [...joined.matchAll(/^\s*-\s*(\S+)\s*$/gm)].map((m) => m[1].replace(/^['"]|['"]$/g, ''));
      if (types.length !== 1 || types[0] !== 'published') out.push('trigger release must be limited to types: [published]');
    }
  }
  // guard: hashFiles needs the checkout and does not exist in a job-level if, so every step after the checkout carries it
  const GUARD = "if: hashFiles('site/index.html') != ''";
  if (lines.some((l) => /^\s{4}if:.*hashFiles/.test(l))) out.push('hashFiles is not available in a job-level if: guard each step after the checkout instead');
  const stepsAt = lines.findIndex((l) => /^\s{4}steps:\s*$/.test(l));
  if (stepsAt >= 0) {
    const groups = [];
    for (const l of blockOf(lines, stepsAt)) { if (/^\s{6}-\s/.test(l)) groups.push([l]); else if (groups.length) groups[groups.length - 1].push(l); }
    groups.slice(1).forEach((g, i) => { if (!g.some((l) => l.trim() === GUARD)) out.push(`step ${i + 2} must carry the guard ${GUARD}: the steps after the checkout are skipped when there is no site`); });
  }
  // actions
  let deploy = false;
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
    const ref = m[1];
    if (/^actions\/deploy-pages@/.test(ref)) deploy = true;
    const sha = /@([0-9a-f]{40})$/.exec(ref)?.[1];
    if (!sha) out.push(`action must be pinned to a full commit sha: ${ref}`);
    else if (/^0{40}$/.test(sha) && !allowPlaceholderPins) out.push(`action pin is a placeholder of zeros, pin before use: ${ref}`);
  }
  if (!deploy) out.push('the workflow must deploy with actions/deploy-pages');
  if (/npm\s+(?:publish|unpublish)|pnpm\s+publish|yarn\s+publish/.test(text)) out.push('publish must not appear in the pages workflow');
  if (/\bsecrets\./.test(text)) out.push('no secret may be used in the pages workflow');
  return out;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f, out); else out.push(f);
  }
  return out;
}

export function checkSiteBuild(dir, packageName, repoUrl = '') {
  const idx = path.join(dir, 'index.html');
  if (!fs.existsSync(idx)) return [`index.html missing in ${path.basename(dir)}/`];
  const out = [];
  const files = walk(dir);
  const total = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  if (total > 600000) out.push(`site is ${total} bytes, limit 600000`);
  const html = fs.readFileSync(idx, 'utf8');
  if (!html.includes(packageName)) out.push(`index.html does not mention the package name ${packageName}`);
  for (const f of files.filter((x) => /\.(?:html?|css|svg)$/i.test(x))) {
    const t = fs.readFileSync(f, 'utf8');
    const rel = path.relative(dir, f).split(path.sep).join('/');
    if (/\.html?$/i.test(f) && /<(?:pre|code)[\s>]/i.test(t)) out.push(`${rel}: contains a <pre> or <code> block; public pages show no code`);
    const urls = [
      ...[...t.matchAll(/\b(?:src|href|action|poster|srcset)\s*=\s*["']?\s*((?:https?:)?\/\/[^"'\s>]+)/gi)].map((m) => ({ u: m[1], attr: true })),
      ...[...t.matchAll(/url\(\s*["']?((?:https?:)?\/\/[^)"'\s]+)/gi)].map((m) => ({ u: m[1], attr: false })),
      ...[...t.matchAll(/@import\s+["']((?:https?:)?\/\/[^"']+)/gi)].map((m) => ({ u: m[1], attr: false })),
    ];
    for (const { u } of urls) {
      const own = repoUrl && (u === repoUrl || u.startsWith(`${repoUrl}/`) || u.startsWith(`${repoUrl}#`));
      if (!own) out.push(`${rel}: external reference to ${(() => { try { return new URL(u.startsWith('//') ? `https:${u}` : u).host; } catch { return 'another host'; } })()}`);
    }
  }
  return out;
}

export function checkSitePr(changedFiles) {
  if (!changedFiles.length) return ['no changed files'];
  const out = [];
  let inSite = false;
  for (const raw of changedFiles) {
    const f = raw.replaceAll('\\', '/');
    const clean = path.posix.normalize(f);
    const ok = !f.split('/').includes('..') && !f.startsWith('/') && (clean.startsWith('site/') || clean === '.github/workflows/pages.yml' || clean === 'README.md');
    if (!ok) out.push(`${raw}: a site change may touch only site/, .github/workflows/pages.yml and README.md`);
    else if (clean.startsWith('site/')) inSite = true;
  }
  if (!inSite) out.push('a site change must change at least one file under site/');
  return out;
}
