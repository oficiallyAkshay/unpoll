import { createServer as httpCreateServer } from "node:http";
import { DEFAULTS } from "../contract/spec.mjs";
import { codedError } from "../ports/coded-error.mjs";
import { readBodyCapped } from "./read-body.mjs";

function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    throw codedError("bad-envelope", "body is not JSON");
  }
}

function send(res, status, extra = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...extra });
  return res;
}

// Build the request handler. Order of checks, each ending the request:
//   GET /healthz (no token)  ->  404 for any other method or path
//   ->  read the body under the cap (413)  ->  verify the token (401, or 503
//   when the verifier cannot answer)  ->  parse the body (400)
//   ->  onNotification, which resolves once the change is saved (503 if it
//   throws, so the sender retries)  ->  204.
// The cap comes before the token check so an unauthenticated caller cannot make
// the process read an unbounded body. The handler never lets an error escape.
export function createHandler({
  verify,
  onNotification,
  parse = parseJson,
  path = DEFAULTS.path,
  bodyLimitBytes = DEFAULTS.bodyLimitBytes,
  log = () => {},
}) {
  if (typeof verify !== "function" || typeof onNotification !== "function") {
    throw new TypeError("verify and onNotification must be functions");
  }
  const fail = (res, status, error, extra) => {
    send(res, status, extra).end(JSON.stringify({ ok: false, error }));
  };

  return async function handler(req, res) {
    try {
      const { pathname } = new URL(req.url || "/", "http://localhost");

      if (req.method === "GET" && pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      if (req.method !== "POST" || pathname !== path) {
        fail(res, 404, "not-found");
        return;
      }

      let body;
      try {
        body = await readBodyCapped(req, bodyLimitBytes);
      } catch (err) {
        if (err.code === "body-too-large") {
          send(res, 413, { Connection: "close" }).end(
            JSON.stringify({ ok: false, error: err.code }),
            () => req.destroy(),
          );
          return;
        }
        log({ level: "warn", message: "request body read failed", fields: { error: err.message } });
        fail(res, 400, "read-error");
        return;
      }

      let verdict;
      try {
        verdict = await verify({ headers: req.headers, body });
      } catch {
        // A verifier's error text can hold the bearer token: log no part of it.
        log({ level: "error", message: "token verifier crashed" });
        fail(res, 503, "internal");
        return;
      }
      if (!verdict.ok) {
        // Only a fixed code is logged, never the verifier's own text.
        const unavailable = verdict.kind === "unavailable";
        const kind = unavailable || verdict.kind === "missing" ? verdict.kind : "invalid";
        log({
          level: "warn",
          message: unavailable ? "token verifier unavailable" : "request rejected",
          fields: { kind },
        });
        fail(res, unavailable ? 503 : 401, unavailable ? "verifier-unavailable" : "unauthorized");
        return;
      }

      let notification;
      try {
        notification = parse(body, req.headers);
      } catch {
        log({ level: "warn", message: "request body rejected", fields: { reason: "bad-envelope" } });
        fail(res, 400, "bad-envelope");
        return;
      }

      try {
        await onNotification(notification);
      } catch (err) {
        log({ level: "error", message: "handing off the notification failed", fields: { error: err.message } });
        fail(res, 503, "processing-failed");
        return;
      }

      res.writeHead(204);
      res.end();
    } catch (err) {
      log({ level: "error", message: "request handler crashed", fields: { error: err?.message } });
      try {
        fail(res, 503, "internal");
      } catch {
        // The response was already sent or the socket is gone.
      }
    }
  };
}

// Bind the handler to a socket and resolve with the listening server. Rejects
// with the listen error (EADDRINUSE included) and leaves the choice to the caller.
export function startReceiver({
  port = DEFAULTS.port,
  host = DEFAULTS.host,
  handler,
  createServer = httpCreateServer,
} = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    // The listener may sit behind a public tunnel: drop slow clients.
    server.headersTimeout = DEFAULTS.headersTimeoutMs;
    server.requestTimeout = DEFAULTS.requestTimeoutMs;
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
