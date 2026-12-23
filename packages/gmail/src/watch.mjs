// When to renew the Gmail watch. Pure: plain inputs in, a decision object out.

const DAY_MS = 24 * 60 * 60 * 1000;

// A watch lasts about 7 days. Renewing inside the last 4 days keeps it topped up
// even when the process restarts often, because the expiry is read from storage.
export const WATCH_RENEW_FLOOR_MS = 4 * DAY_MS;

// Reuse the stored watch when its expiry is clear of the floor.
export function decideWatchRenewal({ expirationMs, nowMs, floorMs = WATCH_RENEW_FLOOR_MS }) {
  const expiry = Number(expirationMs);
  if (!Number.isFinite(expiry)) return { renew: true, reason: "no-watch" };
  if (expiry > nowMs + floorMs) return { renew: false, reason: "fresh" };
  return { renew: true, reason: "inside-floor" };
}
