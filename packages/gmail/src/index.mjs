import { refreshingToken } from "unpoll/auth";
import { addressOf, checkDmarc, findHeader } from "./dmarc.mjs";
import { createGmailClient } from "./client.mjs";
import { MAX_MESSAGES, dedupKeyFor, isGone, readAfter } from "./cursor.mjs";
import { CodedError, isForAccount, parseEnvelope, requirePushSettings, verifyPush } from "./push.mjs";
import { decideWatchRenewal } from "./watch.mjs";

export { createGmailClient };

// The contract version this source is written for (unpoll/contract SCHEMA_VERSION).
export const apiVersion = 1;

// strict: deliver a message only when the sender passed DMARC.
// keep-everything: deliver every inbox message and record the DMARC result in data.
// strict is the default. Whether keep-everything should become the default is
// an open question the owner has not approved.
export const ACCEPT_FILTERS = Object.freeze(["strict", "keep-everything"]);
export const DEFAULT_ACCEPT_FILTER = "strict";

const headerValue = (message, name) => findHeader(message.payload?.headers, name)[0] ?? "";

// The event fields this source knows for one Gmail message. unpoll adds the rest.
export function messageToInput(message, { account, dmarc, nowMs }) {
  const internal = Number(message.internalDate);
  return {
    account,
    subject: "mailbox",
    type: "gmail.message.added",
    dedupkey: dedupKeyFor(message.id),
    time: new Date(Number.isFinite(internal) && internal > 0 ? internal : nowMs).toISOString(),
    dataschema: "urn:unpoll-gmail:gmail.message.v1",
    data: {
      messageId: message.id,
      threadId: message.threadId ?? null,
      from: headerValue(message, "from"),
      subject: headerValue(message, "subject"),
      date: headerValue(message, "date"),
      snippet: message.snippet ?? "",
      labelIds: message.labelIds ?? [],
      dmarc: dmarc.result,
      dmarcPass: dmarc.pass,
    },
    untrusted: true,
    // Not an event member: unpoll caps the events of one sender address by it.
    sender: addressOf(headerValue(message, "from")),
  };
}

const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const text = (x) => typeof x === "string" && x.trim() !== "";

// The Gmail client a settings file describes: an OAuth client id, and the names
// of the environment variables that hold the refresh token and, when the OAuth
// client has one, its secret. Secrets never sit in the settings file.
function clientFromSettings({ oauth, apiBase, tokenUrl, env }) {
  if (!isRecord(oauth) || !text(oauth.clientId)) throw new CodedError("config", "client, or oauth with a clientId, is required");
  const { refreshTokenEnv = "GMAIL_REFRESH_TOKEN", clientSecretEnv = "GMAIL_CLIENT_SECRET" } = oauth;
  const refreshToken = env[refreshTokenEnv];
  if (!text(refreshToken)) throw new CodedError("config", `the environment variable ${refreshTokenEnv} must hold the refresh token`);
  const getAccessToken = refreshingToken({ clientId: oauth.clientId, clientSecret: env[clientSecretEnv], refreshToken, tokenUrl });
  return createGmailClient({ getAccessToken, ...(apiBase ? { base: apiBase } : {}) });
}

// A refused sign-in (401) stops unpoll with exit 4, so a person signs in again.
const signInError = (err) =>
  err?.code === 401 || err?.status === 401 ? Object.assign(new CodedError("auth", "Gmail refused the sign-in (401)"), { transient: false }) : err;

const memoryStore = () => {
  const data = new Map();
  return { get: async (key) => data.get(key), set: async (key, value) => void data.set(key, value) };
};

