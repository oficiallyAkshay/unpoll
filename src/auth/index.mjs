import { systemClock } from "../ports/clock.mjs";
import { codedError } from "../ports/coded-error.mjs";

// The OAuth token refresh for a source, against any provider. The client is
// { tokenEndpoint, clientId, clientSecret? }. Tokens are kept as
// { accessToken, refreshToken, expiresAt (epoch ms), scope?, tokenType? }.
// Every network call takes an injectable fetch, so tests use a local endpoint.

const TOKEN_TIMEOUT_MS = 30000;

// Google's OAuth token address, shared by the Gmail, Calendar and Contacts adapters.
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

// permanent: the user must sign in again (exit code auth). transient: try later.
const authError = (message, transient) => Object.assign(codedError("auth", message), { transient });

async function postToken(client, form, { fetch = globalThis.fetch, clock = systemClock }) {
  const body = new URLSearchParams({ ...form, client_id: client.clientId });
  if (client.clientSecret) body.set("client_secret", client.clientSecret);
  let res;
  let text;
  try {
    res = await fetch(client.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    throw authError(`token endpoint could not be reached: ${err.message}`, true);
  }
  let reply;
  try {
    reply = JSON.parse(text);
  } catch {
    throw Object.assign(authError(`token endpoint sent a reply that is not JSON (status ${res.status})`, true), { status: res.status });
  }
  if (!res.ok) {
    const detail = [reply?.error, reply?.error_description].filter(Boolean).join(": ") || `status ${res.status}`;
    throw Object.assign(authError(`token endpoint refused the request: ${detail}`, res.status >= 500 || res.status === 429), { status: res.status });
  }
  if (typeof reply?.access_token !== "string" || reply.access_token === "") {
    throw authError("token endpoint reply holds no access token", true);
  }
  return {
    accessToken: reply.access_token,
    refreshToken: reply.refresh_token,
    expiresAt: clock.now() + (Number(reply.expires_in) || 3600) * 1000,
    scope: reply.scope,
    tokenType: reply.token_type,
  };
}

// A refresh reply usually leaves out the refresh token: keep the one we have.
export async function refreshTokens({ refreshToken, fetch, clock, ...client }) {
  const tokens = await postToken(client, { grant_type: "refresh_token", refresh_token: refreshToken }, { fetch, clock });
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}

// A getAccessToken for a source from an OAuth refresh token: one token request
// at a time, the access token kept until `skewMs` before it expires. A refusal
// of the refresh token (400 or 401) is a sign-in error (code "auth", not
// transient), so unpoll stops with exit 4; any other failure carries the HTTP
// status as its code and is tried again at the next poll. The adapters share it.
export function refreshingToken({ clientId, clientSecret, refreshToken, tokenUrl, fetch = globalThis.fetch, now = () => Date.now(), skewMs = 60000 }) {
  let held = null;
  let inflight = null;

  async function refresh() {
    let tokens;
    try {
      tokens = await refreshTokens({ refreshToken, clientId, clientSecret, tokenEndpoint: tokenUrl || GOOGLE_TOKEN_URL, fetch, clock: { now } });
    } catch (err) {
      if (err.status === undefined) throw err;
      const refused = err.status === 400 || err.status === 401;
      // The adapters keep the answer's text out of the error: only its status.
      throw Object.assign(new Error(`the token endpoint answered ${err.status}`), { code: refused ? "auth" : err.status, transient: !refused });
    }
    held = { token: tokens.accessToken, until: tokens.expiresAt - skewMs };
    return held.token;
  }

  return async ({ force = false } = {}) => {
    if (force && !inflight) held = null; // a 401 shows the held token went stale
    if (held && held.until > now()) return held.token;
    inflight ??= refresh().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

// Sends one request with the held access token. A 401 may mean that token went
// stale, so it reads once more with a fresh one (getAccessToken({ force: true }));
// a second 401 is returned as it is, for the caller to treat as a sign-in error.
// send(token) resolves the fetch response. The adapters share it.
export async function requestWithFreshToken(getAccessToken, send) {
  let res = await send(await getAccessToken());
  if (res.status === 401) {
    await res.text?.().catch(() => "");
    res = await send(await getAccessToken({ force: true }));
  }
  return res;
}
