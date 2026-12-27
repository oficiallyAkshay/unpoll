import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { completeInput } from "../../config/index.mjs";
import { classifySource } from "../../contract/spec.mjs";
import { SCHEMA_VERSION, sourceUri } from "../../contract/spec.mjs";
import { describeIssues, validateEvent } from "../../contract/validate.mjs";
import { createPipeline } from "../../pipeline/index.mjs";
import { createPoller } from "../../poll/index.mjs";
import { openState } from "../../state/index.mjs";
import { createFakeClock, createFakeHost, createFakeRandom } from "../fakes/index.mjs";

const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isJson = (x) => x !== undefined && isDeepStrictEqual(x, JSON.parse(JSON.stringify(x)));
const text = (err) => String(err?.message ?? err);

// The real pipeline over a throwaway state folder, with fake time and a fake
// host, so a source is judged by what unpoll would do with it.
async function withPipeline(use) {
  const dir = await mkdtemp(join(tmpdir(), "unpoll-kit-"));
  try {
    const state = await openState(join(dir, "state"));
    const host = createFakeHost();
    const clock = createFakeClock();
    const random = createFakeRandom();
    const pipeline = createPipeline({ state, host, clock, random });
    return await use({ state, host, clock, random, pipeline });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function checkPolls(source, change, results) {
  const step = stepper(results);
  await withPipeline(async ({ state, host, clock, random, pipeline }) => {
    const poller = createPoller({ source, instance: "kit", state, pipeline, clock, random, intervalMs: 1000, jitter: 0 });
    let first = null;
    await step("the first poll saves the feed and makes no event", async () => {
      first = await poller.pollOnce();
      if (!first.ok) throw first.error;
      if (first.changes !== 0) throw new Error(`the first poll made ${first.changes} events`);
    });
    if (first?.ok !== true) return;
    const kept = await step("a change in the feed becomes events that keep the contract", async () => {
      await change(source);
      const second = await poller.pollOnce();
      if (!second.ok) throw second.error;
      await refuseQuarantined(state);
      if (second.changes < 1) throw new Error("change() ran, but the next poll saw nothing new");
      await checkDelivered(source, pipeline, host, second.changes);
    });
    if (!kept) return;
    await step("a poll with nothing new makes no event", async () => {
      const again = await poller.pollOnce();
      if (!again.ok) throw again.error;
      if (again.changes !== 0) throw new Error(`the same feed made ${again.changes} events`);
    });
  });
}

// unpoll sets a change that breaks the contract aside in the quarantine and goes
// on; the kit fails the source for it, with the reason.
async function refuseQuarantined(state) {
  const [held] = await state.listQuarantine();
  if (held) throw new Error(held.lastError);
}

// Check the events a poller made since the last look: all valid, all delivered.
async function checkDelivered(source, pipeline, host, made) {
  await pipeline.tick();
  if (host.delivered.length !== made) throw new Error("not every change reached the host");
  for (const event of host.delivered) {
    const verdict = validateEvent(event);
    if (!verdict.ok) throw new Error(describeIssues(verdict.issues));
    if (event.source !== sourceUri(source.name, "kit", event.account) || event.instance !== "kit") throw new Error("source or instance is not set");
  }
}

async function checkCursor(source, change, results) {
  const step = stepper(results);
  await withPipeline(async ({ state, host, clock, random, pipeline }) => {
    const poller = createPoller({ source, instance: "kit", state, pipeline, clock, random, intervalMs: 1000, jitter: 0 });
    const started = await step("the first read saves the cursor", async () => {
      const first = await poller.pollOnce();
      if (!first.ok) throw first.error;
      if ((await state.get("cursor", "kit")) === null) throw new Error("no cursor was saved");
      await pipeline.tick();
      host.delivered.length = 0;
    });
    if (!started) return;
    const older = await state.get("cursor", "kit");
    const kept = await step("a change in the feed becomes events that keep the contract", async () => {
      await change(source);
      const second = await poller.pollOnce();
      if (!second.ok) throw second.error;
      await refuseQuarantined(state);
      if (second.changes < 1) throw new Error("change() ran, but the next read gave nothing new");
      await checkDelivered(source, pipeline, host, second.changes);
    });
    if (!kept) return;
    await step("a read with nothing new makes no event", async () => {
      const again = await poller.pollOnce();
      if (!again.ok) throw again.error;
      if (again.changes !== 0) throw new Error(`the same feed made ${again.changes} events`);
    });
    await step("a batch read again after a crash is dropped as duplicates", async () => {
      await state.put("cursor", "kit", older);
      const repeat = await poller.pollOnce();
      if (!repeat.ok) throw repeat.error;
      if (repeat.changes !== 0) throw new Error(`the repeated batch made ${repeat.changes} new events`);
    });
  });
}

// One read of the source, timed in real time against its poll interval.
async function checkInterval(source, kinds, pollIntervalMs) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) throw new Error("pollIntervalMs must be a whole number from 1 up");
  const read = kinds.cursor ? async () => source.readAfter(await source.startCursor(), {}) : async () => source.poll({});
  const began = performance.now();
  await read();
  const took = Math.round(performance.now() - began);
  if (took > pollIntervalMs) throw new Error(`a read took ${took} ms, longer than the poll interval of ${pollIntervalMs} ms`);
}

