import { chmod, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sourceUri } from "../contract/spec.mjs";
import { atomicWrite } from "../ports/atomic-write.mjs";
import { systemRandom } from "../ports/random.mjs";
import { codedError } from "../shell/read-body.mjs";

const DIR_MODE = 0o700;

// The layout of the state folder. A migration for version N turns a folder of
// version N into one of version N + 1. A folder with no mark is version 0: it was
// written before the CloudEvents envelope, so its events carry the old names.
export const STATE_SCHEMA_VERSION = 1;

// An event in the envelope from before CloudEvents, in the new one. meta is
// dropped; the data type name becomes a URN.
const upgradeEvent = (old) => ({
  specversion: "1.0",
  id: old.id,
  source: sourceUri(old.source, old.instance, old.account),
  type: old.kind,
  subject: old.entity,
  time: old.occurredAt,
  datacontenttype: "application/json",
  dataschema: `urn:unpoll:dataschema:${encodeURIComponent(old.dataType)}`,
  data: old.data,
  sequence: old.sequence,
  recordedtime: old.receivedAt,
  dedupkey: old.dedupKey,
  untrusted: old.untrusted,
  instance: old.instance,
  account: old.account,
  truncated: old.truncated,
});

// Rewrite every journaled and quarantined event that still has the old envelope.
// A file that cannot be read is left for listEntries to set aside. Doing it twice
// is harmless: an upgraded event no longer has the old names.
async function upgradeEnvelopes(dir) {
  const files = [];
  for (const folder of ["journal", "quarantine"]) {
    for (const f of await readdir(join(dir, folder), { recursive: true, withFileTypes: true })) {
      if (f.isFile() && f.name.endsWith(".json") && !f.name.startsWith("damaged-")) files.push(join(f.parentPath, f.name));
    }
  }
  for (const path of files) {
    let entry;
    try {
      entry = JSON.parse(await readFile(path, "utf8"));
    } catch {
      continue;
    }
    const old = entry?.event;
    if (old === null || typeof old !== "object" || "specversion" in old || !("kind" in old)) continue;
    await atomicWrite(path, JSON.stringify({ ...entry, event: upgradeEvent(old) }), { random: systemRandom });
  }
}

const MIGRATIONS = { 0: upgradeEnvelopes };

// A name that is safe as one file name: separators and dots are escaped.
const safe = (name) => {
  if (typeof name !== "string" || name === "") throw new TypeError("name must be a non-empty string");
  return encodeURIComponent(name).replaceAll(".", "%2E");
};

const kindOf = (kind) => {
  if (!/^[a-z][a-z-]*$/.test(kind)) throw new TypeError("kind must be lower-case letters and dashes");
  return kind;
};

// Where put(kind, name) keeps a value.
const statePath = (dir, kind, name) => join(dir, kindOf(kind), `${safe(name)}.json`);

const entryFile = (e) => `${String(e.sequence).padStart(12, "0")}.json`;
const isEntry = (e) =>
  e !== null && typeof e === "object" && typeof e.instance === "string" && e.instance !== "" && Number.isSafeInteger(e.sequence);

const readJson = async (path) => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
};

// What each saved kind must look like. A kind not listed here is not checked.
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const SHAPES = {
  snapshot: (v) => isObject(v) && isObject(v.items),
  cursor: (v) => v !== null && v !== undefined,
  instance: (v) => isObject(v) && (v.sequence === undefined || Number.isSafeInteger(v.sequence)) && (v.seen === undefined || Array.isArray(v.seen)),
  health: isObject,
};

// A file of the quarantine that holds an event: stray files (.DS_Store) and the
// damaged- files are not events. The list and the count both use this.
const isHeldFile = (f) => f.endsWith(".json") && !f.startsWith(".") && !f.startsWith("damaged-");

// One saved value, or null. It only reads, so it is safe beside a running unpoll;
// openState is not, as opening sweeps files that process may be writing.
export const readValue = async (dir, kind, name) => readJson(statePath(dir, kind, name));

