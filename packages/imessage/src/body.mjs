// The text of a message row, and the keys of its message_summary_info blob.
// No dependencies: both blob formats are read here.
//
// The text column is empty on most rows; the text is then in attributedBody,
// which iMessage writes as an Apple typedstream (legacy NSArchiver). In a
// typedstream a string is 0x2B, a length and UTF-8 bytes:
//   0x2B <len:u8> <bytes>                  (lengths 1..127)
//   0x2B 0x81 <len:u16-le> <bytes>         (lengths 128..32767)
//   0x2B 0x82|0xFF <len:int32-le> <bytes>  (longer)
// The body is the first such string after the first NSString class marker. It
// is read by position, never by length: data detectors (a date, a link) embed
// archives later in the blob whose strings can outgrow a short body.
// A binary plist (NSKeyedArchiver) body is rare; its longest string that is not
// a class or key name is taken.

const TYPEDSTREAM_MAGIC = Buffer.from("streamtyped", "ascii");
const NSSTRING_MARKER = Buffer.from("NSString", "ascii");
const BPLIST_MAGIC = Buffer.from("bplist00", "ascii");

function readCString(buf, i) {
  if (buf[i] !== 0x2b || i + 1 >= buf.length) return null;
  const lenByte = buf[i + 1];
  let len;
  let start;
  if (lenByte === 0xff || lenByte === 0x82) {
    if (i + 6 > buf.length) return null;
    len = buf.readInt32LE(i + 2);
    start = i + 6;
  } else if (lenByte === 0x81) {
    if (i + 4 > buf.length) return null;
    len = buf.readUInt16LE(i + 2);
    start = i + 4;
  } else {
    len = lenByte;
    start = i + 2;
  }
  if (len < 0 || start + len > buf.length) return null;
  const slice = buf.subarray(start, start + len);
  const end = slice.length > 0 && slice[slice.length - 1] === 0 ? slice.length - 1 : slice.length;
  return slice.subarray(0, end).toString("utf8");
}

function readTypedstreamBody(buf) {
  const marker = buf.indexOf(NSSTRING_MARKER);
  if (marker < 0) return null;
  const plus = buf.indexOf(0x2b, marker + NSSTRING_MARKER.length);
  if (plus < 0) return null;
  return readCString(buf, plus) || null;
}

const isClassName = (s) => s.startsWith("__kIM") || s === "streamtyped" || s === "iI" || (s.startsWith("NS") && s.length < 40 && /^[A-Z][A-Za-z]+$/.test(s));

// A minimal binary plist reader: ints, reals, booleans, strings, data, arrays,
// dictionaries and UIDs (as { uid }). Throws on a blob it cannot read.
function readBplist(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40 || !buf.subarray(0, 8).equals(BPLIST_MAGIC)) throw new Error("not a binary plist");
  const trailer = buf.subarray(buf.length - 32);
  const offsetSize = trailer[6];
  const refSize = trailer[7];
  const count = Number(trailer.readBigUInt64BE(8));
  const top = Number(trailer.readBigUInt64BE(16));
  const tableAt = Number(trailer.readBigUInt64BE(24));
  const uint = (at, size) => {
    let v = 0;
    for (let k = 0; k < size; k += 1) v = v * 256 + buf[at + k];
    return v;
  };
  const offsetOf = (ref) => {
    if (ref >= count) throw new Error("a plist reference is out of range");
    return uint(tableAt + ref * offsetSize, offsetSize);
  };
  const seen = new Set();
  const read = (ref) => {
    if (seen.has(ref)) throw new Error("a plist object refers to itself");
    seen.add(ref);
    try {
      return readAt(offsetOf(ref));
    } finally {
      seen.delete(ref);
    }
  };
  const lengthAt = (at, low) => {
    if (low !== 0x0f) return { len: low, start: at + 1 };
    const size = 1 << (buf[at + 1] & 0x0f);
    return { len: uint(at + 2, size), start: at + 2 + size };
  };
  function readAt(at) {
    const marker = buf[at];
    const high = marker >> 4;
    const low = marker & 0x0f;
    if (marker === 0x08) return false;
    if (marker === 0x09) return true;
    if (high === 0x1) {
      const size = 1 << low;
      return size === 8 ? buf.readBigInt64BE(at + 1) : uint(at + 1, size);
    }
    if (high === 0x2) return low === 3 ? buf.readDoubleBE(at + 1) : buf.readFloatBE(at + 1);
    if (high === 0x8) return { uid: uint(at + 1, low + 1) };
    const { len, start } = lengthAt(at, low);
    if (high === 0x4) return buf.subarray(start, start + len);
    if (high === 0x5) return buf.subarray(start, start + len).toString("latin1");
    if (high === 0x6) return Buffer.from(buf.subarray(start, start + len * 2)).swap16().toString("utf16le");
    if (high === 0xa) return Array.from({ length: len }, (_, k) => read(uint(start + k * refSize, refSize)));
    if (high === 0xd) {
      const out = {};
      for (let k = 0; k < len; k += 1) {
        const key = read(uint(start + k * refSize, refSize));
        out[String(key)] = read(uint(start + (len + k) * refSize, refSize));
      }
      return out;
    }
    throw new Error("a plist object has an unknown type");
  }
  return read(top);
}

function bplistBody(buf) {
  const root = readBplist(buf);
  const strings = Array.isArray(root?.$objects) ? root.$objects.filter((x) => typeof x === "string") : [];
  let best = "";
  for (const s of strings) if (!isClassName(s) && s.length > best.length) best = s;
  return best || null;
}

// The text of an attributedBody blob, or null.
export function extractAttributedBody(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const magicAt = buf.indexOf(TYPEDSTREAM_MAGIC);
  if (magicAt >= 0 && magicAt < 16) return readTypedstreamBody(buf)?.trim() || null;
  if (buf.subarray(0, 8).equals(BPLIST_MAGIC)) {
    try {
      return bplistBody(buf)?.trim() || null;
    } catch {
      return null;
    }
  }
  return readTypedstreamBody(buf)?.trim() || null;
}

const asBuffer = (x) => (x == null ? null : Buffer.isBuffer(x) ? x : x instanceof Uint8Array ? Buffer.from(x) : null);

// The text the person sees: the text column, else the attributedBody.
export function bodyOf(row) {
  if (typeof row.text === "string" && row.text !== "") return row.text;
  return extractAttributedBody(asBuffer(row.attributedBody)) ?? "";
}

// The top-level keys of message_summary_info: "ec" marks an edit, "rp" an unsend.
export function summaryKeys(blob) {
  const buf = asBuffer(blob);
  if (!buf || buf.length === 0) return new Set();
  try {
    const root = readBplist(buf);
    return new Set(root && typeof root === "object" && !Array.isArray(root) ? Object.keys(root) : []);
  } catch {
    return new Set();
  }
}
