#!/usr/bin/env node
// Which security holes does this pull request add? Reads two osv-scanner JSON reports (head, then base),
// prints each hole in the head that the base does not have, and exits 1 when there is one.
// A hole is one advisory on one package version. A hole already on the base branch never blocks.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function holes(report) {
  const out = new Set();
  for (const result of report?.results ?? []) {
    for (const entry of result.packages ?? []) {
      for (const vuln of entry.vulnerabilities ?? []) out.add(`${entry.package.name}@${entry.package.version} ${vuln.id}`);
    }
  }
  return out;
}

export function newHoles(head, base) {
  const before = holes(base);
  return [...holes(head)].filter((hole) => !before.has(hole)).sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [headFile, baseFile] = process.argv.slice(2);
  const added = newHoles(JSON.parse(readFileSync(headFile, 'utf8')), JSON.parse(readFileSync(baseFile, 'utf8')));
  if (added.length === 0) console.log('no new security hole against the base branch');
  else {
    for (const hole of added) console.log(`::error::new security hole: ${hole}`);
    process.exit(1);
  }
}
