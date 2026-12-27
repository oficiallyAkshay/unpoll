import { randomBytes } from "node:crypto";
import { CHANNEL_RENEW_FLOOR_MS } from "./constants.mjs";

// 24 random bytes from the system CSPRNG, as hex.
export const newChannelToken = () => randomBytes(24).toString("hex");

// Google client errors carry the HTTP status in code, status or response.status.
const hasStatus = (err, wanted) => [err?.code, err?.status, err?.response?.status].some((s) => wanted.includes(Number(s)));
const isGone = (err) => hasStatus(err, [404]);

// A failed sync means the channel is dead only when the calendar or its sync
// state is gone (404 or 410). A rate limit or a server error leaves it in place.
export const isChannelDead = (err) => hasStatus(err, [404, 410]);

// Stop every channel on rec.retired. One that cannot be stopped stays on the
// list until a later pass stops it.
export async function stopRetired({ client, rec, save, onError, signal }) {
  for (const old of [...rec.retired]) {
    try {
      await client.channels.stop({ requestBody: { id: old.id, resourceId: old.resourceId } }, { signal });
    } catch (err) {
      if (!isGone(err)) {
        onError(err);
        continue;
      }
    }
    rec.retired = rec.retired.filter((c) => c !== old);
    await save();
  }
}

// Keep one watch channel armed for a calendar. A channel is replaced when it
// has under 24 hours left, when its address changed, or when the last sync
// failed with 404 or 410 (alive is false). The pending channel is saved
// before events.watch runs (saveNow, a real write; save only marks the state changed), the new channel goes live first, and the old one is
// stopped afterwards.
export async function ensureChannel({ client, calendarId, rec, save, saveNow = save, address, alive, now, randomUUID, randomToken, onError, signal }) {
  if (!address) return { armed: false, reason: "no-address" };
  const current = rec.channel;
  const fresh = alive && current && current.address === address && Date.parse(current.expiration) - now() > CHANNEL_RENEW_FLOOR_MS;
  if (!fresh) {
    const pending ={ id: randomUUID(), token: randomToken(), address };
    rec.pending = pending;
    await saveNow(); // written at once: a crash while the watch runs must find the pending channel
    let res;
    try {
      res = await client.events.watch({
        calendarId,
        requestBody: { id: pending.id, type: "web_hook", address, token: pending.token },
      }, { signal });
    } catch (err) {
      // The token leaves the state with the pending channel, so hide it here.
      const hidden = Object.assign(new Error(String(err?.message ?? err).split(pending.token).join("<redacted>")), { code: err?.code });
      rec.pending = null;
      await save();
      throw hidden;
    }
    const data = res?.data ?? {};
    const expirationMs = Number(data.expiration);
    rec.channel = {
      id: data.id ?? pending.id,
      resourceId: data.resourceId ?? null,
      token: pending.token,
      address,
      expiration: Number.isFinite(expirationMs) ? new Date(expirationMs).toISOString() : null,
    };
    rec.pending = null;
    if (current) rec.retired.push(current);
    await save();
  }
  await stopRetired({ client, rec, save, onError, signal });
  return { armed: true, renewed: !fresh };
}
