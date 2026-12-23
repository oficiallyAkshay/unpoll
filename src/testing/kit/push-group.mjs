import { SCHEMA_VERSION } from "../../contract/spec.mjs";

// Reference source two: a fake push group. One push body can carry changes for
// several instances (a group of watches under one account). It reads a body and
// turns it into inputs; it never calls anything.
export const apiVersion = SCHEMA_VERSION;

const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

export function create({ account = "account-1", instances = ["group-a", "group-b"] } = {}) {
  return {
    name: "push-group",
    // A push body is JSON: { sentAt, changes: [{ instance, id, rev, kind? }] }.
    parse(body) {
      const push = JSON.parse(body);
      if (!isRecord(push) || typeof push.sentAt !== "string" || !Array.isArray(push.changes) || push.changes.length === 0) {
        throw new Error("not a push of this group");
      }
      for (const change of push.changes) {
        if (!isRecord(change) || !instances.includes(change.instance) || typeof change.id !== "string" || !Number.isSafeInteger(change.rev)) {
          throw new Error("a change in the push is not valid");
        }
      }
      return push;
    },
    toInputs(push) {
      return push.changes.map((change) => ({
        instance: change.instance,
        account,
        subject: "group",
        type: change.kind ?? "updated",
        dedupkey: `push-group:${change.instance}:${change.id}:${change.rev}`,
        time: push.sentAt,
        dataschema: "urn:example:group-change",
        data: { id: change.id },
      }));
    },
  };
}
