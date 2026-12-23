import { createFileStore, createMemoryStore } from "unpoll";
import { createPeopleClient, refreshingToken } from "./client.mjs";
import { DEFAULT_PERSON_FIELDS, MAX_READS_PER_MINUTE } from "./constants.mjs";
import { createLimiter, syncContacts } from "./sync.mjs";

// unpoll refuses a module built for another version.
export const apiVersion = 1;

const text = (x) => typeof x === "string" && x.trim() !== "";

// The People client a settings file describes: an OAuth client id, and the names
// of the environment variables that hold the refresh token and, when the OAuth
// client has one, its secret. Secrets never sit in the settings file.
function clientFromSettings({ oauth, apiBase, tokenUrl, env }) {
  if (oauth === undefined) throw new TypeError("client needs people.connections.list, or give oauth with a clientId");
  if (oauth === null || typeof oauth !== "object" || !text(oauth.clientId)) throw new TypeError("oauth needs a clientId");
  const { refreshTokenEnv = "GCONTACTS_REFRESH_TOKEN", clientSecretEnv = "GCONTACTS_CLIENT_SECRET" } = oauth;
  const refreshToken = env[refreshTokenEnv];
  if (!text(refreshToken)) throw new TypeError(`the environment variable ${refreshTokenEnv} must hold the refresh token`);
  const getAccessToken = refreshingToken({ clientId: oauth.clientId, clientSecret: env[clientSecretEnv], refreshToken, ...(tokenUrl ? { tokenUrl } : {}) });
  return createPeopleClient({ getAccessToken, ...(apiBase ? { base: apiBase } : {}) });
}

// personFields as one sorted, comma-joined string, so the order never counts as a change.
function normalizeFields(fields) {
  const list = (typeof fields === "string" ? fields.split(",") : fields)?.map?.((f) => String(f).trim());
  if (!Array.isArray(list) || list.length === 0 || list.some((f) => !/^[A-Za-z]+$/.test(f))) {
    throw new TypeError("personFields must be a list of People field names, such as names,emailAddresses");
  }
  return [...new Set(list)].sort().join(",");
}

// Build the Contacts source: a poll-only source with no push (the People API has none).
//
// options:
//   client        the People API: people.connections.list (embedders). Without it,
//                 oauth builds one, so a settings file alone can start the source.
//   oauth         { clientId, refreshTokenEnv?, clientSecretEnv? }: the two names of
//                 environment variables default to GCONTACTS_REFRESH_TOKEN and
//                 GCONTACTS_CLIENT_SECRET.
//   apiBase, tokenUrl   other People and token addresses, for a test server.
//   env           where the oauth variables are read (default: process.env).
//   personFields  the fields of a contact that count (default: names, emailAddresses,
//                 phoneNumbers). A change of this setting makes one full read.
//   account       the account name set on every event (default: "primary").
//   readsPerMinute  a lower limit than the 90 reads a minute the source never passes.
//   stateFile     path of the state file, mode 600. Without it state stays in memory.
//   store         a { read, write } pair that replaces the state file.
//   log           a function that takes { level, message, fields }.
//   now, sleep    replaceable for tests.
//
// The state holds, for each contact, its resource name and etag:
// no name, number or address. An event names a contact and its etag and
// carries nothing else: the embedder reads the contact itself. The sync token is
// saved with the state after a poll has read every page; the poll hands unpoll the
// whole feed, and unpoll commits its own snapshot only after it delivered, so a stop
// between the two repeats a change on the next poll and never loses one.
export async function create(options = {}) {
  const {
    oauth,
    apiBase,
    tokenUrl,
    env = process.env,
    account = "primary",
    stateFile,
    readsPerMinute = MAX_READS_PER_MINUTE,
    log = () => {},
    now = () => Date.now(),
    sleep,
  } = options;
  const client = options.client ?? clientFromSettings({ oauth, apiBase, tokenUrl, env });
  if (typeof client?.people?.connections?.list !== "function") throw new TypeError("client needs people.connections.list");
  if (!Number.isInteger(readsPerMinute) || readsPerMinute < 1 || readsPerMinute > MAX_READS_PER_MINUTE) {
    throw new RangeError(`readsPerMinute must be a whole number from 1 to ${MAX_READS_PER_MINUTE}`);
  }
  const personFields = normalizeFields(options.personFields ?? DEFAULT_PERSON_FIELDS);
  const store = options.store ?? (stateFile ? createFileStore({ path: stateFile }) : createMemoryStore());

  const loaded = (await store.read()) ?? {};
  const state = { personFields: loaded.personFields ?? null, syncToken: loaded.syncToken ?? null, items: Object.fromEntries(Object.entries(loaded.items ?? {}).map(([id, item]) => [id, { etag: item.etag, rev: item.rev }])) };
  // A saved file with a field the state does not keep (an old one) is written once more.
  let stale = JSON.stringify(loaded) !== JSON.stringify(state);
  const save = async () => {
    await store.write(state);
    stale = false;
  };
  const admit = createLimiter({ max: readsPerMinute, now, sleep });
  const say = (level, message, fields = {}) => log({ level, message, fields });

  // A client's own message is not passed on: it could hold a token or a contact. The
  // error keeps only the code and says in fixed words what failed.
  const clean = (err) => {
    const message = err?.code === "auth" ? "Contacts refused the sign-in or the permission" : `a contacts read failed (${err?.code ?? "no code"})`;
    return Object.assign(new Error(message), { code: err?.code, transient: err?.transient });
  };

  // One call at a time.
  let queue = Promise.resolve();
  const serial = (job) => {
    const run = queue.then(job);
    queue = run.catch(() => {});
    return run;
  };

  return {
    name: "gcontacts",

    async poll({ signal } = {}) {
      return serial(async () => {
        let kind;
        try {
          kind = await syncContacts({ client, state, personFields, save, now, sleep, signal, admit, dirty: stale });
        } catch (err) {
          const failed = clean(err);
          say("warn", "a contacts read failed", { code: failed.code });
          throw failed;
        }
        const count = Object.keys(state.items).length;
        say("info", "contacts read", { kind, contacts: count });
        const feed = {};
        for (const [resourceName, held] of Object.entries(state.items)) feed[resourceName] = { resourceName, etag: held.etag, rev: held.rev };
        return feed;
      });
    },

    toEvent(change) {
      if (change.kind === "deleted") {
        return {
          account,
          subject: "contacts",
          dataschema: "urn:unpoll-gcontacts:contact",
          dedupkey: `${change.id}#deleted@${change.rev}`,
          data: { resourceName: change.id, deleted: true },
        };
      }
      return {
        account,
        subject: "contacts",
        dataschema: "urn:unpoll-gcontacts:contact",
        dedupkey: `${change.id}@${change.value.etag}:${change.value.rev}`,
        data: change.value,
      };
    },
  };
}
