import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, writeFileSync, rmSync } from "node:fs";
import { readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import { join } from "node:path";
import { acquireLock, liveLockHolder, readLockHolder } from "../src/lock/index.mjs";
import { createFakeRandom } from "../src/testing/index.mjs";
import { scratch } from "./e2e/helpers.mjs";

const alive = () => true;
const dead = () => false;

test("acquireLock writes the holder pid, keeps the file private and leaves no temporary file", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  const lock = await acquireLock(file, { pid: 4242, isAlive: alive });
  assert.equal(await readLockHolder(file), 4242);
  assert.equal((await stat(file)).mode & 0o077, 0);
  assert.deepEqual(await readdir(dir), ["unpoll.lock"]);
  await lock.release();
  assert.deepEqual(await readdir(dir), []);
});

test("acquireLock refuses a live holder with the code locked and names the holder", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await acquireLock(file, { pid: 111, isAlive: alive });
  await assert.rejects(acquireLock(file, { pid: 222, isAlive: alive }), { code: "locked", holder: 111 });
  assert.equal(await readLockHolder(file), 111);
});

test("acquireLock takes over a lock whose holder died", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "999");
  const lock = await acquireLock(file, { pid: 222, isAlive: (pid) => pid !== 999 });
  assert.equal(await readLockHolder(file), 222);
  await lock.release();
});

test("a lock written before this boot is taken over even when its pid is alive", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "111");
  const beforeBoot = new Date(Date.now() - uptime() * 1000 - 60000);
  await utimes(file, beforeBoot, beforeBoot);
  const lock = await acquireLock(file, { pid: 222, isAlive: alive });
  assert.equal(await readLockHolder(file), 222);
  // The new lock was written since boot, so it blocks a second copy.
  await assert.rejects(acquireLock(file, { pid: 333, isAlive: alive }), { code: "locked", holder: 222 });
  await lock.release();
});

const beforeBoot = () => new Date(Date.now() - uptime() * 1000 - 60000);

test("the lock record holds the pid and the boot id", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  const lock = await acquireLock(file, { pid: 4242, isAlive: alive, bootId: "boot-a" });
  assert.equal(await readFile(file, "utf8"), "4242\nboot-a");
  assert.equal(await readLockHolder(file), 4242);
  await lock.release();
  assert.deepEqual(await readdir(dir), []);
});

test("a lock from another boot is taken over even when its pid is alive and its file is new", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "111\nboot-a");
  const lock = await acquireLock(file, { pid: 222, isAlive: alive, bootId: "boot-b" });
  assert.equal(await readFile(file, "utf8"), "222\nboot-b");
  await lock.release();
});

test("a lock from this boot with a live pid is refused even when the clock says it is older than the boot", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "111\nboot-a");
  await utimes(file, beforeBoot(), beforeBoot());
  await assert.rejects(acquireLock(file, { pid: 222, isAlive: alive, bootId: "boot-a" }), { code: "locked", holder: 111 });
  assert.equal(await readFile(file, "utf8"), "111\nboot-a");
});

test("a lock in the old form (pid only) is still read, and judged by the clock", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "111");
  assert.equal(await readLockHolder(file), 111);
  await assert.rejects(acquireLock(file, { pid: 222, isAlive: alive, bootId: "boot-a" }), { code: "locked", holder: 111 });
  await utimes(file, beforeBoot(), beforeBoot());
  const lock = await acquireLock(file, { pid: 222, isAlive: alive, bootId: "boot-a" });
  assert.equal(await readLockHolder(file), 222);
  await lock.release();
});

test("with no boot id to read, a lock is judged by the clock", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "111\nboot-a");
  await assert.rejects(acquireLock(file, { pid: 222, isAlive: alive, bootId: null }), { code: "locked", holder: 111 });
  await utimes(file, beforeBoot(), beforeBoot());
  await acquireLock(file, { pid: 222, isAlive: alive, bootId: null });
  assert.equal(await readLockHolder(file), 222);
});

