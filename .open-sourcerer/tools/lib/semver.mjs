// Minimal semver for x.y.z versions (no prerelease handling beyond rejection).
const RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parse(v) {
  const m = RE.exec(String(v));
  if (!m) throw new Error(`not a plain semver version: ${v}`);
  return { major: +m[1], minor: +m[2], patch: +m[3] };
}

export function compare(a, b) {
  const x = parse(a), y = parse(b);
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch;
}

// Which bump took `from` to `to`: 'major' | 'minor' | 'patch' | 'none' | 'downgrade'.
export function bumpBetween(from, to) {
  const c = compare(from, to);
  if (c === 0) return 'none';
  if (c > 0) return 'downgrade';
  const a = parse(from), b = parse(to);
  if (b.major > a.major) return 'major';
  if (b.minor > a.minor) return 'minor';
  return 'patch';
}

const ORDER = { none: 0, patch: 1, minor: 2, major: 3 };
export const bumpRank = (b) => ORDER[b];
export const atLeast = (have, need) => ORDER[have] >= ORDER[need];
