// A valid event envelope; overrides replace fields and are not checked.
export function makeEvent(overrides = {}) {
  return {
    specversion: "1.0",
    id: "evt-1",
    source: "unpoll://example-source/main/account-1",
    type: "created",
    subject: "inbox",
    time: "2026-01-01T00:00:00.000Z",
    datacontenttype: "application/json",
    dataschema: "urn:example:change",
    data: {},
    sequence: 0,
    recordedtime: "2026-01-01T00:00:01.000Z",
    dedupkey: "example-source:main:1",
    untrusted: true,
    instance: "main",
    account: "account-1",
    truncated: false,
    ...overrides,
  };
}
