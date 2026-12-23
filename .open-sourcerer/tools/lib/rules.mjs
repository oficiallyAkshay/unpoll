// Release rules as small pure checks. Each returns an array of problem strings.
import fs from 'node:fs';
import path from 'node:path';

const RANGE = /^[\^~><*]|^latest$|^x$|\s\|\||\s-\s|\.x$|^$/;

// Semver starts at 0.1.0: the first release has no earlier version.
export function firstVersionRule(version, hasPriorRelease) {
  if (!hasPriorRelease && version !== '0.1.0') return [`first release must be 0.1.0, found ${version}`];
  return [];
}

// Agents never edit version fields. Only the release step may; callers pass
// allowVersionChange=true for that commit.
export function versionUntouchedRule(basePkg, headPkg, allowVersionChange = false) {
  if (allowVersionChange) return [];
  return basePkg.version === headPkg.version ? [] : [`version field edited (${basePkg.version} -> ${headPkg.version}); agents write changesets instead`];
}

// Exact pins: runtime and dev dependencies carry no range. Peer ranges are the
// one place ranges are the right tool.
export function exactPinsRule(pkg) {
  const out = [];
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [n, v] of Object.entries(pkg[group] || {})) {
      if (RANGE.test(v) || !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(v)) out.push(`${group}.${n} is not an exact pin (${v})`);
    }
  }
  return out;
}

export function lockfileRule(pkgDir) {
  return fs.existsSync(path.join(pkgDir, 'package-lock.json')) ? [] : ['package-lock.json missing'];
}

// Publishing happens only in CI. Nothing in the package may publish by hand.
export function ciOnlyPublishRule(pkg) {
  const out = [];
  for (const [n, cmd] of Object.entries(pkg.scripts || {})) {
    if (/npm\s+publish|npm\s+unpublish|pnpm\s+publish|yarn\s+publish/.test(cmd)) out.push(`script "${n}" publishes; publishing is CI only`);
  }
  if (pkg.publishConfig?.provenance !== true) out.push('publishConfig.provenance must be true');
  if (pkg.private === true) out.push('package is private: cannot be released');
  return out;
}

// Never unpublish (deprecate instead). Scans any text (scripts, workflows, docs).
export function neverUnpublishRule(text, label = 'text') {
  return /npm\s+unpublish|npm\s+deprecate\s+\S+\s+""/.test(text) ? [`${label}: unpublish used; deprecate with a message instead`] : [];
}

// Support window: latest major always; previous major gets security patches
// for 90 days after the latest major's first release.
export function supportRule({ major, latestMajor, latestMajorReleasedAt, now = new Date() }) {
  if (major === latestMajor) return { supported: true, security: true, reason: 'latest major' };
  if (major === latestMajor - 1) {
    const days = (new Date(now) - new Date(latestMajorReleasedAt)) / 86400000;
    return days <= 90
      ? { supported: true, security: true, reason: `security patches only, ${Math.ceil(90 - days)} days left` }
      : { supported: false, security: false, reason: 'previous major past its 90-day window' };
  }
  return { supported: false, security: false, reason: 'older than previous major' };
}

function onBlock(text) {
  const m = /^on:\s*\n((?:[ \t]+.*\n?|\n)*)/m.exec(text);
  return m ? m[1] : '';
}

