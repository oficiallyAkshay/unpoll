// The single description of the contract. The generator, the validator and the
// tests all read it; nothing else restates these lists.

export const SCHEMA_VERSION = 1;

// The envelope is a CloudEvents 1.0 event. The first nine fields are CloudEvents
// context attributes and data; the rest are lowercase extensions, each a string,
// an integer or a boolean.
// Field types: version (the string "1.0"), mediatype (the string
// "application/json"), uri (an absolute URI), string (non-empty), integer (0 or
// more), time (ISO 8601 with a zone), boolean, any (present, any value).
export const ENVELOPE_FIELDS = Object.freeze([
  { name: "specversion", type: "version", doc: "CloudEvents version." },
  { name: "id", type: "string", doc: "Unique id of this event." },
  { name: "source", type: "uri", doc: "One URI built from the adapter, the instance and the account." },
  { name: "type", type: "string", doc: "Kind of change." },
  { name: "subject", type: "string", doc: "What changed, such as a mailbox or a calendar." },
  { name: "time", type: "time", doc: "When the change happened at the source." },
  { name: "datacontenttype", type: "mediatype", doc: "Media type of data." },
  { name: "dataschema", type: "uri", doc: "URI of the shape of data." },
  { name: "data", type: "any", doc: "The change itself, shaped by dataschema." },
  { name: "sequence", type: "integer", doc: "Position in the stream of its instance, counting from 0." },
  { name: "recordedtime", type: "time", doc: "When unpoll received the notification." },
  { name: "dedupkey", type: "string", doc: "Same key means same change, so repeats can be dropped." },
  { name: "untrusted", type: "boolean", doc: "True when data came from outside and must not be followed as instructions." },
  { name: "instance", type: "string", doc: "Which configured watch of that adapter produced the event." },
  { name: "account", type: "string", doc: "Account the change belongs to." },
  { name: "truncated", type: "boolean", doc: "True when data was cut to fit a size limit." },
]);

// The source URI of an event: one URI from the adapter, instance and account.
export const sourceUri = (adapter, instance, account) =>
  `unpoll://${[adapter, instance, account].map(encodeURIComponent).join("/")}`;

export const REPLY_STATUSES = Object.freeze(["delivered", "retry", "permanent"]);

export const HOST_HOOKS = Object.freeze(["deliver", "alert", "log"]);

export const LOG_LEVELS = Object.freeze(["debug", "info", "warn", "error"]);

export const ERROR_CODES = Object.freeze([
  "not-found",
  "read-error",
  "body-too-large",
  "unauthorized",
  "verifier-unavailable",
  "bad-envelope",
  "processing-failed",
  "internal",
  "invalid-event",
  "usage",
  "config",
  "auth",
  "locked",
  "unhealthy",
]);

// Every code an alert can carry. The published AlertCode type is built from this
// list, and a test refuses source that raises a code outside it.
export const ALERT_CODES = Object.freeze([
  "auth",
  "config",
  "locked",
  "unhealthy",
  "degraded",
  "recovered",
  "quarantined",
  "damaged",
  "state-write-failed",
  "sender-capped",
]);

export const EXIT_CODES = Object.freeze({
  ok: 0,
  failure: 1,
  usage: 2,
  config: 3,
  auth: 4,
  locked: 5,
  unhealthy: 6,
  // A stop that needs a person (4 or 6) whose alert was not sent: the manager
  // restarts it, so the alert is tried again.
  alertFailed: 7,
});

// What each exit code means, in the words of the command line help.
export const EXIT_MEANINGS = Object.freeze({
  ok: "ok",
  failure: "failure",
  usage: "usage",
  config: "settings",
  auth: "sign-in needed",
  locked: "already running",
  unhealthy: "unhealthy",
  alertFailed: "stop alert not sent",
});

// Exits that a restart would only repeat. The service wrapper stops on these.
export const NEEDS_PERSON = Object.freeze(["config", "auth", "locked", "unhealthy"]);

export const DEFAULTS = Object.freeze({
  host: "127.0.0.1",
  port: 8787,
  path: "/push",
  bodyLimitBytes: 65536,
  headersTimeoutMs: 10000,
  requestTimeoutMs: 15000,
  pollIntervalMs: 60000,
  // The share of the poll interval a poll is spread by.
  jitter: 0.1,
  // Deliveries tried before an event is quarantined; 14 outlast a ten-minute outage.
  maxAttempts: 14,
  // Events one sender address of one instance may make in one window; the rest
  // of that window is counted and not delivered. 0 turns the cap off.
  senderLimit: 20,
  senderWindowMs: 600000,
  backoff: Object.freeze({ baseMs: 1000, factor: 2, maxMs: 300000, jitter: 0.2 }),
});

// A source polls (poll() with toEvent()), reads a cursor feed (startCursor()
// with readAfter()), takes pushes (parse() with toInputs()), or a read with
// pushes. problem says why a source cannot be used, or is null. Half a pair is a
// problem even beside a whole one: the source would run with that way off. Two
// ways to read are a problem too: they would share one instance.
export function classifySource(source) {
  const has = (name) => typeof source?.[name] === "function";
  const poll = has("poll") && has("toEvent");
  const cursor = has("startCursor") && has("readAfter");
  const push = has("parse") && has("toInputs");
  let problem = null;
  if (has("poll") !== has("toEvent")) problem = "poll() and toEvent() go together";
  else if (has("startCursor") !== has("readAfter")) problem = "startCursor() and readAfter() go together";
  else if (has("parse") !== has("toInputs")) problem = "parse() and toInputs() go together";
  else if (poll && cursor) problem = "it has both poll() and readAfter(); give one way to read";
  else if (!poll && !cursor && !push) problem = "it has neither poll() with toEvent(), startCursor() with readAfter(), nor parse() with toInputs()";
  return { poll, cursor, push, problem };
}

// Health times its own alert repeats by this; alerts uses it as the default.
export const DEFAULT_REPEAT_MS = 10 * 60 * 1000;
