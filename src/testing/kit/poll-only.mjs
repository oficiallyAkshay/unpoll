import { SCHEMA_VERSION } from "../../contract/spec.mjs";

// Reference source one: polls only. It holds a feed in memory and reads the
// whole feed on every poll. A source module exports apiVersion and create().
export const apiVersion = SCHEMA_VERSION;

export function create({ account = "account-1", subject = "inbox", items = {} } = {}) {
  let current = structuredClone(items);
  return {
    name: "poll-only",
    // Replace the feed; the next poll sees the difference.
    setItems(next) {
      current = structuredClone(next);
    },
    async poll() {
      return structuredClone(current);
    },
    // The event fields this source knows. unpoll adds the rest.
    toEvent(change) {
      const data = change.kind === "deleted" ? { id: change.id } : { id: change.id, value: change.value };
      return { account, subject, dataschema: "urn:example:item", data };
    },
  };
}
