import { refreshingToken } from "unpoll/auth";
import { createFileStore, createMemoryStore } from "unpoll";
import { randomUUID as systemUuid } from "node:crypto";
import { ensureChannel, isChannelDead, newChannelToken, stopRetired } from "./channel.mjs";
import { REFRESH_TIMEOUT_MS } from "./constants.mjs";
import { createCalendarClient } from "./client.mjs";
import { describeHeadersForLog, findChannel, parseChannelHeaders, redactor } from "./push.mjs";
import { feedId, hashToken, splitFeedId, syncCalendar } from "./sync.mjs";

// unpoll refuses a module built for another version.
export const apiVersion = 1;

const CANCELLED_KEEP = 1000;
// A calendar that fails this many polls in a row is reported to health as degraded.
const DEGRADED_AFTER = 3;

// The address that caused a change: the organizer, else the creator, lowercased.
// A cancelled event names none.
function senderOf(item) {
  if (item?.status === "cancelled") return "";
  const address = [item?.organizer, item?.creator].find((a) => typeof a === "string" && a.trim() !== "");
  return address ? address.trim().toLowerCase() : "";
}

// The time Google last changed the event, as the event's own time, so unpoll's
// per-sender cap counts a catch-up by when each change happened. Left out when
// Google gave none or it does not parse.
function changedAt(item) {
  const ms = typeof item?.updated === "string" ? Date.parse(item.updated) : NaN;
  return Number.isFinite(ms) ? { time: new Date(ms).toISOString() } : {};
}

const text = (x) => typeof x === "string" && x.trim() !== "";

// The Calendar client a settings file describes: an OAuth client id, and the
// names of the environment variables that hold the refresh token and, when the
// OAuth client has one, its secret. Secrets never sit in the settings file.
function clientFromSettings({ oauth, apiBase, tokenUrl, env }) {
  if (oauth === undefined) throw new TypeError("client needs events.list, or give oauth with a clientId");
  if (oauth === null || typeof oauth !== "object" || !text(oauth.clientId)) throw new TypeError("oauth needs a clientId");
  const { refreshTokenEnv = "GCAL_REFRESH_TOKEN", clientSecretEnv = "GCAL_CLIENT_SECRET" } = oauth;
  const refreshToken = env[refreshTokenEnv];
  if (!text(refreshToken)) throw new TypeError(`the environment variable ${refreshTokenEnv} must hold the refresh token`);
  const getAccessToken = refreshingToken({ clientId: oauth.clientId, clientSecret: env[clientSecretEnv], refreshToken, tokenUrl });
  return createCalendarClient({ getAccessToken, ...(apiBase ? { base: apiBase } : {}) });
}

const blankCalendar = () => ({ cursor: null, lastFullSyncAt: null, items: {}, channel: null, pending: null, retired: [] });

