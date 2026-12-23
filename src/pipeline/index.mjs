import { DEFAULTS, OLD_INPUT_NAMES, sourceUri } from "../contract/spec.mjs";
import { describeIssues, validateEvent, validateReply } from "../contract/validate.mjs";
import { createBackoff } from "../ports/backoff.mjs";
import { systemClock } from "../ports/clock.mjs";
import { systemRandom } from "../ports/random.mjs";
import { codedError } from "../shell/read-body.mjs";

const DEFAULT_SEEN_LIMIT = 1000;

const message = (err) => String(err?.message ?? err);
const keyOf = (e) => `${e.instance}\n${e.sequence}`;

// The delivery pipeline. An event is saved to the journal before anything acts
// on it, and the number of attempts is saved before each delivery, so a crash at
// any point leaves the event in the journal and recovery delivers it again: at
// least once, never lost. Events of one instance go out in order; a retry holds
// the later ones of that instance back. After maxAttempts, a permanent reply, or
// an entry that cannot be delivered (its event breaks the contract), the entry
// moves to the quarantine and an alert is raised.
//
// When a write of the state fails while accepting or delivering an event, that
// instance is marked fatal: one "state-write-failed" alert is raised, the call
// that hit it rejects (accept) or ends the pass for that instance (tick), later
// accepts for it reject with "processing-failed", and tick skips it. The other
// instances go on, and its events stay in the journal, so a restart delivers
// them again. The next health check (every 30 s by default) reports it as
// unhealthy and stops the whole run with exit 6, which the service does not
// restart. A failed write during recovery makes recover() reject, and the next
// call tries recovery again.
export function createPipeline({
  state,
  host,
  clock = systemClock,
  random = systemRandom,
  backoff,
  maxAttempts = DEFAULTS.maxAttempts,
  seenLimit = DEFAULT_SEEN_LIMIT,
  senderLimit = DEFAULTS.senderLimit,
  senderWindowMs = DEFAULTS.senderWindowMs,
}) {
  if (!state || typeof host?.deliver !== "function") throw new TypeError("createPipeline needs a state and a host");
  const delays = createBackoff(backoff, random);
  const fatal = new Map();

  const tell = (hook, payload) => {
    try {
      host[hook]?.(payload);
    } catch {
      // A broken alert or log hook must not stop delivery.
    }
  };
  const alert = (code, text, extra = {}) => tell("alert", { code, message: text, ...extra });

  // Run jobs one after another; a failed job does not block the next.
  const serial = () => {
    let last = Promise.resolve();
    return (job) => {
      const run = last.then(job);
      last = run.catch(() => {});
      return run;
    };
  };
  const accepting = serial();
  const ticking = serial();

  function fail(instance, err) {
    if (fatal.has(instance)) return;
    fatal.set(instance, message(err));
    alert("state-write-failed", `instance ${instance} stopped: ${message(err)}`, { instance });
  }

  // Why a journal entry cannot be delivered, or null when it can. An entry that
  // cannot be read at all is set aside by the state and reported as damaged.
  const brokenReason = (entry) => {
    if (!Number.isSafeInteger(entry.attempts) || entry.attempts < 0 || !Number.isFinite(entry.nextAt)) {
      return "its attempts or due time is not a number";
    }
    const verdict = validateEvent(entry.event);
    return verdict.ok ? null : `its event breaks the contract: ${describeIssues(verdict.issues)}`;
  };

  // Move an entry to the quarantine with an alert: it is never tried again.
  async function quarantine(entry, reason) {
    await state.quarantineEntry({ ...entry, lastError: reason });
    const id = entry.event?.id;
    alert("quarantined", `event ${id ?? `${entry.instance} ${entry.sequence}`} moved to the quarantine: ${reason}`, { instance: entry.instance, id });
  }

  // The events of one sender address of one instance, counted by each event's
  // own time (its `time`, or the accept time when it has none), so a backlog
  // read at once after downtime is not taken for a flood. An input names its
  // address in `sender` (not an event member). An event is capped when
  // senderLimit events of that address, each within senderWindowMs of its own
  // time, are already saved: it is not saved or delivered, it is counted in the
  // status (so in the health report), and the first one raises one
  // "sender-capped" alert per window. A saved time is kept for senderWindowMs of
  // accept time. senderLimit 0 turns the cap off.
  const senders = new Map();
  let capped = 0;
  let lastSweep = -Infinity;
  function overCap(instance, sender, time) {
    if (!senderLimit || typeof sender !== "string" || sender === "") return false;
    const now = clock.now();
    const parsed = typeof time === "string" ? Date.parse(time) : NaN;
    const at = Number.isFinite(parsed) ? parsed : now;
    // Every slot is swept at most once per window; the current one every time.
    if (now - lastSweep >= senderWindowMs) {
      lastSweep = now;
      for (const [k, s] of senders) {
        s.saved = s.saved.filter((e) => now - e.acceptedAt < senderWindowMs);
        if (!s.saved.length && !(now - s.alertedAt < senderWindowMs)) senders.delete(k);
      }
    }
    const key = `${instance}\n${sender}`;
    let slot = senders.get(key);
    if (!slot) {
      slot = { saved: [], alertedAt: -Infinity };
      senders.set(key, slot);
    }
    slot.saved = slot.saved.filter((e) => now - e.acceptedAt < senderWindowMs);
    const near = slot.saved.filter((e) => Math.abs(e.at - at) < senderWindowMs).length;
    if (near < senderLimit) {
      slot.saved.push({ at, acceptedAt: now });
      return false;
    }
    capped += 1;
    if (!(now - slot.alertedAt < senderWindowMs)) {
      slot.alertedAt = now;
      const seconds = Math.round(senderWindowMs / 1000);
      alert(
        "sender-capped",
        `address ${sender} of instance ${instance} sent more than ${senderLimit} events in ${seconds} seconds: its later events in this window are counted and not delivered`,
        { instance, sender },
      );
    }
    return true;
  }

  const noteDamaged = (names) => names.forEach((name) => alert("damaged", `a journal file could not be read: ${name}`, { file: name }));

  // The next readable entry of one instance folder, taken from the front of its
  // file names (oldest first), or null when none is left. Events of one instance
  // go out in order, so a pass and the status need only the head of each
  // instance: the files behind it are not read.
  async function nextEntry(folder, files) {
    while (files.length) {
      const { entry, damaged } = await state.readEntry(folder, files.shift());
      if (entry) return entry;
      if (damaged) noteDamaged([damaged]);
    }
    return null;
  }

  // Make the sequence record agree with the journal and the quarantine, finish a
  // quarantine a crash cut short, and quarantine what has used its attempts.
  async function recoverNow() {
    const { entries, damaged } = await state.listEntries();
    noteDamaged(damaged);
    const held = await state.listQuarantine();
    const heldKeys = new Set(held.map(keyOf));
    const records = new Map();
    const touch = async (instance) => {
      if (!records.has(instance)) {
        const stored = await state.get("instance", instance);
        records.set(instance, { record: stored ?? { sequence: 0, seen: [] }, dirty: stored === null });
      }
      return records.get(instance);
    };
    const note = async (item) => {
      const slot = await touch(item.instance);
      if (item.sequence >= slot.record.sequence) {
        slot.record.sequence = item.sequence + 1;
        slot.dirty = true;
      }
      const key = item.event?.dedupkey;
      if (key && !slot.record.seen.includes(key)) {
        slot.record.seen = [...slot.record.seen, key].slice(-seenLimit);
        slot.dirty = true;
      }
    };

    let pending = 0;
    let quarantined = held.length;
    for (const entry of entries) {
      await note(entry);
      if (heldKeys.has(keyOf(entry))) {
        await state.dropEntry(entry);
      } else if (brokenReason(entry) || entry.attempts >= maxAttempts) {
        await quarantine(entry, brokenReason(entry) ?? "it used all its attempts");
        quarantined += 1;
      } else {
        pending += 1;
      }
    }
    for (const item of held) await note(item);
    for (const [instance, { record, dirty }] of records) if (dirty) await state.put("instance", instance, record);
    return { pending, quarantined, damaged: damaged.length };
  }

  let recovered = null;
  const recover = () => (recovered ??= recoverNow().catch((err) => {
    recovered = null;
    throw err;
  }));

  async function acceptNow(input) {
    await recover();
    const instance = input?.instance;
    if (fatal.has(instance)) throw codedError("processing-failed", `instance ${instance} stopped after a failed write`);
    const refuse = (issues) => {
      return Object.assign(codedError("invalid-event", `event does not match the contract: ${describeIssues(issues)}`), { issues });
    };
    const stale = Object.keys(OLD_INPUT_NAMES).filter((name) => Object.hasOwn(input ?? {}, name));
    if (stale.length) {
      throw refuse(stale.map((name) => ({ path: name, message: `is not a field any more, use ${OLD_INPUT_NAMES[name]}` })));
    }
    const named = typeof instance === "string" && instance !== "";
    const record = (named && (await state.get("instance", instance))) || { sequence: 0, seen: [] };
    // The adapter is the name of the source module; the event's source is a URI.
    // The sender address only feeds the cap; it is not an event member.
    const { adapter, sender, ...fields } = input ?? {};
    const parts = [adapter, instance, fields.account];
    const event = {
      truncated: false,
      untrusted: true,
      datacontenttype: "application/json",
      ...fields,
      specversion: "1.0",
      id: random.uuid(),
      sequence: record.sequence,
      recordedtime: new Date(clock.now()).toISOString(),
    };
    const built = parts.every((p) => typeof p === "string" && p !== "");
    if (built) event.source = sourceUri(...parts);
    else delete event.source;
    const verdict = validateEvent(event);
    if (!verdict.ok) {
      throw refuse(
        verdict.issues.map((i) =>
          i.path === "source" && !built ? { path: "source", message: "cannot be built without a non-empty adapter, instance and account" } : i,
        ),
      );
    }
    if (record.seen.includes(event.dedupkey)) return { duplicate: true, event: null };
    if (overCap(instance, sender, event.time)) return { duplicate: false, capped: true, event: null };
    try {
      await state.putEntry({ v: 1, instance, sequence: event.sequence, event, attempts: 0, nextAt: 0, queuedAt: clock.now(), lastError: null });
      await state.put("instance", instance, {
        sequence: record.sequence + 1,
        seen: [...record.seen, event.dedupkey].slice(-seenLimit),
      });
    } catch (err) {
      fail(instance, err);
      throw err;
    }
    return { duplicate: false, event };
  }

  // A change the source made into an event that breaks the contract. It goes to
  // the quarantine with its reason, beside the events, and an alert is raised,
  // so the poll that found it can go on and save its snapshot or cursor.
  async function rejectNow(input, err) {
    const instance = input?.instance;
    const id = random.uuid();
    await state.quarantineRejected({ v: 1, instance, id, input, lastError: message(err), queuedAt: clock.now() });
    alert("quarantined", `a change of instance ${instance} broke the contract and moved to the quarantine: ${message(err)}`, { instance, id });
  }

  // One delivery of the entry at the head of its instance. Resolves with what
  // became of it: delivered, retry, quarantined or fatal.
  async function deliverOne(entry) {
    const used = { ...entry, attempts: entry.attempts + 1 };
    try {
      await state.putEntry(used);
    } catch (err) {
      fail(entry.instance, err);
      return { outcome: "fatal" };
    }

    let reply;
    try {
      reply = await host.deliver(used.event);
    } catch (err) {
      reply = { status: "retry", reason: message(err) };
    }
    const verdict = validateReply(reply);
    if (!verdict.ok) {
      reply = { status: "retry", reason: `host reply broke the contract: ${describeIssues(verdict.issues)}` };
    }

    try {
      if (reply.status === "delivered") {
        await state.dropEntry(used);
        return { outcome: "delivered" };
      }
      const failed = { ...used, lastError: reply.reason ?? (reply.status === "permanent" ? "refused for good" : "retry asked for") };
      if (reply.status === "permanent" || used.attempts >= maxAttempts) {
        await quarantine(used, failed.lastError);
        return { outcome: "quarantined" };
      }
      const nextAt = clock.now() + Math.max(reply.retryAfterMs ?? 0, delays.delay(used.attempts));
      await state.putEntry({ ...failed, nextAt });
      return { outcome: "retry", nextAt };
    } catch (err) {
      fail(used.instance, err);
      return { outcome: "fatal" };
    }
  }

  async function tickNow() {
    await recover();
    const result = { delivered: 0, retried: 0, quarantined: 0, nextDueAt: null };
    const wait = (at) => {
      result.nextDueAt = result.nextDueAt === null ? at : Math.min(result.nextDueAt, at);
    };
    for (const { folder, files } of await state.listJournal()) {
      for (let entry = await nextEntry(folder, files); entry && !fatal.has(entry.instance); entry = await nextEntry(folder, files)) {
        const broken = brokenReason(entry);
        if (broken) {
          try {
            await quarantine(entry, broken);
            result.quarantined += 1;
          } catch (err) {
            fail(entry.instance, err);
          }
          continue;
        }
        if (entry.nextAt > clock.now()) {
          wait(entry.nextAt);
          break;
        }
        const { outcome, nextAt } = await deliverOne(entry);
        if (outcome === "delivered") result.delivered += 1;
        else if (outcome === "quarantined") result.quarantined += 1;
        else {
          if (outcome === "retry") {
            result.retried += 1;
            wait(nextAt);
          }
          break;
        }
      }
    }
    return result;
  }

  return {
    recover,
    accept: (input) => accepting(() => acceptNow(input)),
    reject: (input, err) => accepting(() => rejectNow(input, err)),
    tick: () => ticking(tickNow),

    async status() {
      // Only the head of each instance is read: it is the oldest waiting event,
      // and only a head is ever tried, so only a head has attempts > 0. Reading
      // sets a damaged file aside, so whoever reads it first reports it.
      const heads = [];
      let pending = 0;
      for (const { folder, files } of await state.listJournal()) {
        const head = await nextEntry(folder, files);
        if (head) {
          heads.push(head);
          pending += 1 + files.length;
        }
      }
      const retrying = heads.filter((e) => e.attempts > 0);
      return {
        pending,
        retrying: retrying.length,
        quarantined: await state.countQuarantine(),
        oldestPendingAt: heads.length ? Math.min(...heads.map((e) => e.queuedAt ?? 0)) : null,
        nextDueAt: retrying.length ? Math.min(...retrying.map((e) => e.nextAt)) : null,
        fatal: [...fatal.keys()],
        capped,
      };
    },
  };
}
