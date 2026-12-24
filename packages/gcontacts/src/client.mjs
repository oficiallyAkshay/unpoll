import { GOOGLE_TOKEN_URL, refreshingToken as refreshWith, requestWithFreshToken } from "unpoll/auth";
import { HOSTS } from "./constants.mjs";

const PEOPLE_BASE = `${HOSTS.find((h) => h.includes("people.googleapis.com"))}/v1`;

const QUOTA = /RATE_LIMIT_EXCEEDED|RESOURCE_EXHAUSTED|rateLimitExceeded|userRateLimitExceeded/;

// A small People REST client with the one call this source makes, read only:
// people.connections.list, resolving { data } as the googleapis client does.
// A non-2xx answer throws an error with a fixed message, never the body of the
// answer: the `code` is the HTTP status, with these cases:
//   401 twice (the second read with a fresh token), and 403 that is no quota answer   code "auth" (a sign-in or permission error)
//   400 holding EXPIRED_SYNC_TOKEN         code 400, reason "EXPIRED_SYNC_TOKEN"
//   400 holding INVALID_ARGUMENT           code 400, reason "INVALID_ARGUMENT" (what Google answers to a sync token it does not accept at all)
//   429, and 403 that is a quota answer    code 429, retryAfterMs from Retry-After
export function createPeopleClient({ fetch = globalThis.fetch, getAccessToken, base = PEOPLE_BASE } = {}) {
  if (typeof getAccessToken !== "function") throw new TypeError("getAccessToken must be a function");

  async function get(path, query, signal) {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    const res = await requestWithFreshToken(getAccessToken, (token) =>
      fetch(url, { method: "GET", headers: { Authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) }),
    );
    if (!res.ok) throw await failure(res);
    const raw = await res.text();
    return { data: raw ? JSON.parse(raw) : {} };
  }

  return {
    people: {
      connections: {
        list: ({ resourceName = "people/me", ...query }, { signal } = {}) => get(`/${resourceName}/connections`, query, signal),
      },
    },
  };
}

async function failure(res) {
  const body = await res.text().catch(() => "");
  const quota = QUOTA.test(body);
  if (res.status === 401 || (res.status === 403 && !quota)) {
    return Object.assign(new Error(`Contacts refused the request (${res.status})`), { code: "auth", status: res.status, transient: false });
  }
  if (res.status === 429 || (res.status === 403 && quota)) {
    const header = res.headers?.get?.("retry-after");
    const seconds = header ? Number(header) : NaN;
    const retryAfterMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
    return Object.assign(new Error("Contacts asked for fewer reads (429)"), { code: 429, transient: true, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  }
  const reason = res.status !== 400 ? undefined : body.includes("EXPIRED_SYNC_TOKEN") ? "EXPIRED_SYNC_TOKEN" : body.includes("INVALID_ARGUMENT") ? "INVALID_ARGUMENT" : undefined;
  return Object.assign(new Error(`Contacts answered ${res.status}`), { code: res.status, ...(reason ? { reason } : {}) });
}

// getAccessToken from an OAuth refresh token (the refresh itself is the core's, unpoll/auth), against Google's token endpoint.
export const refreshingToken = (options) => refreshWith({ ...options, tokenUrl: options.tokenUrl ?? GOOGLE_TOKEN_URL });
