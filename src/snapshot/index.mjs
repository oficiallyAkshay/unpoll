import { createHash } from "node:crypto";

const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// A short stable hash of a value, the same whatever order its keys come in.
export function fingerprint(value) {
  return createHash("sha256").update(canonical(value)).digest("hex").slice(0, 32);
}

// What a source looked like at its last poll: id -> fingerprint of each item.
// rev counts the polls that found a change; every change carries the rev it was
// found at, so repeating a poll from the same snapshot gives the same changes.
export const emptySnapshot = () => ({ items: {}, rev: 0 });

// Compare the last snapshot with what the source holds now (an object of id ->
// item). Returns the changes (created, updated, deleted) and the next snapshot.
// A delete is reported once, as the next snapshot no longer holds the item, so
// a source that keeps omitting it does not repeat it; an item that returns is
// created again. Neither input is changed.
export function diffSnapshots(prev, current, { now } = {}) {
  if (!isRecord(prev) || !isRecord(prev.items)) throw new TypeError("snapshot must hold items");
  if (!isRecord(current)) throw new TypeError("current must be an object of id to item");
  if (!Number.isFinite(now)) throw new TypeError("now must be a time in milliseconds");

  const rev = (prev.rev ?? 0) + 1;
  const changes = [];
  const items = [];
  for (const [id, value] of Object.entries(current)) {
    const print = fingerprint(value);
    items.push([id, print]);
    if (!Object.hasOwn(prev.items, id)) changes.push({ kind: "created", id, value, fingerprint: print, rev });
    else if (prev.items[id] !== print) changes.push({ kind: "updated", id, value, fingerprint: print, rev });
  }

  for (const id of Object.keys(prev.items)) {
    if (!Object.hasOwn(current, id)) changes.push({ kind: "deleted", id, deletedAt: now, rev });
  }

  return {
    changes,
    snapshot: {
      items: Object.fromEntries(items),
      rev: changes.length ? rev : rev - 1,
    },
  };
}