// A source that also reads may give no input for a push: the push then only
// starts its next read.
async function checkPush(source, { body, headers = {}, badBody = "\u0000not a push" }, reads, results) {
  const step = stepper(results);
  let push = null;
  await step("parse() reads a valid push", async () => {
    push = source.parse(body, headers);
  });
  await step("parse() refuses a body that is not a push", async () => {
    let refused = false;
    try {
      source.parse(badBody, headers);
    } catch {
      refused = true;
    }
    if (!refused) throw new Error("parse() accepted a body that is not a push");
  });
  if (push === null) return;
  await withPipeline(async ({ pipeline }) => {
    let accepted = [];
    await step("toInputs() gives inputs that become valid events", async () => {
      const inputs = source.toInputs(push);
      if (!Array.isArray(inputs) || (inputs.length === 0 && !reads)) throw new Error("toInputs() gave no inputs");
      for (const input of inputs) accepted.push(await pipeline.accept(completeInput(source.name, "kit", input)));
      if (accepted.some((a) => a.duplicate)) throw new Error("two inputs of one push share a dedup key");
    });
    if (accepted.length === 0) return;
    await step("the same push again is dropped as a duplicate", async () => {
      for (const input of source.toInputs(source.parse(body, headers))) {
        const again = await pipeline.accept(completeInput(source.name, "kit", input));
        if (!again.duplicate) throw new Error(`a repeat of ${input.dedupkey} was accepted again`);
      }
    });
  });
}

function stepper(results) {
  return async (name, run) => {
    try {
      await run();
      results.push({ name, ok: true, detail: "" });
      return true;
    } catch (err) {
      results.push({ name, ok: false, detail: text(err) });
      return false;
    }
  };
}

// Judge a source module against the contract. The module exports apiVersion and
// create(options). options is what create() gets. A source that polls or reads a
// cursor feed needs change(source), which makes the feed differ from before. A
// source that takes pushes needs push: { body, headers?, badBody? }, a valid push
// body. A source may read and take pushes. pollIntervalMs, when given, is the
// interval its settings entry will set, and one read must finish within it.
// Resolves with { ok, results }, results being { name, ok, detail }.
export async function runKit(module, { options = {}, change, push, pollIntervalMs } = {}) {
  const results = [];
  const step = stepper(results);
  let source = null;
  await step("the module exports apiVersion and create()", async () => {
    if (module?.apiVersion !== SCHEMA_VERSION) throw new Error(`apiVersion is ${String(module?.apiVersion)}, expected ${SCHEMA_VERSION}`);
    if (typeof module.create !== "function") throw new Error("create is not a function");
  });
  if (results[0].ok) {
    await step("create() gives a source with a name", async () => {
      source = await module.create(options);
      if (!isRecord(source) || typeof source.name !== "string" || source.name === "") throw new Error("the source has no name");
    });
  }
  if (source === null || !results.every((r) => r.ok)) return { ok: false, results };

  const kinds = classifySource(source);
  const { poll: polls, cursor: cursors, push: pushes, problem } = kinds;
  await step("the source polls, takes pushes, or both", async () => {
    if (problem) throw new Error(problem);
  });
  if (!results.at(-1).ok) return { ok: false, results };

  if (polls) {
    await step("poll() gives an object of id to item, as plain JSON", async () => {
      const items = await source.poll();
      if (!isRecord(items)) throw new Error("poll() did not give an object");
      if (!isJson(items)) throw new Error("the items do not survive JSON unchanged");
    });
    if (typeof change !== "function") {
      results.push({ name: "a change in the feed becomes events that keep the contract", ok: false, detail: "no change(source) was given to the kit" });
    } else if (results.at(-1).ok) {
      await checkPolls(source, change, results);
    }
  }
  if (cursors) {
    await step("startCursor() and readAfter() give { inputs, cursor } as plain JSON", async () => {
      const start = await source.startCursor();
      if (start === null || !isJson(start)) throw new Error("startCursor() did not give a cursor that survives JSON unchanged");
      const batch = await source.readAfter(start, {});
      if (!isRecord(batch) || !Array.isArray(batch.inputs)) throw new Error("readAfter() did not give { inputs, cursor }");
      if (batch.cursor === null || !isJson(batch.cursor)) throw new Error("readAfter() did not give a cursor that survives JSON unchanged");
    });
    if (typeof change !== "function") {
      results.push({ name: "a change in the feed becomes events that keep the contract", ok: false, detail: "no change(source) was given to the kit" });
    } else if (results.at(-1).ok) {
      await checkCursor(source, change, results);
    }
  }
  if (pollIntervalMs !== undefined && (polls || cursors)) {
    await step("one read finishes within pollIntervalMs", () => checkInterval(source, kinds, pollIntervalMs));
  }
  if (pushes) {
    if (typeof push?.body !== "string") {
      results.push({ name: "parse() reads a valid push", ok: false, detail: "no push body was given to the kit" });
    } else {
      await checkPush(source, push, polls || cursors, results);
    }
  }
  return { ok: results.every((r) => r.ok), results };
}