// Build the Calendar source.
//
// options:
//   client      the Calendar API: events.list, events.watch, channels.stop (embedders).
//               Without it, oauth builds one, so a settings file alone can start the source.
//   oauth       { clientId, refreshTokenEnv?, clientSecretEnv? }: the two names of
//               environment variables default to GCAL_REFRESH_TOKEN and GCAL_CLIENT_SECRET.
//   apiBase, tokenUrl   other Calendar and token addresses, for a test server.
//   env         where the oauth variables are read (default: process.env).
//   calendars   calendar ids to follow (default: ["primary"]).
//   account     the account name set on every event (default: "primary").
//   address     the public push URL. Without it the source only polls, and has
//               no parse() or toInputs().
//   stateFile   path of the state file, mode 600. Without it state stays in memory.
//   store       a { read, write } pair that replaces the state file.
//   log         a function that takes { level, message, fields }.
//   now, randomUUID, randomToken   replaceable for tests.
//
// Polling always runs, as the safety net beside push or as the only mode. A push
// holds no content: it proves a channel, then the source calls events.list with
// the stored sync token.
export async function create(options = {}) {
  const {
    oauth,
    apiBase,
    tokenUrl,
    env = process.env,
    calendars = ["primary"],
    account = "primary",
    address,
    stateFile,
    log = () => {},
    now = () => Date.now(),
    randomUUID = systemUuid,
    randomToken = newChannelToken,
  } = options;
  const client = options.client ?? clientFromSettings({ oauth, apiBase, tokenUrl, env });
  if (typeof client?.events?.list !== "function") throw new TypeError("client needs events.list");
  if (address && (typeof client.events.watch !== "function" || typeof client.channels?.stop !== "function")) {
    throw new TypeError("push needs events.watch and channels.stop on the client");
  }
  if (!Array.isArray(calendars) || calendars.length === 0 || calendars.some((c) => typeof c !== "string" || c === "")) {
    throw new TypeError("calendars must be a list of calendar ids");
  }
  const store = options.store ?? (stateFile ? createFileStore({ path: stateFile }) : createMemoryStore());

  const loaded = (await store.read()) ?? {};
  // The channels of a calendar removed from the settings move to state.retired,
  // and the next poll stops them.
  const state = { calendars: {}, cancelled: loaded.cancelled ?? {}, retired: loaded.retired ?? [] };
  for (const [id, rec] of Object.entries(loaded.calendars ?? {})) {
    if (!calendars.includes(id)) state.retired.push(...[rec.channel, ...(rec.retired ?? [])].filter(Boolean));
  }
  for (const id of calendars) state.calendars[id] = { ...blankCalendar(), ...loaded.calendars?.[id] };

  // save marks the state changed; flush writes it once, at the end of a poll or
  // a refresh. An idle poll marks nothing, so it writes nothing and compares nothing.
  let dirty = false;
  const save = async () => {
    dirty = true;
  };
  const flush = async () => {
    if (!dirty) return;
    const keys = Object.keys(state.cancelled);
    for (const key of keys.slice(0, Math.max(0, keys.length - CANCELLED_KEEP))) delete state.cancelled[key];
    await store.write(state);
    dirty = false;
  };

  // Every channel a push may come from, for every calendar.
  const accepted = () =>
    calendars.flatMap((calendarId) => {
      const rec = state.calendars[calendarId];
      return [rec.channel, rec.pending, ...rec.retired].filter(Boolean).map((c) => ({ calendarId, id: c.id, token: c.token }));
    });
  const redact = redactor(() => [...accepted(), ...state.retired].map((c) => c.token));
  const say = (level, message, fields = {}) => log({ level, message, fields });
  const clean = (err) => Object.assign(new Error(redact(err?.message ?? err)), { code: err?.code, transient: err?.transient });

  // One call at a time, so a push refresh and a poll never overlap.
  let queue = Promise.resolve();
  const serial = (job) => {
    const run = queue.then(job);
    queue = run.catch(() => {});
    return run;
  };

  const failing = new Map();

  const syncOne = (calendarId, signal) =>
    syncCalendar({ client, calendarId, rec: state.calendars[calendarId], cancelled: state.cancelled, save, now, signal });

  const refresh = (calendarId) =>
    serial(async () => {
      try {
        await syncOne(calendarId, AbortSignal.timeout(REFRESH_TIMEOUT_MS));
      } finally {
        await flush();
      }
    }).catch((err) => say("warn", "a refresh after a push failed", { calendarId, error: redact(err?.message) }));

  const pollOnce = async ({ signal } = {}) => {
    const failures = [];
    if (state.retired.length > 0 && typeof client.channels?.stop === "function") {
        const onError = (err) => say("warn", "a retired channel could not be stopped", { error: redact(err?.message) });
        await stopRetired({ client, rec: state, save, onError, signal });
      }
      for (const calendarId of calendars) {
        let alive = true;
        try {
          await syncOne(calendarId, signal);
          failing.delete(calendarId);
        } catch (err) {
          failing.set(calendarId, (failing.get(calendarId) ?? 0) + 1);
          alive = !isChannelDead(err);
          failures.push(clean(err));
          say("warn", "a calendar could not be synced", { calendarId, error: failures.at(-1).message });
        }
        try {
          await ensureChannel({
            client,
            calendarId,
            rec: state.calendars[calendarId],
            save,
            saveNow: flush,
            address,
            alive,
            now,
            randomUUID,
            randomToken,
            signal,
            onError: (err) => say("warn", "a retired channel could not be stopped", { calendarId, error: redact(err?.message) }),
          });
        } catch (err) {
          say("warn", "the watch channel could not be armed", { calendarId, error: redact(err?.message) });
        }
      }
      // One failing calendar does not block the others. Its held events stay
      // in the feed, so the core does not read them as deleted.
      if (failures.length === calendars.length) throw failures[0];
      // A calendar that never finished a sync has no held events to keep. Leaving
      // it out would make the core read its events as created later, or as
      // cancelled after a restart, so the poll fails and the core retries.
      if (failures.length > 0 && calendars.some((id) => state.calendars[id].lastFullSyncAt === null)) throw failures[0];
      const feed = {};
      for (const calendarId of calendars) {
        for (const [eventId, item] of Object.entries(state.calendars[calendarId].items)) feed[feedId(calendarId, eventId)] = item;
      }
      return structuredClone(feed);
  };

  const source = {
    name: "gcal",

    async poll({ signal } = {}) {
      return serial(async () => {
        try {
          return await pollOnce({ signal });
        } finally {
          await flush();
        }
      });
    },

    // A calendar that failed its last DEGRADED_AFTER syncs in a row, by id.
    degraded() {
      return [...failing].filter(([, n]) => n >= DEGRADED_AFTER).map(([id, n]) => `calendar ${id} failed to sync on the last ${n} polls`);
    },

    toEvent(change) {
      const { calendarId, eventId } = splitFeedId(change.id);
      if (change.kind === "deleted") {
        const hash = state.cancelled[change.id] ?? hashToken("");
        return {
          account,
          subject: calendarId,
          dataschema: "urn:unpoll-gcal:event",
          dedupkey: `${calendarId}/${eventId}#cancelled@${hash}`,
          data: { calendarId, eventId, status: "cancelled" },
        };
      }
      return {
        account,
        subject: calendarId,
        dataschema: "urn:unpoll-gcal:event",
        dedupkey: `${calendarId}/${eventId}@${change.value.etag}`,
        data: change.value,
        ...changedAt(change.value),
        // Not an event member: unpoll caps the events of one sender address by it.
        sender: senderOf(change.value),
      };
    },
  };
  if (!address) return source;

  return {
    ...source,

    // Reads a push. The body must be empty and the headers must name an accepted
    // channel with its token. A push that is not a first-time "sync" starts a
    // refresh with the stored sync token.
    parse(body, headers) {
      if (typeof body !== "string" || body.trim() !== "") throw new Error("a calendar push has no body");
      const parsed = parseChannelHeaders(headers);
      const hit = parsed.resourceState === null ? null : findChannel(parsed, accepted());
      if (hit === null) {
        say("warn", "a calendar push was refused", describeHeadersForLog(parsed));
        throw new Error("not a push of an accepted channel");
      }
      if (parsed.resourceState !== "sync") void refresh(hit.calendarId);
      return {
        calendarId: hit.calendarId,
        channelId: hit.id,
        resourceState: parsed.resourceState,
        messageNumber: parsed.messageNumber,
        expiration: parsed.expiration,
      };
    },

    // The push says only that a calendar changed, so the input is one notice.
    // The changed events come from the refresh and from poll().
    toInputs(push) {
      if (push.resourceState === "sync") return [];
      return [
        {
          account,
          subject: push.calendarId,
          type: "changed",
          time: new Date(now()).toISOString(),
          dedupkey: `${push.calendarId}/push@${push.channelId}:${push.messageNumber ?? `${push.resourceState}:${push.expiration ?? ""}`}`,
          dataschema: "urn:unpoll-gcal:push",
          data: { calendarId: push.calendarId, resourceState: push.resourceState },
        },
      ];
    },
  };
}
