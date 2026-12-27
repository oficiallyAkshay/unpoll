import test from "node:test";
import assert from "node:assert/strict";
import { diffSnapshots, emptySnapshot, fingerprint } from "../src/snapshot/index.mjs";

const T0 = 1_000_000;

test("fingerprint ignores key order and tells different values apart", () => {
  assert.equal(fingerprint({ a: 1, b: { c: 2, d: [1, 2] } }), fingerprint({ b: { d: [1, 2], c: 2 }, a: 1 }));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
  assert.notEqual(fingerprint([1, 2]), fingerprint([2, 1]));
  assert.notEqual(fingerprint("1"), fingerprint(1));
});

test("the first look at a source reports every item as created", () => {
  const { changes, snapshot } = diffSnapshots(emptySnapshot(), { a: { n: 1 }, b: { n: 2 } }, { now: T0 });
  assert.deepEqual(changes.map((c) => [c.kind, c.id]), [["created", "a"], ["created", "b"]]);
  assert.deepEqual(Object.keys(snapshot.items), ["a", "b"]);
});

test("an unchanged source reports nothing", () => {
  const first = diffSnapshots(emptySnapshot(), { a: { n: 1 } }, { now: T0 });
  const second = diffSnapshots(first.snapshot, { a: { n: 1 } }, { now: T0 + 1 });
  assert.deepEqual(second.changes, []);
  assert.deepEqual(second.snapshot, first.snapshot);
});

test("a changed item is updated and carries its value and fingerprint", () => {
  const first = diffSnapshots(emptySnapshot(), { a: { n: 1 } }, { now: T0 });
  const { changes } = diffSnapshots(first.snapshot, { a: { n: 2 } }, { now: T0 + 1 });
  assert.equal(changes.length, 1);
  assert.deepEqual({ kind: changes[0].kind, id: changes[0].id, value: changes[0].value }, { kind: "updated", id: "a", value: { n: 2 } });
  assert.equal(changes[0].fingerprint, fingerprint({ n: 2 }));
});

test("a missing item is deleted once", () => {
  const first = diffSnapshots(emptySnapshot(), { a: 1, b: 2 }, { now: T0 });
  const gone = diffSnapshots(first.snapshot, { b: 2 }, { now: T0 + 10 });
  assert.deepEqual(gone.changes.map((c) => [c.kind, c.id, c.deletedAt]), [["deleted", "a", T0 + 10]]);
  const again = diffSnapshots(gone.snapshot, { b: 2 }, { now: T0 + 20 });
  assert.deepEqual(again.changes, []);
});

test("an item that comes back after a delete is created again", () => {
  const first = diffSnapshots(emptySnapshot(), { a: 1 }, { now: T0 });
  const gone = diffSnapshots(first.snapshot, {}, { now: T0 + 1 });
  const back = diffSnapshots(gone.snapshot, { a: 1 }, { now: T0 + 2 });
  assert.deepEqual(back.changes.map((c) => [c.kind, c.id]), [["created", "a"]]);
});

test("a snapshot saved with tombstones by an older unpoll still loads, and the next one has none", () => {
  const saved = { items: { a: fingerprint(1) }, tombstones: { b: T0 }, rev: 3 };
  const { changes, snapshot } = diffSnapshots(saved, { a: 2 }, { now: T0 + 1 });
  assert.deepEqual(changes.map((c) => [c.kind, c.id, c.rev]), [["updated", "a", 4]]);
  assert.deepEqual(snapshot, { items: { a: fingerprint(2) }, rev: 4 });
});

test("ids such as __proto__ are plain ids and the inputs are not changed", () => {
  const current = JSON.parse('{"__proto__": {"n": 1}, "b": 2}');
  const prev = emptySnapshot();
  const frozen = JSON.stringify(prev);
  const { changes, snapshot } = diffSnapshots(prev, current, { now: T0 });
  assert.deepEqual(changes.map((c) => c.id), ["__proto__", "b"]);
  assert.equal(Object.hasOwn(snapshot.items, "__proto__"), true);
  assert.equal(JSON.stringify(prev), frozen);
  const next = diffSnapshots(JSON.parse(JSON.stringify(snapshot)), {}, { now: T0 + 1 });
  assert.deepEqual(next.changes.map((c) => c.kind), ["deleted", "deleted"]);
});

test("rev counts the polls that found a change, and each change carries it", () => {
  const first = diffSnapshots(emptySnapshot(), { a: 1 }, { now: T0 });
  assert.deepEqual([first.snapshot.rev, first.changes[0].rev], [1, 1]);
  const quiet = diffSnapshots(first.snapshot, { a: 1 }, { now: T0 + 1 });
  assert.equal(quiet.snapshot.rev, 1);
  const again = diffSnapshots(first.snapshot, { a: 2, b: 1 }, { now: T0 + 2 });
  assert.deepEqual(again.changes.map((c) => c.rev), [2, 2]);
  assert.equal(again.snapshot.rev, 2);
  const older = { items: first.snapshot.items };
  assert.equal(diffSnapshots(older, { a: 5 }, { now: T0 }).changes[0].rev, 1);
});

test("a snapshot that is not shaped right is refused", () => {
  assert.throws(() => diffSnapshots({ items: [] }, {}, { now: T0 }), TypeError);
  assert.throws(() => diffSnapshots(emptySnapshot(), [1], { now: T0 }), TypeError);
  assert.throws(() => diffSnapshots(emptySnapshot(), {}, {}), TypeError);
});