// The state folder: private values per kind and name, the journal of events not
// yet delivered, and the quarantine. Everything is written whole or not at all
// (the atomic-write port); the folder is mode 700 and the files mode 600.
// write(path, data) and remove(path) can be replaced, so a test can cut a write
// short at an exact point.
export async function openState(
  dir,
  {
    write = (path, data) => atomicWrite(path, data, { random: systemRandom }),
    remove = (path) => rm(path, { force: true }),
    onDamaged = () => {},
  } = {},
) {
  const journalDir = join(dir, "journal");
  const quarantineDir = join(dir, "quarantine");
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  await chmod(dir, DIR_MODE);
  await mkdir(journalDir, { recursive: true, mode: DIR_MODE });
  await mkdir(quarantineDir, { recursive: true, mode: DIR_MODE });

  // The folder says which layout it holds. A newer one is refused; an older one
  // (or one with no mark yet) is migrated step by step, then marked.
  const markFile = join(dir, "schema.json");
  let found = 0;
  try {
    found = JSON.parse(await readFile(markFile, "utf8")).schemaVersion;
  } catch (err) {
    if (err.code !== "ENOENT") throw codedError("config", `the state folder mark ${markFile} cannot be read`);
  }
  if (!Number.isSafeInteger(found) || found < 0) {
    throw codedError("config", `the state folder mark ${markFile} has no valid schemaVersion`);
  }
  if (found > STATE_SCHEMA_VERSION) {
    throw codedError("config", `the state folder has schemaVersion ${found}, but this unpoll reads up to ${STATE_SCHEMA_VERSION}`);
  }
  if (found < STATE_SCHEMA_VERSION) {
    for (let from = found; from < STATE_SCHEMA_VERSION; from += 1) await MIGRATIONS[from]?.(dir);
    await atomicWrite(markFile, JSON.stringify({ schemaVersion: STATE_SCHEMA_VERSION }), { random: systemRandom });
  }

  // A temporary file is what a crash in the middle of a write leaves behind.
  for (const f of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile() && f.name.startsWith(".") && f.name.endsWith(".tmp")) await rm(join(f.parentPath, f.name), { force: true });
  }

  const putJson = (path, value) => write(path, JSON.stringify(value));

  // The journal's file names per instance folder. They are read from the disk on
  // the first listing, then kept here by the calls that write, drop or set aside
  // a journal file: the lock makes this process the only writer. So a delivery
  // pass does not read a folder of thousands of names again on every accept.
  let journalNames = null;
  const note = (folder, file, present) => {
    if (!journalNames) return;
    if (!journalNames.has(folder)) journalNames.set(folder, new Set());
    if (present) journalNames.get(folder).add(file);
    else journalNames.get(folder).delete(file);
  };

  return {
    dir,

    // A value that cannot be read or has the wrong shape for its kind is moved
    // to the quarantine as a damaged- file and reported; the kind starts empty.
    async get(kind, name) {
      const path = statePath(dir, kind, name);
      let value = null;
      let ok = true;
      try {
        value = await readJson(path);
        ok = value === null || !SHAPES[kind] || SHAPES[kind](value);
      } catch (err) {
        if (err instanceof SyntaxError) ok = false;
        else throw err;
      }
      if (ok) return value;
      const damaged = `damaged-${kind}-${safe(name)}.json`;
      await rename(path, join(quarantineDir, damaged));
      try {
        onDamaged(damaged);
      } catch {
        // A broken alert hook must not stop the poll.
      }
      return null;
    },

    async put(kind, name, value) {
      const path = statePath(dir, kind, name);
      await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
      await putJson(path, value);
    },

    async putEntry(entry) {
      const folder = join(journalDir, safe(entry.instance));
      await mkdir(folder, { recursive: true, mode: DIR_MODE });
      await putJson(join(folder, entryFile(entry)), entry);
      note(safe(entry.instance), entryFile(entry), true);
    },

    async dropEntry(entry) {
      await remove(join(journalDir, safe(entry.instance), entryFile(entry)));
      note(safe(entry.instance), entryFile(entry), false);
    },

    // The journal by file name alone, nothing read: each instance folder with
    // its file names, oldest first (a name is the zero-padded sequence).
    async listJournal() {
      if (!journalNames) {
        const found = new Map();
        for (const folder of await readdir(journalDir)) {
          found.set(folder, new Set((await readdir(join(journalDir, folder))).filter((f) => !f.startsWith("."))));
        }
        journalNames = found;
      }
      const folders = [];
      for (const folder of [...journalNames.keys()].sort()) {
        const files = [...journalNames.get(folder)].sort();
        if (files.length) folders.push({ folder, files });
      }
      return folders;
    },

    // One journal file of listJournal(). A file that cannot be read is moved to
    // the quarantine, and its name is returned in damaged in place of the entry.
    // A file delivered since it was listed is gone: both are null.
    async readEntry(folder, file) {
      const path = join(journalDir, folder, file);
      let entry = null;
      try {
        entry = JSON.parse(await readFile(path, "utf8"));
      } catch (err) {
        if (err.code === "ENOENT") {
          note(folder, file, false);
          return { entry: null, damaged: null };
        }
        // Anything else falls through to the damaged case below.
      }
      if (isEntry(entry)) return { entry, damaged: null };
      const name = `damaged-${folder}-${file}`;
      await rename(path, join(quarantineDir, name));
      note(folder, file, false);
      return { entry: null, damaged: name };
    },

    // Every entry not yet delivered, oldest first per instance. A file that
    // cannot be read is moved to the quarantine and its name returned in damaged.
    async listEntries() {
      const entries = [];
      const damaged = [];
      for (const { folder, files } of await this.listJournal()) {
        for (const file of files) {
          const read = await this.readEntry(folder, file);
          if (read.entry) entries.push(read.entry);
          else if (read.damaged) damaged.push(read.damaged);
        }
      }
      entries.sort((a, b) => (a.instance < b.instance ? -1 : a.instance > b.instance ? 1 : a.sequence - b.sequence));
      return { entries, damaged };
    },

    // Write to the quarantine first, then drop from the journal: a crash between
    // the two leaves the entry in both places, and doing it again is harmless.
    async quarantineEntry(entry) {
      await putJson(join(quarantineDir, `${safe(entry.instance)}-${entryFile(entry)}`), entry);
      await this.dropEntry(entry);
    },

    // A change that never became an event, as it broke the contract. It has no
    // sequence, so its file takes the id it is given, and nothing delivers it.
    async quarantineRejected(rejected) {
      await putJson(join(quarantineDir, `${safe(rejected.instance)}-rejected-${safe(rejected.id)}.json`), rejected);
    },

    // How many events listQuarantine() would give, from the file names alone.
    async countQuarantine() {
      return (await readdir(quarantineDir)).filter(isHeldFile).length;
    },

    async listQuarantine() {
      const held = [];
      for (const file of (await readdir(quarantineDir)).sort()) {
        if (!isHeldFile(file)) continue;
        const path = join(quarantineDir, file);
        let event = null;
        let ok = true;
        try {
          event = await readJson(path);
          ok = event === null || isObject(event);
        } catch (err) {
          if (err instanceof SyntaxError) ok = false;
          else throw err;
        }
        if (ok) {
          if (event !== null) held.push(event);
          continue;
        }
        const damaged = `damaged-${file}`;
        await rename(path, join(quarantineDir, damaged));
        try {
          onDamaged(damaged);
        } catch {
          // A broken alert hook must not stop recovery.
        }
      }
      return held;
    },
  };
}
