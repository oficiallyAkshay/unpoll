import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { GOOGLE_TOKEN_URL, refreshTokens, requestWithFreshToken } from "../src/auth/index.mjs";
import { createFakeClock } from "../src/testing/index.mjs";

// A token endpoint on the loopback interface. Each request is recorded; the
// replies are played in order ({ status, body }), then a default success.
async function fakeEndpoint(t, replies = []) {
  const requests = [];
  const queue = [...replies];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, type: req.headers["content-type"], form: Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())) });
    const reply = queue.shift() ?? { status: 200, body: { access_token: "at-default", expires_in: 3600, token_type: "Bearer" } };
    res.writeHead(reply.status, { "Content-Type": "application/json" });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { url: `http://127.0.0.1:${server.address().port}/token`, requests };
}

const client = (tokenEndpoint) => ({
  authEndpoint: "http://127.0.0.1:1/authorize",
  tokenEndpoint,
  clientId: "client-1",
  clientSecret: "secret-1",
  scopes: ["read", "write"],
});

const NOW = Date.UTC(2026, 0, 1);
const clock = () => createFakeClock(NOW);


test("refreshTokens keeps the old refresh token when the reply has none, and takes a new one when given", async (t) => {
  const endpoint = await fakeEndpoint(t, [
    { status: 200, body: { access_token: "at-2", expires_in: 60 } },
    { status: 200, body: { access_token: "at-3", refresh_token: "rt-new", expires_in: 60 } },
  ]);
  const args = { ...client(endpoint.url), refreshToken: "rt-old", clock: clock() };
  const first = await refreshTokens(args);
  assert.deepEqual([first.accessToken, first.refreshToken, first.expiresAt], ["at-2", "rt-old", NOW + 60_000]);
  assert.equal((await refreshTokens(args)).refreshToken, "rt-new");
  assert.deepEqual(endpoint.requests[0].form, { grant_type: "refresh_token", refresh_token: "rt-old", client_id: "client-1", client_secret: "secret-1" });
});

test("a client without a secret sends none", async (t) => {
  const endpoint = await fakeEndpoint(t);
  await refreshTokens({ ...client(endpoint.url), clientSecret: undefined, refreshToken: "rt", clock: clock() });
  assert.equal("client_secret" in endpoint.requests[0].form, false);
});

test("a refused grant is a permanent auth error; a server error, bad reply or dead endpoint is a transient one", async (t) => {
  const endpoint = await fakeEndpoint(t, [
    { status: 400, body: { error: "invalid_grant", error_description: "revoked" } },
    { status: 503, body: "busy" },
    { status: 200, body: "<html>" },
    { status: 200, body: { expires_in: 5 } },
  ]);
  const args = { ...client(endpoint.url), refreshToken: "rt", clock: clock() };
  const permanent = await refreshTokens(args).catch((e) => e);
  assert.deepEqual([permanent.code, permanent.transient], ["auth", false]);
  assert.match(permanent.message, /invalid_grant/);
  for (let i = 0; i < 3; i += 1) {
    const err = await refreshTokens(args).catch((e) => e);
    assert.deepEqual([err.code, err.transient], ["auth", true], `reply ${i}`);
  }
  const dead = await refreshTokens({ ...args, tokenEndpoint: "http://127.0.0.1:1/token" }).catch((e) => e);
  assert.deepEqual([dead.code, dead.transient], ["auth", true]);
});


test("requestWithFreshToken sends once with the held token and retries a 401 once with a forced one", async () => {
  const calls = [];
  const getAccessToken = async (options) => (options?.force ? "fresh" : "stale");
  const answers = [{ status: 401 }, { status: 200 }];
  const res = await requestWithFreshToken(getAccessToken, async (token) => (calls.push(token), answers.shift()));
  assert.equal(res.status, 200);
  assert.deepEqual(calls, ["stale", "fresh"]);
});

test("requestWithFreshToken returns a second 401 as it is, and never retries another status", async () => {
  let forced = 0;
  const getAccessToken = async (options) => (options?.force ? (forced += 1, "fresh") : "stale");
  const twice = await requestWithFreshToken(getAccessToken, async () => ({ status: 401 }));
  assert.equal(twice.status, 401);
  assert.equal(forced, 1);
  const sent = [];
  const refused = await requestWithFreshToken(getAccessToken, async (token) => (sent.push(token), { status: 403 }));
  assert.equal(refused.status, 403);
  assert.deepEqual(sent, ["stale"]);
  assert.equal(forced, 1);
});

test("GOOGLE_TOKEN_URL is Google's token address", () => {
  assert.equal(GOOGLE_TOKEN_URL, "https://oauth2.googleapis.com/token");
});

test("refreshingToken asks Google's token address when no tokenUrl is given", async () => {
  const { refreshingToken } = await import("../src/auth/index.mjs");
  const urls = [];
  const fetch = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ access_token: "made-up-access", expires_in: 3600 }), { status: 200 });
  };
  const get = refreshingToken({ clientId: "made-up-client", refreshToken: "made-up-refresh", fetch });
  assert.equal(await get(), "made-up-access");
  assert.deepEqual(urls, [GOOGLE_TOKEN_URL]);
});

test("refreshingToken asks Google's token address when tokenUrl is null or empty", async () => {
  const { refreshingToken } = await import("../src/auth/index.mjs");
  for (const tokenUrl of [null, ""]) {
    const urls = [];
    const fetch = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ access_token: "made-up-access", expires_in: 3600 }), { status: 200 });
    };
    const get = refreshingToken({ clientId: "made-up-client", refreshToken: "made-up-refresh", tokenUrl, fetch });
    await get();
    assert.deepEqual(urls, [GOOGLE_TOKEN_URL]);
  }
});
