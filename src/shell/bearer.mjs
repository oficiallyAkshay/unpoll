import { createHash, timingSafeEqual } from "node:crypto";

const digest = (text) => createHash("sha256").update(text).digest();

// A verifier for a shared secret sent as "Authorization: Bearer <token>".
// A verifier takes { headers, body } and answers { ok: true } or
// { ok: false, kind: "missing" | "invalid" | "unavailable" }. The handler logs
// only the kind; a reason, if given, is never logged.
export function createBearerVerifier(token) {
  if (typeof token !== "string" || token.length === 0) {
    throw new TypeError("token must be a non-empty string");
  }
  const expected = digest(token);
  return async ({ headers }) => {
    const header = typeof headers.authorization === "string" ? headers.authorization : "";
    const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!given) return { ok: false, kind: "missing", reason: "no bearer token" };
    if (!timingSafeEqual(digest(given), expected)) {
      return { ok: false, kind: "invalid", reason: "token does not match" };
    }
    return { ok: true };
  };
}
