import { SCHEMA_VERSION } from "../../contract/spec.mjs";

// Reference source three: reads a cursor feed. It holds a list of rows in
// memory, numbered from 1, and the cursor is the number of the last row read.
export const apiVersion = SCHEMA_VERSION;

export function create({ account = "account-1", rows = [] } = {}) {
  let current = structuredClone(rows);
  return {
    name: "cursor-feed",
    // Add a row; the next read gives it.
    add(row) {
      current.push(structuredClone(row));
    },
    // Start at the newest row, so only rows added later are read.
    async startCursor() {
      return { last: current.length };
    },
    async readAfter(cursor) {
      const inputs = current.slice(cursor.last).map((row, i) => ({
        account,
        subject: "rows",
        type: "created",
        dedupkey: `cursor-feed:${cursor.last + i + 1}`,
        dataschema: "urn:example:row",
        data: row,
      }));
      return { inputs, cursor: { last: current.length } };
    },
  };
}
