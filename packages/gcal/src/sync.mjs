import { createHash } from "node:crypto";
import { FULL_SYNC_INTERVAL_MS } from "./constants.mjs";

// The Calendar API answers 410 when a sync token is no longer valid. The error
// shows either as a bare code or as an HTTP style response status.
export const isSyncTokenGone = (err) => err?.code === 410 || err?.response?.status === 410;

// A short stable hash of the sync token a change was found with.
export const hashToken = (token) =>
  createHash("sha256")
    .update(String(token ?? ""), "utf8")
    .digest("hex")
    .slice(0, 16);

export const feedId = (calendarId, eventId) => `${calendarId}/${eventId}`;

export function splitFeedId(id) {
  const cut = id.lastIndexOf("/");
  return { calendarId: id.slice(0, cut), eventId: id.slice(cut + 1) };
}

const itemOf = (calendarId, event) => ({
  calendarId,
  eventId: event.id,
  etag: event.etag ?? "",
  status: event.status ?? "confirmed",
  summary: event.summary ?? "",
  start: event.start ?? null,
  end: event.end ?? null,
  updated: event.updated ?? null,
  recurringEventId: event.recurringEventId ?? null,
  originalStartTime: event.originalStartTime ?? null,
  // Kept so the source can name the sender of a change: unpoll caps the events
  // of one address by it.
  organizer: event.organizer?.email ?? null,
  creator: event.creator?.email ?? null,
});

// A cancelled occurrence of a repeating meeting is an item of its own: it names
// its series and the start it no longer has. Other cancelled events are dropped.
const kept = (event) => event.status !== "cancelled" || Boolean(event.recurringEventId);

function listPage(client, calendarId, syncToken, pageToken, signal) {
  const params = { calendarId, showDeleted: true, singleEvents: false, maxResults: 250 };
  if (syncToken) params.syncToken = syncToken;
  if (pageToken) params.pageToken = pageToken;
  return client.events.list(params, { signal });
}

// Apply the changes since the stored sync token. The cursor, with its page
// token while a listing is half read, marks the state changed when it moves.
async function incremental({ client, calendarId, rec, cancelled, save, signal }) {
  const inputToken = rec.cursor.syncToken;
  const hash = hashToken(inputToken);
  let pageToken = rec.cursor.pageToken;
  let nextSyncToken;
  do {
    const data = (await listPage(client, calendarId, inputToken, pageToken, signal))?.data ?? {};
    let changed = false;
    for (const event of data.items ?? []) {
      if (kept(event)) {
        rec.items[event.id] = itemOf(calendarId, event);
        changed = true;
      } else if (Object.hasOwn(rec.items, event.id)) {
        delete rec.items[event.id];
        cancelled[feedId(calendarId, event.id)] = hash;
        changed = true;
      }
    }
    pageToken = data.nextPageToken || undefined;
    if (data.nextSyncToken) nextSyncToken = data.nextSyncToken;
    const syncToken = pageToken ? inputToken : (nextSyncToken ?? inputToken);
    if (pageToken || syncToken !== rec.cursor.syncToken || rec.cursor.pageToken !== undefined) changed = true;
    rec.cursor = pageToken ? { syncToken: inputToken, pageToken } : { syncToken };
    // Marks the state changed; nothing is marked when the page held nothing new.
    if (changed) await save();
  } while (pageToken);
}

// List everything and compare with what was held: an event that is gone counts
// as cancelled, keyed by the sync token the resync started from.
async function fullSync({ client, calendarId, rec, cancelled, save, now, signal }) {
  const inputToken = rec.cursor?.syncToken;
  const fresh = {};
  let pageToken;
  let nextSyncToken;
  do {
    const data = (await listPage(client, calendarId, undefined, pageToken, signal))?.data ?? {};
    for (const event of data.items ?? []) if (kept(event)) fresh[event.id] = itemOf(calendarId, event);
    pageToken = data.nextPageToken || undefined;
    if (data.nextSyncToken) nextSyncToken = data.nextSyncToken;
  } while (pageToken);
  const hash = hashToken(inputToken);
  for (const eventId of Object.keys(rec.items)) {
    if (!Object.hasOwn(fresh, eventId)) cancelled[feedId(calendarId, eventId)] = hash;
  }
  rec.items = fresh;
  rec.cursor = nextSyncToken ? { syncToken: nextSyncToken } : null;
  rec.lastFullSyncAt = now();
  await save();
}

// Bring one calendar up to date. A full listing runs first, every 24 hours and
// after a 410. Resolves with the kind of sync that ran.
export async function syncCalendar(args) {
  const { rec, now } = args;
  const due = rec.lastFullSyncAt === null || now() - rec.lastFullSyncAt >= FULL_SYNC_INTERVAL_MS;
  if (due || !rec.cursor?.syncToken) {
    await fullSync(args);
    return "full";
  }
  try {
    await incremental(args);
    return "incremental";
  } catch (err) {
    if (!isSyncTokenGone(err)) throw err;
    await fullSync(args);
    return "full";
  }
}