// The Gmail source: a cursor feed that unpoll reads on its poll interval, the
// safety net. With the push settings it also takes Pub/Sub pushes; a push
// carries no mail, so it only starts the next read at once.
//
// options (all plain JSON except where noted, so a settings file can give them):
//   account             the mailbox, required
//   client              a Gmail client object (embedders); else oauth builds one
//   oauth               { clientId, refreshTokenEnv?, clientSecretEnv? }
//   apiBase, tokenUrl   other Gmail and token addresses, for a test server
//   maxMessagesPerRead  the most messages one read fetches (default 100)
//   acceptFilter, trustedServerId   the sender check
//   audience, serviceAccountEmail, verifier (object)   the push check; all or none
//   topicName, store (object)   for renewWatch(); store defaults to memory
//   backfill (function)  fills the gap after Gmail said the cursor is too old
//   log (function)       takes { level, message, fields }; warns when a gap is skipped
export function create({
  account,
  client,
  oauth,
  apiBase,
  tokenUrl,
  env = process.env,
  maxMessagesPerRead = MAX_MESSAGES,
  audience,
  serviceAccountEmail,
  verifier,
  store = memoryStore(),
  topicName,
  acceptFilter = DEFAULT_ACCEPT_FILTER,
  trustedServerId,
  backfill,
  log = () => {},
  clock = { now: () => Date.now() },
} = {}) {
  if (!text(account)) throw new CodedError("config", "account is required");
  if (!ACCEPT_FILTERS.includes(acceptFilter)) throw new CodedError("config", `acceptFilter must be one of: ${ACCEPT_FILTERS.join(", ")}`);
  if (!Number.isSafeInteger(maxMessagesPerRead) || maxMessagesPerRead < 1) throw new CodedError("config", "maxMessagesPerRead must be a whole number from 1 up");
  const pushes = [audience, serviceAccountEmail, verifier].some((x) => x !== undefined);
  if (pushes) {
    requirePushSettings({ audience, serviceAccountEmail, account });
    if (typeof verifier?.verifyIdToken !== "function") throw new CodedError("config", "verifier.verifyIdToken is required");
  }
  const gmail = client ?? clientFromSettings({ oauth, apiBase, tokenUrl, env });

  const dmarcOf = (message) => checkDmarc(message.payload?.headers, { trustedServerId });
  const toInput = (message) => messageToInput(message, { account, dmarc: dmarcOf(message), nowMs: clock.now() });
  const accept = (message) => acceptFilter === "keep-everything" || dmarcOf(message).pass;

  // The mailbox's current position, where reading starts.
  async function position(signal) {
    const profile = await gmail.getProfile({ signal });
    if (!profile?.historyId) throw new Error("the Gmail profile has no historyId");
    return { startHistoryId: String(profile.historyId) };
  }

  // History ids and a time only: no mail content. A broken log hook must not
  // fail the read, or the cursor would never move on.
  const warnSkipped = (from, to) => {
    try {
      log({
        level: "warn",
        message: "Gmail no longer knows the cursor and no backfill is set: mail was skipped",
        fields: { fromHistoryId: String(from.startHistoryId), toHistoryId: to.startHistoryId, at: new Date(clock.now()).toISOString() },
      });
    } catch {}
  };

  const source = {
    name: "gmail",

    startCursor: () => position().catch((err) => Promise.reject(signInError(err))),

    // Gmail answers 404 when the cursor is too old. The read then starts again
    // at the mailbox's current position, read before the backfill, so mail that
    // lands during the backfill is read next time.
    async readAfter(cursor, { signal } = {}) {
      try {
        const read = await readAfter({ client: gmail, cursor, signal, maxMessages: maxMessagesPerRead });
        return { inputs: read.messages.filter(accept).map(toInput), cursor: read.cursor };
      } catch (err) {
        if (!isGone(err)) throw signInError(err);
        try {
          const next = await position(signal);
          if (backfill) await backfill();
          else warnSkipped(cursor, next);
          return { inputs: [], cursor: next };
        } catch (failed) {
          throw signInError(failed);
        }
      }
    },
  };
  if (!pushes) return source;

  return Object.assign(source, {
    // For unpoll's `verify` option: checks the Pub/Sub ID token on a push.
    verify: ({ headers }) => verifyPush({ headers, verifier, audience, serviceAccountEmail }),

    // A push for another mailbox parses fine and is marked foreign.
    parse(body) {
      const push = parseEnvelope(body);
      push.foreign = !isForAccount(push, account);
      return push;
    },

    // A push only says "something changed": it gives no input, and unpoll
    // starts the next read at once.
    toInputs: () => [],

    // Registers the watch, or renews it when less than 4 days are left. Call it
    // on a timer (once an hour is plenty).
    async renewWatch({ force = false } = {}) {
      const decision = decideWatchRenewal({ expirationMs: await store.get("watchExpiration"), nowMs: clock.now() });
      if (!force && !decision.renew) return { renewed: false, reason: decision.reason };
      const watch = await gmail.watch({ topicName });
      await store.set("watchExpiration", Number(watch.expiration));
      return { renewed: true, reason: force ? "forced" : decision.reason };
    },
  });
}
