import { GOOGLE_TOKEN_URL, refreshingToken as refreshWith, requestWithFreshToken } from "unpoll/auth";
import { HOSTS } from "./constants.mjs";

const GMAIL_BASE = `${HOSTS.find((h) => h.includes("gmail.googleapis.com"))}/gmail/v1/users/me`;
const HEADER_NAMES = ["From", "Subject", "Date", "Authentication-Results"];

// A small Gmail REST client. fetch and getAccessToken are injected, so tests
// run with no network and no account. A non-2xx answer throws an error whose
// `code` is the HTTP status (404 means the cursor or the message is gone).
// A 401 is read once more with a fresh token before it fails.
// signal, where a call takes one, ends a request that unpoll gave up on.
export function createGmailClient({ fetch = globalThis.fetch, getAccessToken, base = GMAIL_BASE } = {}) {
  if (typeof getAccessToken !== "function") throw new TypeError("getAccessToken must be a function");

  async function call(path, { method = "GET", query = {}, body, signal } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) url.searchParams.append(key, String(item));
      }
    }
    const res = await requestWithFreshToken(getAccessToken, (token) =>
      fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      }),
    );
    if (!res.ok) throw Object.assign(new Error(`Gmail answered ${res.status}`), { code: res.status });
    return res.json();
  }

  return {
    // { history: [...], nextPageToken?, historyId }
    listHistory: ({ startHistoryId, pageToken, signal }) =>
      call("/history", { query: { startHistoryId, pageToken, historyTypes: "messageAdded" }, signal }),
    getMessage: (id, { signal } = {}) =>
      call(`/messages/${encodeURIComponent(id)}`, { query: { format: "metadata", metadataHeaders: HEADER_NAMES }, signal }),
    getProfile: ({ signal } = {}) => call("/profile", { signal }),
    // Registers the push watch on the inbox only. Resolves { historyId, expiration } (expiration in ms, as text).
    watch: ({ topicName }) => call("/watch", { method: "POST", body: { topicName, labelIds: ["INBOX"], labelFilterBehavior: "include" } }),
  };
}

// getAccessToken from an OAuth refresh token (the refresh itself is the core's, unpoll/auth), against Google's token endpoint.
export const refreshingToken = (options) => refreshWith({ ...options, tokenUrl: options.tokenUrl ?? GOOGLE_TOKEN_URL });
