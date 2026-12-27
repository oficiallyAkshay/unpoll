// Pub/Sub push intake: read the envelope and verify the caller's ID token.

export class CodedError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Messages from a failed token fetch mean the verifier could not answer; the
// sender should retry. Any other failure means the token itself is bad.
const UNAVAILABLE_MARKERS = ["ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "fetch failed"];

const isUnavailable = (err) => UNAVAILABLE_MARKERS.some((m) => String(err?.message ?? "").includes(m));

const sameAddress = (a, b) => typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

// Throws a "config" error when a setting the push check needs is missing, so a
// wrong setup fails at start and never lets an unchecked push through.
export function requirePushSettings({ audience, serviceAccountEmail, account }) {
  for (const [name, value] of Object.entries({ audience, serviceAccountEmail, account })) {
    if (typeof value !== "string" || value.trim() === "") throw new CodedError("config", `${name} is required to verify pushes`);
  }
}

// The Pub/Sub body is { message: { data: base64(JSON), messageId, publishTime }, subscription }
// and data decodes to { emailAddress, historyId }.
export function parseEnvelope(body) {
  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new CodedError("bad-envelope", "body is not JSON");
  }
  const data = raw?.message?.data;
  if (typeof data !== "string" || data === "") throw new CodedError("bad-envelope", "message.data is missing");
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
  } catch {
    throw new CodedError("bad-envelope", "message.data is not base64 JSON");
  }
  const historyId = decoded?.historyId;
  if (historyId === undefined || historyId === null || historyId === "") throw new CodedError("bad-envelope", "historyId is missing");
  if (typeof decoded.emailAddress !== "string" || decoded.emailAddress === "") throw new CodedError("bad-envelope", "emailAddress is missing");
  return {
    historyId: String(historyId),
    emailAddress: decoded.emailAddress,
    pubsubMessageId: raw.message.messageId,
    publishTime: raw.message.publishTime,
  };
}

// Checks the bearer ID token: the verifier enforces issuer and audience; this
// adds the service-account email and email_verified checks.
// Resolves { ok: true } or { ok: false, kind: "missing" | "invalid" | "unavailable", reason }.
export async function verifyPush({ headers = {}, verifier, audience, serviceAccountEmail }) {
  const header = headers.authorization ?? headers.Authorization;
  const text = typeof header === "string" ? header : "";
  const idToken = text.startsWith("Bearer ") ? text.slice(7).trim() : "";
  if (!idToken) return { ok: false, kind: "missing", reason: "no bearer token" };
  let payload;
  try {
    const ticket = await verifier.verifyIdToken({ idToken, audience });
    payload = typeof ticket?.getPayload === "function" ? ticket.getPayload() : ticket;
  } catch (err) {
    return { ok: false, kind: isUnavailable(err) ? "unavailable" : "invalid", reason: String(err?.message ?? "token check failed") };
  }
  if (!payload || !sameAddress(payload.email, serviceAccountEmail)) {
    return { ok: false, kind: "invalid", reason: "email is not the expected service account" };
  }
  if (payload.email_verified !== true) return { ok: false, kind: "invalid", reason: "email is not verified" };
  return { ok: true };
}

// A push for another mailbox is not an error: it is acknowledged and dropped.
export const isForAccount = (push, account) => sameAddress(push.emailAddress, account);
