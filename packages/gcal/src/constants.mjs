const DAY_MS = 24 * 60 * 60 * 1000;

// Re-arm a watch channel once less than this much of its life remains.
export const CHANNEL_RENEW_FLOOR_MS = DAY_MS;

// A full listing runs at least this often, as a check on drift in the sync token feed.
export const FULL_SYNC_INTERVAL_MS = DAY_MS;

// Runtime hosts, as full URLs, so the worker's new-host rule finds them in main code.
// events.list, events.watch and channels.stop call the Calendar API at the first;
// the client built from the oauth setting gets its access token from the second.
export const HOSTS = ["https://www.googleapis.com", "https://oauth2.googleapis.com"];

// A refresh after a push has no poll around it, so it gets the poll's shortest limit.
export const REFRESH_TIMEOUT_MS = 30000;
