// The repository's one set of workflows for the package family: which packages ci tests, the release guard,
// and the shape of .github (one ci, one release, one Dependabot config, every action pinned to a commit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readPackages, scope, locate, releasePlan, registryVersions } from '../.github/scripts/packages.mjs';

const root = new URL('..', import.meta.url).pathname;
const workflows = join(root, '.github/workflows');
const packages = readPackages(root);
const names = (list) => list.map((p) => p.name);

test('the family is the core and the Gmail, Calendar, Contacts, iMessage and WhatsApp adapters', () => {
  assert.deepEqual(names(packages), ['unpoll', 'unpoll-gmail', 'unpoll-gcal', 'unpoll-gcontacts', 'unpoll-imessage', 'unpoll-whatsapp']);
});

test('a change to the Gmail adapter only tests the core and the Gmail adapter', () => {
  assert.deepEqual(names(scope(['packages/gmail/src/index.mjs', 'packages/gmail/README.md'], packages)), ['unpoll', 'unpoll-gmail']);
});

test('a change to the core, the workflows or the lockfile tests every package', () => {
  for (const file of ['src/index.mjs', '.github/workflows/ci.yml', 'package-lock.json']) {
    assert.deepEqual(names(scope(['packages/gcal/src/index.mjs', file], packages)), names(packages), file);
  }
});

test('a push to main (no list of changed files) tests every package', () => {
  assert.deepEqual(names(scope(null, packages)), names(packages));
});

test('a change to one adapter also tests every package that depends on it', () => {
  const family = [
    { name: 'core', dir: '.', deps: [] },
    { name: 'a', dir: 'packages/a', deps: ['core'] },
    { name: 'b', dir: 'packages/b', deps: ['core', 'a'] },
    { name: 'c', dir: 'packages/c', deps: ['b'] },
    { name: 'd', dir: 'packages/d', deps: ['core'] },
    { name: 'ab', dir: 'packages/ab', deps: ['core'] },
  ];
  assert.deepEqual(names(scope(['packages/a/x.mjs'], family)), ['core', 'a', 'b', 'c']);
  assert.deepEqual(names(scope(['packages/ab/x.mjs'], family)), ['core', 'ab']);
});

test('the release refuses an adapter while the core has no public release, with the reason', () => {
  for (const name of ['unpoll-gmail', 'unpoll-gcal', 'unpoll-gcontacts', 'unpoll-imessage', 'unpoll-whatsapp']) {
    assert.throws(() => releasePlan(name, packages, []), {
      message: `refused: ${name} cannot be published before unpoll has a public release on npm; release unpoll first`,
    });
  }
});

test('the release lets the core go first, and an adapter once the core is public', () => {
  assert.equal(releasePlan('unpoll', packages, []).dir, '.');
  const gmail = releasePlan('unpoll-gmail', packages, ['1.0.0']);
  const version = JSON.parse(readFileSync(join(root, 'packages/gmail/package.json'), 'utf8')).version;
  assert.deepEqual(gmail, { name: 'unpoll-gmail', dir: 'packages/gmail', version, tag: `unpoll-gmail@${version}` });
});

test('the release refuses a name that is not a package of this repository', () => {
  assert.throws(() => locate('left-pad', packages), /refused: left-pad is not a package of this repository/);
});

test('the registry lookup reads a missing package as no release', async () => {
  const fake = (status, body) => async () => ({ status, ok: status === 200, json: async () => body });
  assert.deepEqual(await registryVersions('unpoll', fake(404)), []);
  assert.deepEqual(await registryVersions('unpoll', fake(200, { versions: { '1.0.0': {} } })), ['1.0.0']);
  await assert.rejects(registryVersions('unpoll', fake(503)), /refused: the npm registry answered 503/);
});

test('the release workflow offers exactly the packages of the family', () => {
  const text = readFileSync(join(workflows, 'release.yml'), 'utf8');
  const block = text.match(/package:\n(?:.*\n)*?\s+options:\n((?:\s+- .*\n)+)/);
  assert.ok(block, 'release.yml has a package choice');
  assert.deepEqual(block[1].trim().split('\n').map((l) => l.replace(/^\s*- /, '')), names(packages));
});

test('the repository holds one workflow of each kind and one Dependabot config', () => {
  const files = readdirSync(workflows).sort();
  assert.deepEqual(files, ['ci.yml', 'clonometer.yml', 'codeql.yml', 'footfall.yml', 'pages.yml', 'release.yml', 'repo-checks.yml']);
  const named = files.map((f) => readFileSync(join(workflows, f), 'utf8').match(/^name: (.+)$/m)[1]);
  assert.equal(new Set(named).size, named.length, 'each workflow has its own name');
  assert.ok(existsSync(join(root, '.github/dependabot.yml')));
  for (const p of packages.filter((x) => x.dir !== '.')) {
    assert.ok(!existsSync(join(root, p.dir, '.github')), `${p.dir} holds no workflow of its own`);
  }
});

test('every action in every workflow is pinned to a full commit', () => {
  for (const file of readdirSync(workflows)) {
    const text = readFileSync(join(workflows, file), 'utf8');
    for (const [, ref] of text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)) {
      assert.match(ref, /^[^@\s]+@[0-9a-f]{40}$/, `${file}: ${ref}`);
    }
  }
});

test('a release needs no approved hash: no artifact_sha256 input and no approval step', () => {
  const text = readFileSync(join(workflows, 'release.yml'), 'utf8');
  assert.doesNotMatch(text, /artifact_sha256|approved hash|tarball is the approved one/);
  assert.match(text, /npm view [^\n]*dist\.integrity/);
});
