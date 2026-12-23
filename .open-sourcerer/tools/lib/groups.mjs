// Conflict groups. Items (tickets) that own overlapping paths must not build together, so they form a
// group: a connected component of the conflict graph. A group is an analysis result, not a ticket and
// not a lane, and there is no upper limit on their number (an optional cap merges the smallest).
export const PROOF = 'owned paths of different groups are disjoint';
// Kinds that work on the same code never build together, even without a shared path (for example the
// product import sites of integrate and the source of carve and enrich).
export const KIND_AFFINITY = { carve: 'agent', integrate: 'agent', enrich: 'agent', readme: 'front', logo: 'front', site: 'front', counter: 'front', assemble: 'github', release: 'github' };
// Labels are derived from the owned paths when they match; otherwise a group is `group-<n>`.
export const LABEL_ORDER = ['agent', 'front', 'github'];
const LABEL_PATHS = {
  agent: (p) => p.startsWith('src/') || p.startsWith('test/') || p.startsWith('scripts/') || p.startsWith('product:'),
  front: (p) => p === 'README.md' || p.startsWith('assets/') || p.startsWith('site/') || p === 'counter.config.json',
  github: (p) => ['package.json', 'LICENSE', 'CONTRIBUTING.md', 'SECURITY.md', '.gitignore', '.changeset/config.json'].includes(p) || p.startsWith('.github/'),
};

const globRe = (p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);

// Equal paths, a directory prefix (trailing slash), or overlapping globs.
export function pathsConflict(a, b) {
  if (a === b) return true;
  if ((a.endsWith('/') && b.startsWith(a)) || (b.endsWith('/') && a.startsWith(b))) return true;
  const ga = a.includes('*'), gb = b.includes('*');
  if (ga && globRe(a).test(b)) return true;
  if (gb && globRe(b).test(a)) return true;
  if (ga && gb) {
    const pre = (p) => p.slice(0, p.indexOf('*'));
    const suf = (p) => p.slice(p.lastIndexOf('*') + 1);
    return (pre(a).startsWith(pre(b)) || pre(b).startsWith(pre(a))) && (suf(a).endsWith(suf(b)) || suf(b).endsWith(suf(a)));
  }
  return false;
}

// Paths in the product repository are qualified, so a product package.json never meets the package one.
const qualify = (item, p) => (item.repo === 'product' ? `product:${p}` : p);
const orderIdx = (label) => { const i = LABEL_ORDER.indexOf(label); return i < 0 ? 99 : i; };
const labelsOf = (owns) => LABEL_ORDER.filter((l) => owns.some(LABEL_PATHS[l]));
const joinLabels = (labels) => [...new Set(labels.flatMap((n) => n.split('+')))].sort((a, b) => orderIdx(a) - orderIdx(b)).join('+');

export function planGroups(items, { maxGroups } = {}) {
  if (maxGroups !== undefined && (!Number.isInteger(maxGroups) || maxGroups < 1)) throw new Error('maxGroups must be a positive integer');
  const ids = new Set();
  for (const it of items) {
    if (ids.has(it.id)) throw new Error(`duplicate item id ${it.id}`);
    ids.add(it.id);
  }
  for (const it of items) for (const n of it.needs || []) if (!ids.has(n)) throw new Error(`item ${it.id} needs ${n}, which is not an item`);
  const parent = items.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { parent[find(a)] = find(b); };
  const qowns = items.map((it) => (it.owns || []).map((p) => qualify(it, p)));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (qowns[i].some((x) => qowns[j].some((y) => pathsConflict(x, y)))) union(i, j);
      const hi = KIND_AFFINITY[items[i].kind];
      if (hi && hi === KIND_AFFINITY[items[j].kind]) union(i, j);
    }
  }
  const byRoot = new Map();
  items.forEach((it, i) => { const r = find(i); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(i); });
  let comps = [...byRoot.values()].map((idx) => ({ idx, labels: labelsOf([...new Set(idx.flatMap((i) => qowns[i]))]) }));
  comps.sort((a, b) => (orderIdx(a.labels[0]) - orderIdx(b.labels[0])) || (a.idx[0] - b.idx[0]));
  let n = 0;
  for (const c of comps) c.label = c.labels.length ? c.labels.join('+') : `group-${++n}`;
  while (maxGroups !== undefined && comps.length > maxGroups) {
    const bySize = comps.map((c, i) => ({ c, i })).sort((a, b) => a.c.idx.length - b.c.idx.length || a.i - b.i);
    const [x, y] = [bySize[0], bySize[1]];
    comps = comps.filter((_, i) => i !== x.i && i !== y.i);
    comps.push({ idx: [...x.c.idx, ...y.c.idx].sort((p, q) => p - q), label: joinLabels([x.c.label, y.c.label]) });
  }
  const groupOf = new Map();
  const groups = comps.map((c) => {
    const ids2 = c.idx.map((i) => items[i].id);
    ids2.forEach((id) => groupOf.set(id, c.label));
    return { id: c.label, label: c.label, items: ids2, owns: [...new Set(c.idx.flatMap((i) => qowns[i]))].sort() };
  });
  const crossGroupNeeds = [];
  for (const it of items) for (const need of it.needs || []) if (groupOf.get(need) !== groupOf.get(it.id)) crossGroupNeeds.push({ from: it.id, to: need });
  return { groups, crossGroupNeeds, proof: PROOF, maxGroups, itemIds: items.map((i) => i.id) };
}

export function verifyGroups(plan) {
  const out = [];
  const groups = plan.groups || [];
  if (plan.maxGroups && groups.length > plan.maxGroups) out.push(`${groups.length} groups exceed maxGroups ${plan.maxGroups}`);
  const seen = new Map();
  for (const g of groups) for (const id of g.items) {
    if (seen.has(id)) out.push(`item ${id} is in more than one group (${seen.get(id)} and ${g.label})`);
    else seen.set(id, g.label);
  }
  for (const id of plan.itemIds || []) if (!seen.has(id)) out.push(`item ${id} is in no group`);
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      for (const x of groups[i].owns) for (const y of groups[j].owns) {
        if (pathsConflict(x, y)) out.push(`overlap: group ${groups[i].label} owns ${x} and group ${groups[j].label} owns ${y}`);
      }
    }
  }
  return out;
}
