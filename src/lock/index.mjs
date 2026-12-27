import { execFile } from "node:child_process";
import { link, open, readFile, rm, stat, unlink } from "node:fs/promises";
import { uptime } from "node:os";
import { promisify } from "node:util";
import { basename, dirname, join } from "node:path";
import { systemRandom } from "../ports/random.mjs";
import { codedError } from "../ports/coded-error.mjs";

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return err.code === "EPERM";
  }
}

// The id of this boot: Linux and macOS give each boot a new one. null when it
// cannot be read; a lock is then judged by the clock.
let bootIdRead;
export function currentBootId() {
  bootIdRead ??= (async () => {
    try {
      if (process.platform === "linux") return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() || null;
      if (process.platform === "darwin") return (await promisify(execFile)("sysctl", ["-n", "kern.bootsessionuuid"])).stdout.trim() || null;
    } catch {}
    return null;
  })();
  return bootIdRead;
}

// Write the record (the pid, then the boot id on a second line) to a private
// temporary file, then link it to the lock path. The lock file goes from absent
// to complete in one step, so a reader that finds it always finds a whole
// record. Resolves true on success, false when the path exists.
async function tryLink(path, record, random) {
  const temp = join(dirname(path), `.${basename(path)}.${random.uuid()}.tmp`);
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(record);
    } finally {
      await handle.close();
    }
    await link(temp, path);
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  } finally {
    await rm(temp, { force: true });
  }
}

// The lock record: null when there is no file. pid is 0 when the record holds
// no pid; bootId is null in the old form, which holds only the pid.
async function readLockRecord(path) {
  try {
    const [first, second] = (await readFile(path, "utf8")).split("\n");
    const pid = Number.parseInt(first.trim(), 10);
    return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : 0, bootId: second?.trim() || null };
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

// The pid in the lock file: null when there is no file, 0 when it holds no pid.
export async function readLockHolder(path) {
  return (await readLockRecord(path))?.pid ?? null;
}

// A lock written before this boot has no holder: its pid may by now belong to
// any other process. Two boot ids decide it; the clock is used only when one of
// them is missing (an old record, or a system that gives none).
async function fromEarlierBoot(path, record, bootId) {
  if (record.bootId && bootId) return record.bootId !== bootId;
  const bootedAt = Date.now() - uptime() * 1000;
  // A lock that vanished meanwhile is not an old one.
  return stat(path).then(
    (s) => s.mtimeMs < bootedAt,
    () => false,
  );
}

// The pid that holds the record now, or 0: a pid that is dead, missing, or
// from a lock written before this boot holds nothing.
async function holderOf(path, record, bootId, isAlive) {
  const { pid } = record;
  return pid && isAlive(pid) && !(await fromEarlierBoot(path, record, bootId)) ? pid : 0;
}

// The pid of the live process that holds the lock at path, by the same rule
// acquireLock uses; 0 when nobody holds it (no file included).
export async function liveLockHolder(path, { isAlive = processIsAlive, bootId } = {}) {
  if (bootId === undefined) bootId = await currentBootId();
  const record = await readLockRecord(path);
  return record ? holderOf(path, record, bootId, isAlive) : 0;
}

// Take the single-instance lock at path. Resolves with { release() }. Rejects
// with code "locked" (and .holder) while a live process holds it. A lock left by
// a dead process, one written before this boot, or one with an unreadable
// record, is taken over.
export async function acquireLock(path, { pid = process.pid, isAlive = processIsAlive, random = systemRandom, bootId } = {}) {
  if (bootId === undefined) bootId = await currentBootId();
  const record = bootId ? `${pid}\n${bootId}` : String(pid);
  const guard = `${path}.takeover`;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await tryLink(path, record, random)) return lockHandle(path, pid);
    const found = await readLockRecord(path);
    if (found === null) continue;
    const holder = await holderOf(path, found, bootId, isAlive);
    if (holder) {
      throw Object.assign(codedError("locked", `another unpoll process (${holder}) holds the lock`), { holder });
    }
    // Only the start that holds the takeover guard may remove the dead record,
    // so a second start cannot unlink the fresh lock the first one just made.
    if (!(await tryLink(guard, record, random))) {
      // A guard left by a dead process is cleared like a dead lock; a live one
      // means another start is taking over: wait and look again.
      const guardRecord = await readLockRecord(guard);
      if (guardRecord && !(await holderOf(guard, guardRecord, bootId, isAlive))) {
        const again = await readLockRecord(guard);
        if (again && again.pid === guardRecord.pid && again.bootId === guardRecord.bootId) await unlink(guard).catch(() => {});
      } else {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      continue;
    }
    try {
      // Judge again under the guard: the record may be a fresh lock by now.
      const now = await readLockRecord(path);
      if (now && now.pid === found.pid && now.bootId === found.bootId) {
        await unlink(path).catch(() => {});
        if (await tryLink(path, record, random)) return lockHandle(path, pid);
      }
    } finally {
      await unlink(guard).catch(() => {});
    }
  }
  throw codedError("locked", "could not take the lock");
}

function lockHandle(path, pid) {
  return {
    async release() {
      if ((await readLockHolder(path)) === pid) await unlink(path).catch(() => {});
    },
  };
}
