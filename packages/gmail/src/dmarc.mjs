// Sender check: did the receiving server record a passing, aligned DMARC result?

// Every value of the header called name (lower case), in order.
export const findHeader = (headers, name) =>
  (headers ?? []).filter((h) => String(h?.name).toLowerCase() === name).map((h) => String(h.value ?? ""));

// Drops comments "(...)" and quoted strings, the parts of the header a sender
// can fill (the envelope sender shows up in both).
function stripSenderText(value) {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (c === "\\") i += 1;
    else if (quoted) quoted = c !== '"';
    else if (c === "(") depth += 1;
    else if (c === ")" && depth > 0) depth -= 1;
    else if (depth === 0 && c === '"') quoted = true;
    else if (depth === 0) out += c;
  }
  return out;
}

// The address of a From header ("Name <a@b>" or "a@b"), lowercased, or "".
export function addressOf(from) {
  const match = /([^<>\s;,"]+@[^<>\s;,"]+)>?\s*$/.exec(String(from ?? "").trim());
  return match ? match[1].toLowerCase() : "";
}

export function domainOf(from) {
  const match = /@([^>\s;,"]+)>?\s*$/.exec(String(from ?? "").trim());
  return match ? match[1].toLowerCase() : "";
}

// headers: Gmail payload headers [{ name, value }]. Only an Authentication-Results
// header whose server id (the text before the first ";") matches trustedServerId
// is read, since a sender can add headers of its own. The first such header counts,
// and in it only the "dmarc=" part, with comments and quoted text removed.
export function checkDmarc(headers, { trustedServerId = "mx.google.com" } = {}) {
  const domain = domainOf(findHeader(headers, "from")[0]);
  const trusted = findHeader(headers, "authentication-results").find(
    (value) => value.split(";")[0].trim().toLowerCase() === trustedServerId.toLowerCase(),
  );
  if (!trusted) return { pass: false, domain, result: "none" };
  const part = stripSenderText(trusted).split(";").slice(1).map((p) => p.trim()).find((p) => /^dmarc=/i.test(p)) ?? "";
  const result = /^dmarc=(\w+)/i.exec(part)?.[1]?.toLowerCase() ?? "none";
  const aligned = (/\bheader\.from=(\S+)/i.exec(part)?.[1] ?? "").toLowerCase() === domain && domain !== "";
  return { pass: result === "pass" && aligned, domain, result };
}
