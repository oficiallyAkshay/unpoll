import { ENVELOPE_FIELDS, REPLY_STATUSES } from "./spec.mjs";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isCount = (x) => Number.isSafeInteger(x) && x >= 0;

const CHECKS = {
  version: { ok: (x) => x === "1.0", want: 'the string "1.0"' },
  mediatype: { ok: (x) => x === "application/json", want: 'the string "application/json"' },
  uri: { ok: (x) => typeof x === "string" && URL.canParse(x), want: "an absolute URI" },
  string: { ok: (x) => typeof x === "string" && x.length > 0, want: "a non-empty string" },
  integer: { ok: isCount, want: "a non-negative integer" },
  time: {
    ok: (x) => typeof x === "string" && ISO_TIME.test(x) && !Number.isNaN(Date.parse(x)),
    want: "an ISO 8601 time with a zone",
  },
  boolean: { ok: (x) => typeof x === "boolean", want: "true or false" },
  any: { ok: (x) => x !== undefined, want: "present" },
};

const REPLY_KEYS = ["status", "retryAfterMs", "reason"];

const result = (value, issues) => (issues.length ? { ok: false, issues } : { ok: true, value });

const notObject = [{ path: "$", message: "must be an object" }];

// Validation issues as one line of text for a person.
export const describeIssues = (issues) => issues.map((i) => `${i.path} ${i.message}`).join("; ");

export function validateEvent(value) {
  if (!isObject(value)) return result(value, notObject);
  const issues = [];
  for (const { name, type } of ENVELOPE_FIELDS) {
    if (!(name in value)) issues.push({ path: name, message: "is required" });
    else if (!CHECKS[type].ok(value[name])) issues.push({ path: name, message: `must be ${CHECKS[type].want}` });
  }
  const known = new Set(ENVELOPE_FIELDS.map((f) => f.name));
  for (const key of Object.keys(value)) {
    if (!known.has(key)) issues.push({ path: key, message: "is not allowed" });
  }
  return result(value, issues);
}

export function validateReply(value) {
  if (!isObject(value)) return result(value, notObject);
  const issues = [];
  if (!REPLY_STATUSES.includes(value.status)) {
    issues.push({ path: "status", message: `must be one of ${REPLY_STATUSES.join(", ")}` });
  }
  if ("retryAfterMs" in value && !(value.status === "retry" && isCount(value.retryAfterMs))) {
    issues.push({ path: "retryAfterMs", message: "must be a non-negative integer, on a retry reply only" });
  }
  if ("reason" in value && typeof value.reason !== "string") {
    issues.push({ path: "reason", message: "must be a string" });
  }
  for (const key of Object.keys(value)) {
    if (!REPLY_KEYS.includes(key)) issues.push({ path: key, message: "is not allowed" });
  }
  return result(value, issues);
}
