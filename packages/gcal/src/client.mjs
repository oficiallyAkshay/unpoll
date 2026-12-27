import { createGoogleCaller } from "unpoll/auth";
import { HOSTS } from "./constants.mjs";

const CALENDAR_BASE = `${HOSTS.find((h) => h.includes("www.googleapis.com"))}/calendar/v3`;

// A Calendar REST client: a call table over the shared Google caller, with the
// shape this source calls (events.list, events.watch, channels.stop), each
// resolving { data } as the googleapis client does. Every call takes an abort
// signal. Failures are the shared Google error (410 means the sync token is gone).
export function createCalendarClient({ fetch = globalThis.fetch, getAccessToken, base = CALENDAR_BASE } = {}) {
  const raw = createGoogleCaller({ name: "Calendar", base, fetch, getAccessToken });
  const call = async (path, options) => ({ data: await raw(path, options) });
  const calendarPath = (calendarId) => `/calendars/${encodeURIComponent(calendarId)}/events`;
  return {
    events: {
      list: ({ calendarId, ...query }, { signal } = {}) => call(calendarPath(calendarId), { query, signal }),
      watch: ({ calendarId, requestBody }, { signal } = {}) => call(`${calendarPath(calendarId)}/watch`, { method: "POST", body: requestBody, signal }),
    },
    channels: {
      stop: ({ requestBody }, { signal } = {}) => call("/channels/stop", { method: "POST", body: requestBody, signal }),
    },
  };
}
