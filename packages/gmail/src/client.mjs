import { createGoogleCaller } from "unpoll/auth";
import { HOSTS } from "./constants.mjs";

const GMAIL_BASE = `${HOSTS.find((h) => h.includes("gmail.googleapis.com"))}/gmail/v1/users/me`;
const HEADER_NAMES = ["From", "Subject", "Date", "Authentication-Results"];

// A small Gmail REST client: a call table over the shared Google caller. fetch and
// getAccessToken are injected, so tests run with no network and no account.
// Every call takes an abort signal. Failures are the shared Google error.
export function createGmailClient({ fetch = globalThis.fetch, getAccessToken, base = GMAIL_BASE } = {}) {
  const call = createGoogleCaller({ name: "Gmail", base, fetch, getAccessToken });
  return {
    // { history: [...], nextPageToken?, historyId }
    listHistory: ({ startHistoryId, pageToken, signal }) =>
      call("/history", { query: { startHistoryId, pageToken, historyTypes: "messageAdded" }, signal }),
    getMessage: (id, { signal } = {}) =>
      call(`/messages/${encodeURIComponent(id)}`, { query: { format: "metadata", metadataHeaders: HEADER_NAMES }, signal }),
    getProfile: ({ signal } = {}) => call("/profile", { signal }),
    // Registers the push watch on the inbox only. Resolves { historyId, expiration } (expiration in ms, as text).
    watch: ({ topicName, signal }) => call("/watch", { method: "POST", body: { topicName, labelIds: ["INBOX"], labelFilterBehavior: "include" }, signal }),
  };
}