// Structural checks on a release workflow. Text based: no YAML dependency.
export function releaseWorkflowRule(text) {
  const out = [];
  const on = onBlock(text);
  const indent = (/^([ \t]+)\S/m.exec(on) || [, ''])[1];
  const triggers = on.split('\n').filter((l) => l.startsWith(indent) && /^\S/.test(l.slice(indent.length)) && indent)
    .map((l) => /^([a-z_]+):/.exec(l.slice(indent.length))?.[1]).filter(Boolean);
  if (triggers.length !== 1 || triggers[0] !== 'workflow_dispatch') out.push(`triggers must be workflow_dispatch only (found ${triggers.join(', ') || 'none'})`);
  if (!/environment:\s*release\b/.test(text)) out.push('publish must run in the protected environment "release"');
  if (!/npm publish[^\n]*--provenance/.test(text)) out.push('npm publish must use --provenance');
  if (!/id-token:\s*write/.test(text)) out.push('id-token: write needed for trusted publishing (OIDC)');
  if (/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|secrets\.(?!GITHUB_TOKEN)/i.test(text)) out.push('no token or secret may appear in the release workflow');
  if (/npm\s+unpublish/.test(text)) out.push('unpublish is forbidden');
  if (!/--tag next/.test(text)) out.push('publish goes to the next tag first');
  if (!/dist-tag add[^\n]*latest/.test(text)) out.push('promotion to latest must be a separate dist-tag step');
  const nextAt = text.search(/--tag next/), latestAt = text.search(/dist-tag add[^\n]*latest/);
  if (nextAt >= 0 && latestAt >= 0 && latestAt < nextAt) out.push('next must come before latest');
  if (!/refused: leak gate report missing/.test(text) || !/^ {2}check:/m.test(text) || !/needs:\s*check\b/.test(text)) {
    out.push('a check job must refuse when the leak gate report is missing, and the build must need it');
  }
  if (!/--report\b/.test(text)) out.push('the check job must run the leak gate itself with --report');
  if (/leak_gate_report/.test(text)) out.push('a committed, hand-edited leak gate report input must not exist');
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) if (!/@[0-9a-f]{40}$/.test(m[1])) out.push(`action must be pinned to a full commit sha: ${m[1]}`);
  if (!/sha256/i.test(text)) out.push('publish must be bound to the artifact sha256');
  if (!/^permissions:\s*\n\s+contents:\s*read/m.test(text)) out.push('top-level permissions must default to contents: read');
  return out;
}

// The ci template's package job: pack, install the tarball without scripts, then publint and
// attw, each at an exact version; every action pinned; one aggregate `ci` job waits on the rest.
export function ciPackageJobRule(text) {
  const out = [];
  const block = (name) => new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\w[\\w-]*:\\n|(?![\\s\\S]))`, 'm').exec(text)?.[1];
  const job = block('package');
  if (job === undefined) out.push('package job missing');
  else {
    if (!/\bnpm pack\b/.test(job)) out.push('package job must run npm pack');
    if (!/npm install --ignore-scripts[^\n]*\.tgz/.test(job)) out.push('package job must install the tarball with --ignore-scripts');
    if (!/--package=publint@\d+\.\d+\.\d+ -- publint\b/.test(job)) out.push('package job must run publint at an exact version');
    if (!/--package=@arethetypeswrong\/cli@\d+\.\d+\.\d+ -- attw --pack\b/.test(job)) out.push('package job must run @arethetypeswrong/cli at an exact version with --pack');
    if (/npx\s+(?:--yes\s+)?(?:publint|@arethetypeswrong)/.test(job)) out.push('package job must not run publint or arethetypeswrong through npx without an exact version');
  }
  // Directories the template writes into or enters must be created first (npm pack does not create its destination).
  for (const m of text.matchAll(/--pack-destination\s+"?([^"\s]+)"?/g)) {
    if (!text.slice(0, m.index).includes(`mkdir -p "${m[1]}"`)) out.push(`--pack-destination ${m[1]} is used before a preceding mkdir -p creates it`);
  }
  for (const m of text.matchAll(/\bcd\s+"\$(\w+)"/g)) {
    if (!new RegExp(`${m[1]}=\\$\\(mktemp -d\\)`).test(text.slice(0, m.index))) out.push(`cd "$${m[1]}" enters a directory that was never created (expected ${m[1]}=$(mktemp -d) first)`);
  }
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) if (!/@[0-9a-f]{40}$/.test(m[1])) out.push(`action must be pinned to a full commit sha: ${m[1]}`);
  if (!/^\s*- run: npm run lint --if-present$/m.test(text) || !/^\s*- run: npm test --if-present$/m.test(text)) out.push('lint and test must run with --if-present so a package without those scripts passes');
  if (/\bnpm ci\b/.test(text)) out.push('ci must install with npm install --ignore-scripts --no-audit, not npm ci: the lockfile arrives in a later pull request');
  const ci = block('ci');
  const needs = ci && /needs:\s*\[([^\]]*)\]/.exec(ci)?.[1];
  if (!ci || !needs || !['lint', 'test', 'package', 'size', 'audit'].every((j) => new RegExp(`\\b${j}\\b`).test(needs))) out.push('aggregate ci job missing or it does not need every other job');
  return out;
}
