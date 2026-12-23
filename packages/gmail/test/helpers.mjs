// Shared fakes for the offline tests. No network and no account.

import { createServer } from "node:http";

// Addresses are built at run time so no address is written out in a file.
export const addr = (local, domain = "example.org") => [local, domain].join("@");

export function fakeStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => void data.set(key, value),
  };
}

export const gmailError = (code) => Object.assign(new Error(`Gmail answered ${code}`), { code });

export function message(id, { from = addr("sender"), results, labelIds = ["INBOX"], internalDate = "1700000000000" } = {}) {
  const headers = [
    { name: "From", value: `Sender <${from}>` },
    { name: "Subject", value: `subject ${id}` },
    { name: "Date", value: "Tue, 14 Nov 2023 22:13:20 +0000" },
  ];
  const domain = from.split("@")[1];
  const auth = results ?? `mx.google.com; dmarc=pass (p=NONE) header.from=${domain}`;
  headers.push({ name: "Authentication-Results", value: auth });
  return { id, threadId: `t-${id}`, labelIds, internalDate, snippet: `snippet ${id}`, payload: { headers } };
}

// One history record that adds message id; record is its history id.
export const added = (id, labelIds = ["INBOX"], record = `h-${id}`) => ({ id: record, messagesAdded: [{ message: { id, labelIds } }] });

// A fake Gmail client over a table: pages is a list of history responses.
export function fakeClient({ pages = [], messages = {}, profile = { historyId: "900" }, historyError, watch } = {}) {
  const calls = { history: [], messages: [], watch: [] };
  return {
    calls,
    async listHistory(args) {
      calls.history.push(args);
      if (historyError) throw historyError;
      const index = args.pageToken ? Number(args.pageToken) : 0;
      return pages[index] ?? { history: [], historyId: args.startHistoryId };
    },
    async getMessage(id) {
      calls.messages.push(id);
      const found = messages[id];
      if (found instanceof Error) throw found;
      if (!found) throw gmailError(404);
      return found;
    },
    async getProfile() {
      return profile;
    },
    async watch(args) {
      calls.watch.push(args);
      return watch ?? { historyId: "500", expiration: String(Date.UTC(2030, 0, 8)) };
    },
  };
}

// A fake Gmail over HTTP on the local machine: the token endpoint and the four
// Gmail calls the source makes. Records are numbered history records, so the
// mailbox position is the newest record's number. A list counts the record at
// startHistoryId in, the way the source must expect, and pages hold pageSize
// records. deliver(id) adds one inbox message.
export async function fakeGmailServer({ pageSize = 2 } = {}) {
  const records = [];
  const messages = new Map();
  const calls = { token: 0, history: 0, messages: [] };
  let position = 100;
  const send = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/token") {
      calls.token += 1;
      return send(res, 200, { access_token: "made-up-access", expires_in: 3600 });
    }
    if (req.headers.authorization !== "Bearer made-up-access") return send(res, 401, {});
    if (url.pathname === "/gmail/v1/users/me/profile") return send(res, 200, { historyId: String(position) });
    if (url.pathname === "/gmail/v1/users/me/history") {
      calls.history += 1;
      const start = Number(url.searchParams.get("startHistoryId"));
      const after = records.filter((r) => r.id >= start);
      const from = Number(url.searchParams.get("pageToken") ?? 0);
      const page = after.slice(from, from + pageSize).map((r) => ({ ...r, id: String(r.id) }));
      const more = from + pageSize < after.length;
      return send(res, 200, { history: page, historyId: String(position), ...(more ? { nextPageToken: String(from + pageSize) } : {}) });
    }
    const id = decodeURIComponent(url.pathname.split("/messages/")[1] ?? "");
    calls.messages.push(id);
    return messages.has(id) ? send(res, 200, messages.get(id)) : send(res, 404, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    tokenUrl: `${base}/token`,
    apiBase: `${base}/gmail/v1/users/me`,
    deliver(id) {
      position += 1;
      records.push(added(id, ["INBOX"], position));
      messages.set(id, message(id));
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
