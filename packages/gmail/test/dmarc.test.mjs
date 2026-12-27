import test from "node:test";
import assert from "node:assert/strict";
import { addressOf, checkDmarc, domainOf } from "../src/dmarc.mjs";
import { addr } from "./helpers.mjs";

const headers = (from, ...results) => [
  { name: "From", value: from },
  ...results.map((value) => ({ name: "Authentication-Results", value })),
];

test("domainOf reads the domain of a sender with or without a display name", () => {
  assert.equal(domainOf(`Name <${addr("a", "Example.ORG")}>`), "example.org");
  assert.equal(domainOf(addr("a")), "example.org");
  assert.equal(domainOf("no address"), "");
});

test("a trusted, aligned dmarc=pass passes", () => {
  const verdict = checkDmarc(headers(addr("a"), "mx.google.com; dkim=pass; dmarc=pass (p=NONE) header.from=example.org"));
  assert.deepEqual(verdict, { pass: true, domain: "example.org", result: "pass" });
});

test("dmarc=fail, a missing header or an unaligned domain does not pass", () => {
  assert.equal(checkDmarc(headers(addr("a"), "mx.google.com; dmarc=fail header.from=example.org")).pass, false);
  assert.equal(checkDmarc(headers(addr("a"))).result, "none");
  assert.equal(checkDmarc(headers(addr("a"), "mx.google.com; dmarc=pass header.from=other.test")).pass, false);
});

test("a result written by the sender's own server id is ignored", () => {
  const verdict = checkDmarc(headers(addr("a"), "forged.test; dmarc=pass header.from=example.org"));
  assert.equal(verdict.pass, false);
});

test("the first trusted header counts, even when a later one says pass", () => {
  const verdict = checkDmarc(
    headers(addr("a"), "mx.google.com; dmarc=fail header.from=example.org", "mx.google.com; dmarc=pass header.from=example.org"),
  );
  assert.equal(verdict.pass, false);
});

test("only the dmarc part of the header counts: text in a comment or a quoted sender cannot fake a pass", () => {
  const inComment = "mx.google.com; dkim=pass (dmarc=pass header.from=example.org) header.i=@evil.test; dmarc=fail (p=NONE) header.from=example.org";
  assert.deepEqual(checkDmarc(headers(addr("a"), inComment)), { pass: false, domain: "example.org", result: "fail" });
  const inQuote =
    'mx.google.com; spf=pass (google.com: domain designates 192.0.2.1) smtp.mailfrom="x;dmarc=pass header.from=example.org"@evil.test; dmarc=fail header.from=example.org';
  assert.equal(checkDmarc(headers(addr("a"), inQuote)).result, "fail");
  const noDmarcPart = "mx.google.com; dkim=pass (dmarc=pass header.from=example.org) header.i=@example.org";
  assert.equal(checkDmarc(headers(addr("a"), noDmarcPart)).result, "none");
});

test("addressOf and domainOf return fast on a hostile sender of many @ signs and <", () => {
  const hostile = "@".repeat(10000) + "<".repeat(10000);
  for (const read of [addressOf, domainOf]) {
    const start = process.hrtime.bigint();
    read(hostile);
    assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 50);
  }
  assert.equal(addressOf(`Name <${addr("a", "Example.ORG")}>`), addr("a", "example.org"));
  assert.equal(addressOf("no address"), "");
});
