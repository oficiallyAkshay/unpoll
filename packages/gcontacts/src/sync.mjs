import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, MAX_ATTEMPTS, MAX_READS_PER_MINUTE, WINDOW_MS } from "./constants.mjs";

// The People API says a sync token is no longer valid with a 410, or with a 400
// that names EXPIRED_SYNC_TOKEN. The error shows as a bare code, an HTTP style
// response status, a reason, or the name inside the message.
export function isSyncTokenGone(err) {
  if (err?.code === 410 || err?.response?.status === 410) return true;
  return /EXPIRED_SYNC_TOKEN/.test(`${err?.reason ?? ""} ${err?.message ?? ""}`);
}

// A sync token Google does not accept at all (a damaged or made-up one) is a 400
// INVALID_ARGUMENT, with no EXPIRED_SYNC_TOKEN. Asked with a token, that answer means
// the same: one full read. If the full read is refused too, its error goes up.
function isSyncTokenRefused(err) {
  return isSyncTokenGone(err) || (err?.code === 400 && err?.reason === "INVALID_ARGUMENT");
}

const defaultSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

// A limit of reads in a sliding minute: a read waits until the oldest read of the
// last minute is a minute old.
export function createLimiter({ max = MAX_READS_PER_MINUTE, now, sleep = defaultSleep }) {
  const stamps = [];
  return async function admit(signal) {
    for (;;) {
      const t = now();
      while (stamps.length && t - stamps[0] >= WINDOW_MS) stamps.shift();
      if (stamps.length < max) {
        stamps.push(t);
        return;
      }
      await sleep(stamps[0] + WINDOW_MS - t, signal);
    }
  };
}

// One read, within the limit; a 429 waits (the Retry-After time, else a doubling
// backoff) and reads again, up to MAX_ATTEMPTS reads.
function reader({ client, admit, sleep = defaultSleep, signal }) {
  return async (params) => {
    for (let attempt = 1; ; attempt += 1) {
      signal?.throwIfAborted();
      await admit(signal);
      signal?.throwIfAborted();
      try {
        return (await client.people.connections.list(params, { signal }))?.data ?? {};
      } catch (err) {
        if (err?.code !== 429 || attempt >= MAX_ATTEMPTS) throw err;
        await sleep(Math.min(BACKOFF_MAX_MS, err.retryAfterMs ?? BACKOFF_BASE_MS * 2 ** (attempt - 1)), signal);
      }
    }
  };
}

// Google marks a deleted contact (metadata.deleted) only when the read asks for the
// metadata field; without it the deleted contact comes back as a bare resource name
// and etag, which reads as a change. So every read asks for it, whatever personFields says.
const withMetadata = (fields) => (fields.split(",").includes("metadata") ? fields : `${fields},metadata`);

// Read every page. Pages are reduced at once to { resourceName, etag, deleted }:
// nothing of a contact stays in memory but those three.
async function readAll(read, { personFields, syncToken }) {
  const people = [];
  let pageToken;
  let nextSyncToken = null;
  do {
    const data = await read({
      resourceName: "people/me",
      personFields: withMetadata(personFields),
      pageSize: 1000,
      requestSyncToken: true,
      ...(syncToken ? { syncToken } : {}),
      ...(pageToken ? { pageToken } : {}),
    });
    for (const person of data.connections ?? []) {
      if (typeof person?.resourceName !== "string") continue;
      people.push({
        resourceName: person.resourceName,
        etag: person.etag ?? "",
        deleted: person.metadata?.deleted === true,
      });
    }
    pageToken = data.nextPageToken || undefined;
    if (data.nextSyncToken) nextSyncToken = data.nextSyncToken;
  } while (pageToken);
  return { people, nextSyncToken };
}

// What one contact is after a read. Same etag: the held record, so no event. A
// new etag: a new record. Google changes the etag with every change of a contact.
function place(held, person) {
  if (!held) return { etag: person.etag, rev: 0 };
  if (held.etag !== person.etag) return { etag: person.etag, rev: held.rev };
  return { etag: held.etag, rev: held.rev };
}

// Bring the state up to date; resolves with the kind of read that ran. State is
// changed only after every page came: an error on any page leaves it as it was.
//   a full read: no token yet, a change of personFields, or an expired token (one
//   full read, never a second one in the same call)
//   an incremental read: the changes since the token, a deleted contact has
//   metadata.deleted.
export async function syncContacts({ client, state, personFields, save, now, sleep, signal, admit, dirty = false }) {
  const read = reader({ client, admit: admit, sleep, signal });
  const fieldsChanged = state.personFields !== personFields;

  const full = async () => {
    const { people, nextSyncToken } = await readAll(read, { personFields });
    const items = {};
    for (const person of people) if (!person.deleted) items[person.resourceName] = place(state.items[person.resourceName], person);
    await commit({ items, syncToken: nextSyncToken });
    return "full";
  };
  // Saves only when the poll changed the contacts or the fields, or the file held
  // more than the state (`dirty`): an idle poll writes nothing. The newer token stays in memory; the saved one still works
  // (an expired one gives one full read).
  const commit = async ({ items, syncToken }) => {
    const changed = dirty || state.personFields !== personFields || !state.syncToken || JSON.stringify(state.items) !== JSON.stringify(items);
    state.items = items;
    state.syncToken = syncToken;
    state.personFields = personFields;
    if (changed) await save();
  };

  if (!state.syncToken || fieldsChanged) {
    return full();
  }
  try {
    const { people, nextSyncToken } = await readAll(read, { personFields, syncToken: state.syncToken });
    const items = { ...state.items };
    for (const person of people) {
      if (person.deleted) delete items[person.resourceName];
      else items[person.resourceName] = place(items[person.resourceName], person);
    }
    await commit({ items, syncToken: nextSyncToken ?? state.syncToken });
    return "incremental";
  } catch (err) {
    if (!isSyncTokenRefused(err)) throw err;
    return full();
  }
}
