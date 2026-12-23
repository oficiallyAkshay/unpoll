import { classifySource } from "../config/index.mjs";
import { DEFAULTS } from "../contract/spec.mjs";
import { pause, systemClock } from "../ports/clock.mjs";
import { systemRandom } from "../ports/random.mjs";
import { diffSnapshots, emptySnapshot } from "../snapshot/index.mjs";

// A poll gets one interval to finish, and never less than this.
const MIN_POLL_TIMEOUT_MS = 30000;

// Polls one source on a fixed interval, spread by jitter so that several
// instances do not call the source at the same moment. Each poll compares the
// source with the last saved snapshot and hands every change to the pipeline,
// which saves it to the journal. The snapshot is committed only after that, so a
// crash in between repeats the same changes on the next poll (same dedup keys,
// so the pipeline drops what it already holds): nothing is lost or doubled. A
// change the pipeline refuses as breaking the contract goes to the quarantine
// with its reason and raises an alert, and the poll goes on without it.
//
// The source is { name, poll({ signal }), toEvent(change) }. poll() resolves
// with an object of id -> item. toEvent(change) returns the event fields the source
// knows (account, subject, dataschema, data, and optionally type, time,
// dedupkey, untrusted).
//
// A source can instead read a cursor feed: { name, startCursor(), readAfter(cursor,
// { signal }) }. startCursor() gives the first cursor, which is saved at once.
// readAfter(cursor) resolves with { inputs, cursor }: the event inputs past that
// cursor (each with its own dedupkey), and the cursor after them. The inputs are
// saved to the journal first and the cursor after them, so a crash in between
// reads the same batch again and the pipeline drops it as duplicates.
export function createPoller({
  source,
  instance,
  state,
  pipeline,
  clock = systemClock,
  random = systemRandom,
  intervalMs,
  jitter = DEFAULTS.jitter,
  health,
  onPolled,
}) {
  if (typeof instance !== "string" || instance === "") throw new TypeError("instance must be a non-empty string");
  const kinds = classifySource(source);
  if (!kinds.poll && !kinds.cursor) {
    throw new TypeError("source needs poll() and toEvent(), or startCursor() and readAfter()");
  }
  if (!(intervalMs > 0 && Number.isFinite(intervalMs))) throw new RangeError("intervalMs must be above 0");
  if (!(jitter >= 0 && jitter <= 1)) throw new RangeError("jitter must be between 0 and 1");

  const toInput = (change) => ({
    type: change.kind,
    time: new Date(clock.now()).toISOString(),
    dedupkey: `${instance}:${change.id}:${change.kind}:${change.rev}:${change.fingerprint ?? ""}`,
    ...source.toEvent(change),
    adapter: source.name,
    instance,
  });

  // An input the pipeline refuses as breaking the contract goes to the
  // quarantine, so one bad change does not stall the feed. Resolves with
  // "accepted", "duplicate", "capped" (its sender passed the cap) or "quarantined".
  const take = async (input) => {
    try {
      const taken = await pipeline.accept(input);
      return taken.duplicate ? "duplicate" : taken.capped ? "capped" : "accepted";
    } catch (err) {
      if (err?.code !== "invalid-event") throw err;
      await pipeline.reject(input, err);
      return "quarantined";
    }
  };

  // A poll's result names the quarantined changes only when there are some.
  const done = (changes, quarantined) => finish(quarantined ? { ok: true, changes, quarantined } : { ok: true, changes });

  const finish = (result) => {
    onPolled?.(result);
    return result;
  };

  const limitMs = Math.max(intervalMs, MIN_POLL_TIMEOUT_MS);

  // read({ signal }), given up after limitMs or when the stop signal
  // aborts. Either way the poll's own signal aborts, so the source can end its
  // request; a source that ignores it still works, and what it brings later is
  // ignored.
  async function pollInTime(stop, read) {
    const poll = new AbortController();
    let onStop;
    const givenUp = new Promise((_, reject) => {
      clock.sleep(limitMs, poll.signal).then(() => reject(Object.assign(new Error("the poll did not finish in time"), { timedOut: true })));
      onStop = () => reject(Object.assign(new Error("the poll was stopped"), { stopped: true }));
      stop?.addEventListener("abort", onStop, { once: true });
    });
    try {
      return await Promise.race([(async () => read({ signal: poll.signal }))(), givenUp]);
    } finally {
      poll.abort();
      stop?.removeEventListener("abort", onStop);
    }
  }

  // One read of the cursor feed. The first cursor is saved before the first read,
  // so a restart goes on from it and nothing between the two is skipped.
  // A good poll, and whatever part the source says it holds back.
  function healthy() {
    health?.recordPoll(instance, true, undefined);
    health?.recordDegraded?.(instance, source.degraded?.());
  }

  async function readCursor(signal) {
    let cursor = await state.get("cursor", instance);
    if (cursor === null) {
      cursor = await pollInTime(signal, () => source.startCursor());
      if (cursor === undefined || cursor === null) throw new TypeError("startCursor() gave no cursor");
      await state.put("cursor", instance, cursor);
    }
    const batch = await pollInTime(signal, (opts) => source.readAfter(cursor, opts));
    if (!Array.isArray(batch?.inputs) || batch.cursor === undefined || batch.cursor === null) {
      throw new TypeError("readAfter() must give { inputs, cursor }");
    }
    return batch;
  }

  async function cursorOnce({ signal } = {}) {
    let batch;
    try {
      if (signal?.aborted) return { ok: false, stopped: true };
      batch = await readCursor(signal);
    } catch (error) {
      if (error?.stopped && signal?.aborted) return { ok: false, stopped: true };
      health?.recordPoll(instance, false, error?.message ?? String(error));
      return finish({ ok: false, error });
    }
    const counts = { accepted: 0, duplicate: 0, capped: 0, quarantined: 0 };
    for (const input of batch.inputs) {
      counts[await take({ time: new Date(clock.now()).toISOString(), ...input, adapter: source.name, instance })] += 1;
    }
    await state.put("cursor", instance, batch.cursor);
    healthy();
    return done(counts.accepted, counts.quarantined);
  }

  // wake() ends the wait before the next poll, or, during a poll, skips it.
  let woken = false;
  let rest = null;

  const poller = {
    // Milliseconds until the next poll: the interval, spread by +/- jitter.
    nextDelay: () => Math.round(intervalMs * (1 - jitter + 2 * jitter * random.float())),

    async pollOnce({ signal } = {}) {
      if (kinds.cursor) return cursorOnce({ signal });
      const before = (await state.get("snapshot", instance)) ?? null;
      let items;
      try {
        // A stop that came during the read above has already fired its event.
        if (signal?.aborted) return { ok: false, stopped: true };
        items = await pollInTime(signal, (opts) => source.poll(opts));
      } catch (error) {
        // A stop is not a failed poll.
        if (error?.stopped && signal?.aborted) return { ok: false, stopped: true };
        health?.recordPoll(instance, false, error?.message ?? String(error));
        return finish({ ok: false, error });
      }
      const { changes, snapshot } = diffSnapshots(before ?? emptySnapshot(), items, { now: clock.now() });
      let quarantined = 0;
      if (before !== null) {
        for (const change of changes) if ((await take(toInput(change))) === "quarantined") quarantined += 1;
      }
      // A poll that found nothing leaves the saved snapshot as it is.
      if (before === null || changes.length) await state.put("snapshot", instance, snapshot);
      healthy();
      return done(before === null ? 0 : changes.length - quarantined, quarantined);
    },

    // Start the next poll now, as a push said the source has something new.
    wake() {
      woken = true;
      rest?.wake();
    },

    // Poll, wait, poll again, until the signal aborts. A failed poll is reported
    // and the schedule does not change. After a poll that ran out of time, or a
    // wake() during a poll, the next one starts at once.
    async run({ signal } = {}) {
      while (!signal?.aborted) {
        woken = false;
        // One failed pass (a failed write of the state, say) must not end the loop.
        const result = await poller.pollOnce({ signal }).catch((error) => {
          health?.recordPoll(instance, false, error?.message ?? String(error));
          return finish({ ok: false, error });
        });
        if (signal?.aborted) break;
        if (result.error?.timedOut || woken) continue;
        rest = pause(clock, poller.nextDelay(), signal);
        await rest.done;
        rest = null;
      }
    },
  };
  return poller;
}
