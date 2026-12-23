// Read the mailbox changes after a cursor, a bounded amount at a time.
//
// The cursor is { startHistoryId }, and unpoll saves it after the events of a
// read are saved, so a failed or late read is read again from the same cursor
// (the dedup key makes the repeat harmless).

const MAX_PAGES = 10;

// One read fetches at most this many messages. At the rate measured on a real
// mailbox (40 messages in 5.6 s) that is about 14 s, well inside the 30 s a
// read has before unpoll drops it and starts again from the same cursor.
export const MAX_MESSAGES = 100;

export const dedupKeyFor = (messageId) => `message.added:${messageId}`;

export const isGone = (err) => err?.code === 404 || err?.status === 404;

// The ids of the INBOX messages one history record adds.
const inboxIds = (entry) =>
  (entry.messagesAdded ?? []).filter((a) => a.message?.id && (a.message.labelIds ?? []).includes("INBOX")).map((a) => a.message.id);

// Reads history after the cursor and fetches each new inbox message, once, in
// order, up to maxMessages and maxPages. When it stops early, the cursor it
// gives is the last history record it finished, so the next read goes on from
// there; when it reads to the end, the cursor is the mailbox's newest history id.
// A record whose id equals the cursor is skipped, so a list that counts the
// start record in reads nothing twice. A message deleted before it was read is
// skipped; any other failure throws, and the read repeats from the same cursor.
//   client  { listHistory, getMessage }
// Resolves { messages, cursor }.
export async function readAfter({ client, cursor, signal, maxMessages = MAX_MESSAGES, maxPages = MAX_PAGES }) {
  const start = String(cursor.startHistoryId);
  const messages = [];
  const seen = new Set();
  let last = start;
  let pageToken;
  for (let pages = 0; pages < maxPages; pages += 1) {
    const res = await client.listHistory({ startHistoryId: start, pageToken, signal });
    for (const entry of res.history ?? []) {
      if (String(entry.id) === start) continue;
      if (seen.size >= maxMessages) return { messages, cursor: { startHistoryId: last } };
      for (const id of inboxIds(entry)) {
        if (seen.has(id)) continue;
        seen.add(id);
        try {
          messages.push(await client.getMessage(id, { signal }));
        } catch (err) {
          if (!isGone(err)) throw err;
        }
      }
      last = String(entry.id);
    }
    pageToken = res.nextPageToken;
    if (!pageToken) return { messages, cursor: { startHistoryId: String(res.historyId ?? last) } };
  }
  return { messages, cursor: { startHistoryId: last } };
}
