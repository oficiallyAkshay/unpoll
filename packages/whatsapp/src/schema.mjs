// The store's tables and columns, in one place. A column missing from the store
// stops a read with an error that names it.
export const SCHEMA = Object.freeze({
  message: {
    table: "ZWAMESSAGE",
    columns: ["Z_PK", "ZCHATSESSION", "ZSTANZAID", "ZTEXT", "ZMESSAGETYPE", "ZMESSAGESTATUS", "ZMESSAGEDATE"],
  },
  info: { table: "ZWAMESSAGEINFO", columns: ["ZMESSAGE", "ZRECEIPTINFO"] },
  chat: { table: "ZWACHATSESSION", columns: ["Z_PK", "ZCONTACTJID"] },
  // Optional: when the store has no such table, no reaction event is made.
  reaction: { table: "ZWAMESSAGEREACTION", columns: ["ZMESSAGE", "ZSENDERJID", "ZEMOJI"] },
});

// A message whose type is this one was unsent by its sender.
export const REVOKED_TYPE = 14;
// Message dates count seconds from 2001-01-01.
export const EPOCH_OFFSET_S = 978307200;
// Statuses from which a message counts as delivered and as read.
export const DELIVERED_STATUS = 2;
export const READ_STATUS = 3;
