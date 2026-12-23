import { createHook, executionAsyncId } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A scratch folder that is removed when the test ends.
export async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "unpoll-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Wait for a state, never for a length of time: the deadline only ends a test
// that would otherwise hang.
export async function until(check, { deadlineMs = 15000, stepMs = 5 } = {}) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("the awaited state never came");
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

// A node program in the scratch folder. Returns its path.
export async function writeProgram(dir, name, code) {
  const path = join(dir, name);
  await writeFile(path, code);
  return path;
}

// The program that records each line it is given into a file, then exits with `code`.
export const recorder = (outFile, { code = 0, print = "" } = {}) => `
import { appendFileSync } from "node:fs";
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  appendFileSync(${JSON.stringify(outFile)}, input);
  process.stdout.write(${JSON.stringify(print)});
  process.exit(${code});
});
`;

// Counts, while on, the reactions each pending promise gains: a promise made by
// then() (Promise.race calls it on each racer) is a reaction on its parent, and
// a pending parent holds it until it settles. A settled parent holds none.
// most() gives the largest count any one promise reached, so a loop that hangs
// one reaction per pass on a long-lived pending promise shows a count that
// grows with it. A promise made while its parent's own callback runs (an await,
// or a new Promise, inside a then() callback) is no reaction on that parent:
// how many there are depends on how much work one callback does, and on how
// the passes interleave on a slow machine, so it is not counted.
// After mark() only the promises made before it are counted: those are the ones
// the loops own for their whole life, while a promise made in a pass is gone
// with the pass and cannot grow with their number.
export function countReactions() {
  const counts = new Map();
  const settled = new Set();
  const early = new Set();
  let marked = false;
  const hook = createHook({
    init(id, type, parent) {
      if (type !== "PROMISE") return;
      if (!marked) early.add(id);
      if (settled.has(parent) || parent === executionAsyncId()) return;
      if (marked && !early.has(parent)) return;
      counts.set(parent, (counts.get(parent) ?? 0) + 1);
    },
    promiseResolve(id) {
      settled.add(id);
    },
  }).enable();
  return {
    mark() {
      marked = true;
    },
    most() {
      hook.disable();
      return Math.max(0, ...counts.values());
    },
  };
}

// True when no process runs under this pid. A killed process that nothing has
// reaped still answers kill(pid, 0), so a zombie counts as gone.
export function processGone(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err.code === "ESRCH";
  }
  let state;
  try {
    // Linux: the state letter follows the last ")" of the stat line.
    state = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)\s*/s, "");
  } catch {
    state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim() ?? "";
  }
  return state === "" || state.startsWith("Z");
}
