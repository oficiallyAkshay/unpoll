#!/usr/bin/env node
// The package family of this repository, read from the workspaces of the root package.json.
// Two commands, used by the ci and release workflows:
//   scope <changed-files-file|->  prints the packages ci tests, as a JSON matrix list
//   locate <package-name>          prints name, dir, version and release tag of the package
//   release <package-name>         the same, or refuses with the reason when the package may not be published yet
// The core is the root package; every other workspace is an adapter.
import { readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

export function readPackages(root = '.') {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return (rootPkg.workspaces ?? ['.']).map((dir) => {
    const pkg = dir === '.' ? rootPkg : JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.devDependencies, ...pkg.optionalDependencies });
    return { name: pkg.name, dir: dir.replace(/\/+$/, ''), version: pkg.version, deps };
  });
}

// changed: the changed file paths, or null when unknown (a push to main): then every package runs.
// A file outside every adapter folder is a change to the core (or to the repository) and runs every package.
// A change to an adapter runs the core, that adapter, and every package that depends on it.
export function scope(changed, packages) {
  const core = packages.find((p) => p.dir === '.');
  const adapters = packages.filter((p) => p !== core);
  if (changed === null) return packages;
  const owner = (file) => adapters.find((p) => file === p.dir || file.startsWith(`${p.dir}/`));
  const picked = new Set([core.name]);
  for (const file of changed) {
    const p = owner(file);
    if (!p) return packages;
    picked.add(p.name);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of packages) {
      if (!picked.has(p.name) && p.deps.some((d) => picked.has(d) && d !== core.name)) {
        picked.add(p.name);
        grew = true;
      }
    }
  }
  return packages.filter((p) => picked.has(p.name));
}

// The release tag names the package: unpoll-gmail@1.0.0.
export function locate(name, packages) {
  const p = packages.find((x) => x.name === name);
  if (!p) throw new Error(`refused: ${name} is not a package of this repository (${packages.map((x) => x.name).join(', ')})`);
  return { name: p.name, dir: p.dir, version: p.version, tag: `${p.name}@${p.version}` };
}

// coreVersions: the versions of the core on the public registry ([] when it has none).
// An adapter cannot be published before the core has a public release: the core passes its gate first.
export function releasePlan(name, packages, coreVersions) {
  const core = packages.find((p) => p.dir === '.');
  const plan = locate(name, packages);
  if (plan.name !== core.name && coreVersions.length === 0) {
    throw new Error(`refused: ${name} cannot be published before ${core.name} has a public release on npm; release ${core.name} first`);
  }
  return plan;
}

export async function registryVersions(name, fetchImpl = fetch) {
  const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`refused: the npm registry answered ${res.status} for ${name}`);
  return Object.keys((await res.json()).versions ?? {});
}

function output(values) {
  for (const [k, v] of Object.entries(values)) {
    const line = `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`;
    console.log(line);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
  }
}

async function main([cmd, arg]) {
  const packages = readPackages();
  if (cmd === 'scope') {
    const text = arg === undefined ? null : readFileSync(arg === '-' ? 0 : arg, 'utf8');
    const changed = text === null ? null : text.split('\n').map((l) => l.trim()).filter(Boolean);
    output({ packages: scope(changed, packages).map(({ name, dir }) => ({ name, dir })) });
  } else if (cmd === 'locate') {
    output(locate(arg, packages));
  } else if (cmd === 'release') {
    const core = packages.find((p) => p.dir === '.');
    const coreVersions = arg === core.name ? [] : await registryVersions(core.name);
    output(releasePlan(arg, packages, coreVersions));
  } else {
    throw new Error('usage: packages.mjs scope [changed-files-file|-] | locate <package-name> | release <package-name>');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
