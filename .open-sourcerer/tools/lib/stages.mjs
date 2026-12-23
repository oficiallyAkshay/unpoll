// The sixteen stages from internal module to maintained public package, as a dependency graph.
// `after` lists the stages that must be done (or skipped with a reason) first; stages whose
// prerequisites are met run in parallel, limited only by the number of session slots.
// who: 'board' (agents), 'driven' (Claude on the development machine; the board never builds it), 'owner' (only the owner), 'hand', 'both'.
// repo: where the work happens ('package', 'product', 'both', 'none').
// ticket: the build ticket kind that carries it, or null. intake: done by hand before filing tickets.
const S = (n, id, name, who, repo, ticket, after, input, output, evidence, intake = false) => ({ id, n, name, input, output, evidence, who, repo, ticket, after, intake });

export const STAGES = [
  S(1, 'pick', 'Pick a candidate', 'owner', 'none', null, [],
    'a list of internal modules', 'a one-line candidate entry', 'the entry, signed off by the owner', true),
  S(2, 'exists', 'Check what exists', 'owner', 'none', null, ['pick'],
    'the candidate entry', 'a verdict (adopt, upstream or build) with a battle test, a worth verdict and a name', 'search notes naming what was found', true),
  S(3, 'brief', 'Write a brief', 'owner', 'none', null, ['exists'],
    'a build verdict', 'a one-page brief, attached to the parent ticket', 'the brief file and the owner read mark', true),
  S(4, 'carve', 'Carve a clean tree', 'board', 'package', 'carve', ['brief'],
    'the brief and the module', 'a clean tree that passes the package ci check', 'the package ci check passing'),
  S(5, 'integrate', 'Integrate into the product', 'driven', 'product', 'integrate', ['carve'],
    'the carved package', 'the product running on the package', 'swap check clean'),
  S(6, 'test', 'Test both sides', 'driven', 'both', 'integrate', ['integrate'],
    'the product running on the package', 'both suites and the consumer test green; the private copy deletable', 'package-suite-pass, product-suite-pass, consumer-test-pass, production-run'),
  S(7, 'enrich', 'Enrich the package', 'board', 'package', 'enrich', ['test'],
    'the tested package', 'features beyond the module, each tested and recorded', 'enrich check pass'),
  S(8, 'assemble', 'Assemble the repo', 'board', 'package', 'assemble', ['brief'],
    'the brief', 'licence, package.json, CI, release workflow, CONTRIBUTING, SECURITY, issue templates, changesets', 'rules check pass'),
  S(9, 'readme', 'Write the README', 'board', 'package', 'readme', ['assemble'],
    'the assembled repo', 'a README for the package', 'README committed'),
  S(10, 'logo', 'Make the logo', 'board', 'package', 'logo', ['assemble'],
    'the assembled repo', 'a logo and banner under assets/', 'assets committed'),
  S(11, 'site', 'Build the site', 'board', 'package', 'site', ['assemble', 'logo'],
    'the assembled repo, the logo and the owner value statement', 'a static site and a Pages workflow', 'site check pass'),
  S(12, 'counter', 'Set up the counter', 'board', 'package', 'counter', ['assemble'],
    'the assembled repo', 'the stars and clones counter config', 'counter config committed'),
  S(13, 'release-prep', 'Prepare the release', 'board', 'package', 'release', ['enrich', 'readme', 'logo', 'site', 'counter'],
    'every part finished', 'README and site refreshed, release workflow checked, final stage file; the strip pull request follows, then the gate', 'the release workflow check and the final stage file'),
  S(14, 'gate', 'Run the gates', 'both', 'package', null, ['release-prep'],
    'the stripped release commit (after the strip pull request)', 'leak gate pass, a fresh reviewer verdict, the owner read', 'the three gate results for one commit'),
  S(15, 'soak-release', 'Soak and release', 'owner', 'package', null, ['gate'],
    'a gated commit', 'the soak starts after the owner\'s gate review, a message at day 7, the release by hand at day 9', 'soak-start, reviewer-clean and heads-up-sent in the release record, then can-publish passing'),
  S(16, 'maintain', 'Maintain', 'both', 'package', null, ['soak-release'],
    'a published package', 'triaged issues, changesets, deprecations', 'changesets and gate passes per change'),
];

export const TICKET_KINDS = ['carve', 'integrate', 'enrich', 'assemble', 'readme', 'logo', 'site', 'counter', 'release'];

export const stageIndex = (id) => STAGES.findIndex((s) => s.id === id);

// `finished` is a Set (or array) of stage ids that are done or skipped.
export function readyStages(finished) {
  const done = new Set(finished);
  return STAGES.filter((s) => !done.has(s.id) && s.after.every((a) => done.has(a))).map((s) => s.id);
}

// Evidence kinds a stage file may hold, per stage. A skip carries its own `skip-reason`. Release-record kinds
// (soak-start, reviewer-clean, heads-up-sent, gate-reply, audit-run, readme-health, counter-health, stop) never
// appear here. The test stage takes no free note: the deletion gate reads its kinds exactly.
const BASE = ['note', 'pull-request'];
export const EVIDENCE_KINDS = {
  pick: [...BASE, 'intake'],
  exists: [...BASE, 'intake'],
  brief: [...BASE, 'intake'],
  carve: [...BASE, 'ci-pass'],
  integrate: [...BASE],
  test: ['pull-request', 'package-suite-pass', 'product-suite-pass', 'swap-suite-pass', 'consumer-test-pass', 'production-run', 'regression'],
  enrich: [...BASE, 'enrich-check'],
  assemble: [...BASE, 'rules-pass'],
  readme: [...BASE],
  logo: [...BASE],
  site: [...BASE, 'site-check'],
  counter: [...BASE],
  'release-prep': [...BASE],
  gate: [...BASE],
  'soak-release': [...BASE],
  maintain: [...BASE],
};