test("liveLockHolder names a live holder from this boot, and 0 for any lock acquireLock would take over", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  assert.equal(await liveLockHolder(file, { isAlive: alive, bootId: "boot-a" }), 0);
  await writeFile(file, "111\nboot-a");
  assert.equal(await liveLockHolder(file, { isAlive: alive, bootId: "boot-a" }), 111);
  assert.equal(await liveLockHolder(file, { isAlive: alive, bootId: "boot-b" }), 0);
  assert.equal(await liveLockHolder(file, { isAlive: dead, bootId: "boot-a" }), 0);
  await writeFile(file, "111");
  assert.equal(await liveLockHolder(file, { isAlive: alive, bootId: "boot-a" }), 111);
  await utimes(file, beforeBoot(), beforeBoot());
  assert.equal(await liveLockHolder(file, { isAlive: alive, bootId: "boot-a" }), 0);
  await writeFile(file, "not a pid");
  assert.equal(await liveLockHolder(file, { isAlive: alive, bootId: "boot-a" }), 0);
});

test("acquireLock treats an unreadable holder record as a dead holder", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "not a pid");
  await acquireLock(file, { pid: 7, isAlive: alive });
  assert.equal(await readLockHolder(file), 7);
});

test("crash point: a crash before the link leaves a temporary file but no lock", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(join(dir, ".unpoll.lock.dead.tmp"), "999");
  const lock = await acquireLock(file, { pid: 5, isAlive: dead });
  assert.equal(await readLockHolder(file), 5);
  await lock.release();
});

test("two starts at once: exactly one wins", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  const random = createFakeRandom();
  const results = await Promise.allSettled([
    acquireLock(file, { pid: 1, isAlive: alive, random }),
    acquireLock(file, { pid: 2, isAlive: alive, random }),
    acquireLock(file, { pid: 3, isAlive: alive, random }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of results.filter((x) => x.status === "rejected")) assert.equal(r.reason.code, "locked");
  assert.deepEqual((await readdir(dir)).length, 1);
});

test("release removes only a lock this holder owns, and twice is harmless", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  const lock = await acquireLock(file, { pid: 10, isAlive: alive });
  await writeFile(file, "11");
  await lock.release();
  assert.equal(await readFile(file, "utf8"), "11");
  await rm(file);
  await lock.release();
});

test("acquireLock reports a folder that does not exist", async (t) => {
  const dir = await scratch(t);
  await assert.rejects(acquireLock(join(dir, "missing", "x.lock")), { code: "ENOENT" });
});

test("acquireLock with default options uses this process", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  const lock = await acquireLock(file);
  assert.equal(await readLockHolder(file), process.pid);
  await assert.rejects(acquireLock(file), { code: "locked", holder: process.pid });
  await lock.release();
});

test("two takeovers of one stale lock end with exactly one holder", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "999");
  // While B judges the stale record dead, A takes the lock over and writes its own.
  let raced = false;
  const isAlive = (pid) => {
    if (pid === 999 && !raced) {
      raced = true;
      rmSync(file);
      writeFileSync(file, "222");
      return false;
    }
    return pid === 222;
  };
  await assert.rejects(acquireLock(file, { pid: 333, isAlive }), { code: "locked", holder: 222 });
  assert.equal(await readLockHolder(file), 222);
  assert.ok(readdirSync(dir).every((n) => n === "unpoll.lock"));
});

test("stress: two starts taking over one stale lock never both hold it", async (t) => {
  const dir = await scratch(t);
  const random = createFakeRandom();
  const isAlive = (pid) => pid !== 999;
  let both = 0;
  for (let i = 0; i < 3000; i += 1) {
    const file = join(dir, `unpoll-${i}.lock`);
    await writeFile(file, "999");
    const results = await Promise.allSettled([
      acquireLock(file, { pid: 1001, isAlive, random }),
      acquireLock(file, { pid: 1002, isAlive, random }),
    ]);
    if (results.every((r) => r.status === "fulfilled")) both += 1;
    for (const r of results) if (r.status === "rejected") assert.equal(r.reason.code, "locked");
    await rm(file, { force: true });
  }
  assert.equal(both, 0);
  assert.deepEqual((await readdir(dir)).filter((n) => n.includes("takeover")), []);
});

test("a takeover guard left by a dead process is cleared and the stale lock is still taken over", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "unpoll.lock");
  await writeFile(file, "999");
  await writeFile(`${file}.takeover`, "998");
  const lock = await acquireLock(file, { pid: 5, isAlive: (pid) => pid === 5 });
  assert.equal(await readLockHolder(file), 5);
  assert.deepEqual(await readdir(dir), ["unpoll.lock"]);
  await lock.release();
});
