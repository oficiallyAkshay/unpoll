import { GOOGLE_TOKEN_URL, refreshingToken as refreshWith, requestWithFreshToken } from "unpoll/auth";
import { HOSTS } from "./constants.mjs";

const CALENDAR_BASE = `${HOSTS.find((h) => h.includes("www.googleapis.com"))}/calendar/v3`;

// A small Calendar REST client with the shape this source calls: events.list,
// events.watch and channels.stop, each resolving { data } as the googleapis
// client does. A non-2xx answer throws an error whose `code` is the HTTP status
// (410 means the sync token is gone), except 401, a sign-in error.
export function createCalendarClient({ fetch = globalThis.fetch, getAccessToken, base = CALENDAR_BASE } = {}) {
  if (typeof getAccessToken !== "function") throw new TypeError("getAccessToken must be a function");

  async function call(path, { method = "GET", query = {}, body } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    const res = await requestWithFreshToken(getAccessToken, (token) =>
      fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    // A 401 after a read with a fresh token is a sign-in error: unpoll stops with exit 4.
    if (res.status === 401) throw Object.assign(new Error("Calendar refused the sign-in (401)"), { code: "auth", status: 401, transient: false });
    if (!res.ok) throw Object.assign(new Error(`Calendar answered ${res.status}`), { code: res.status });
    const raw = await res.text();
    return { data: raw ? JSON.parse(raw) : {} };
  }

  const calendarPath = (calendarId) => `/calendars/${encodeURIComponent(calendarId)}/events`;
  return {
    events: {
      list: ({ calendarId, ...query }) => call(calendarPath(calendarId), { query }),
      watch: ({ calendarId, requestBody }) => call(`${calendarPath(calendarId)}/watch`, { method: "POST", body: requestBody }),
    },
    channels: {
      stop: ({ requestBody }) => call("/channels/stop", { method: "POST", body: requestBody }),
    },
  };
}

// getAccessToken from an OAuth refresh token (the refresh itself is the core's, unpoll/auth), against Google's token endpoint.
export const refreshingToken = (options) => refreshWith({ ...options, tokenUrl: options.tokenUrl ?? GOOGLE_TOKEN_URL });
