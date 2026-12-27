import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value) => createHash("sha256").update(value, "utf8").digest();

// Equal-length digests make the compare constant-time whatever the input length.
export function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  return timingSafeEqual(digest(a), digest(b));
}

// A Calendar push has headers and no body. Header names are matched in lower case.
export function parseChannelHeaders(headers) {
  const lower = {};
  for (const [name, value] of Object.entries(headers ?? {})) lower[name.toLowerCase()] = value;
  const get = (name) => (typeof lower[name] === "string" && lower[name] !== "" ? lower[name] : null);
  return {
    channelId: get("x-goog-channel-id"),
    token: get("x-goog-channel-token"),
    resourceState: get("x-goog-resource-state"),
    expiration: get("x-goog-channel-expiration"),
    messageNumber: get("x-goog-message-number"),
  };
}

// The same headers with the token hidden, safe for a log line.
export function describeHeadersForLog(parsed) {
  return { ...parsed, token: "<redacted>" };
}

// Find the accepted channel that matches both id and token. Every candidate is
// compared in full, so the time taken does not show which part matched.
export function findChannel(parsed, accepted) {
  let hit = null;
  for (const candidate of accepted) {
    const idOk = constantTimeEquals(parsed.channelId, candidate.id);
    const tokenOk = constantTimeEquals(parsed.token, candidate.token);
    if (idOk && tokenOk) hit = candidate;
  }
  return hit;
}

// Replace every known secret in a text with a marker.
export function redactor(secrets) {
  return (text) => {
    let out = String(text ?? "");
    for (const secret of secrets()) if (secret) out = out.split(secret).join("<redacted>");
    return out;
  };
}
