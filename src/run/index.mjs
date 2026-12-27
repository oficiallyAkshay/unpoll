import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createAlerts, createCommandSink } from "../alerts/index.mjs";
import { completeInput, loadSource } from "../config/index.mjs";
import { classifySource } from "../contract/spec.mjs";
import { EXIT_CODES } from "../contract/spec.mjs";
import { createDelivery, parseCommand } from "../delivery/index.mjs";
import { createHealth } from "../health/index.mjs";
import { acquireLock } from "../lock/index.mjs";
import { pause, systemClock } from "../ports/clock.mjs";
import { systemRandom } from "../ports/random.mjs";
import { createPipeline } from "../pipeline/index.mjs";
import { createPoller } from "../poll/index.mjs";
import { codedError } from "../ports/coded-error.mjs";
import { createBearerVerifier, createHandler, startReceiver } from "../shell/index.mjs";
import { openState } from "../state/index.mjs";

export { installShutdown } from "./shutdown.mjs";

export const LOCK_NAME = "unpoll.lock";
const DEFAULT_HEALTH_INTERVAL_MS = 30000;
const NEEDS_SIGN_IN = "a source needs a new sign-in";
// The stops whose alert tells a person, by the alert code each one raises.
const STOP_ALERTS = { [EXIT_CODES.auth]: "auth", [EXIT_CODES.unhealthy]: "unhealthy" };
// How many runs in a row may end with exit 7 (the stop alert was not sent)
// before unpoll gives up and ends with the stop's own code, which the service
// wrapper turns into a clean stop. So a broken alert command cannot keep it
// restarting.
export const STOP_ALERT_TRIES = 5;
// A run that has gone this long and still passes its health check is healthy:
// the count of failed stop alerts then starts again. A shorter run proves
// nothing, since a sign-in failure can stop a run after its first health check.
export const STOP_ALERT_RESET_MS = 60 * 60 * 1000;

// How long the delivery loop waits after a pass that failed.
const FAILED_PASS_WAIT_MS = 1000;
// The longest wait a timer takes; a longer one would fire at once.
const MAX_TIMER_MS = 2 ** 31 - 1;

// The polls, the delivery pass and the health check share one state folder, and
// a call that reads a journal file while another is changing it would see it
// half done. So each call on the state waits for the one before it. A call is
// short (one file), and a delivery to the consumer never runs inside one.
function oneAtATime(state) {
  let last = Promise.resolve();
  return Object.fromEntries(
    Object.entries(state).map(([name, value]) => {
      if (typeof value !== "function") return [name, value];
      return [
        name,
        (...args) => {
          const run = last.then(() => value.apply(state, args));
          last = run.catch(() => {});
          return run;
        },
      ];
    }),
  );
}

// The system clock's timers keep a process alive, so a stopped run clears them.
// Any other clock (a test's) is used as it is.
function cancellable(clock) {
  if (clock !== systemClock) return { clock, cancelAll() {} };
  const timers = new Set();
  let closed = false;
  return {
    clock: {
      now: clock.now,
      sleep: (ms, signal) =>
        new Promise((resolve) => {
          if (closed || signal?.aborted) return;
          const timer = setTimeout(() => {
            timers.delete(timer);
            resolve();
          }, ms);
          timers.add(timer);
          signal?.addEventListener("abort", () => (timers.delete(timer), clearTimeout(timer)), { once: true });
        }),
    },
    cancelAll() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

// The composition root: builds every part from a validated config and the
// consumer's hooks, starts it, and resolves with a handle. Nothing else wires
// the parts together.
//
//   deliver or command   what receives each change (one of the two)
//   alert or alertCommand  where alerts go (optional)
//   token or verify      how a push is trusted (needed when a source takes pushes)
//
// The handle is { port, exited, stop(), pipeline, state }. exited resolves with
// { code, reason } when the run ends: code 0 after stop(), 4 when a source needs
// a new sign-in, 6 when an instance stopped after a failed write of the state,
// and 7 in place of 4 or 6 when the alert for that stop was not sent.
// Nothing here calls a source on the consumer's behalf: the consumer's hook only
// ever receives events.
export async function startUnpoll({
  config,
  deliver,
  command,
  alert,
  alertCommand,
  log = () => {},
  token,
  verify,
  load = loadSource,
  baseDir,
  clock: baseClock = systemClock,
  random = systemRandom,
  stateOptions,
  commandTimeoutMs,
  healthIntervalMs = DEFAULT_HEALTH_INTERVAL_MS,
}) {
  const { clock, cancelAll } = cancellable(baseClock);
  const cleanups = [];
  try {
    const delivery = createDelivery(deliver ? { deliver } : { command, timeoutMs: commandTimeoutMs });
    const consumerSink =
      alert ??
      (alertCommand
        ? createCommandSink({
            argv: typeof alertCommand === "string" ? parseCommand(alertCommand) : alertCommand,
            timeoutMs: commandTimeoutMs,
            onFailure: (reason) => log({ level: "error", message: "the alert command failed", fields: { reason } }),
          })
        : undefined);
    // The alert codes whose last send failed: a throw, or false from the sink.
    const failedAlerts = new Set();
    const sink =
      consumerSink &&
      (async (a) => {
        let sent = false;
        try {
          sent = (await consumerSink(a)) !== false;
        } finally {
          if (sent) failedAlerts.delete(a.code);
          else failedAlerts.add(a.code);
        }
      });

    // A state folder that cannot be made or written needs a person, so it is a
    // config fault with fixed text, never the system's own words.
    const folderFault = () => codedError("config", "the state folder cannot be used");
    await mkdir(config.stateDir, { recursive: true, mode: 0o700 }).catch(() => {
      throw folderFault();
    });
    const lock = await acquireLock(join(config.stateDir, LOCK_NAME)).catch((err) => {
      throw err?.code === "locked" ? err : folderFault();
    });
    cleanups.push(() => lock.release());
    let tellDamaged = () => {};
    const state = oneAtATime(
      await openState(config.stateDir, { ...stateOptions, onDamaged: (name) => tellDamaged(name) }).catch(() => {
        throw folderFault();
      }),
    );

    const pollSources = [];
    const pushSources = [];
    for (const entry of config.sources) {
      const source = await load(entry, { baseDir, log });
      const view = {
        name: source.name ?? entry.name,
        poll: source.poll?.bind(source),
        toEvent: source.toEvent?.bind(source),
        parse: source.parse?.bind(source),
        toInputs: source.toInputs?.bind(source),
        startCursor: source.startCursor?.bind(source),
        readAfter: source.readAfter?.bind(source),
        degraded: source.degraded?.bind(source),
      };
      const kinds = classifySource(view);
      if (kinds.poll || kinds.cursor) pollSources.push({ entry, view });
      if (kinds.push) pushSources.push({ entry, view });
      if (kinds.problem) throw codedError("config", `source ${entry.name}: ${kinds.problem}`);
    }
    if (pushSources.length && !verify && !token) {
      throw codedError("config", "a source takes pushes, so a token is needed to trust them");
    }

    const controller = new AbortController();
    const { signal } = controller;
    const pendingAlerts = new Set();
    const alerts = createAlerts({ sink, log, clock });
    const host = {
      deliver: delivery,
      log,
      alert(a) {
        const sent = alerts.raise(a);
        pendingAlerts.add(sent);
        sent.finally(() => pendingAlerts.delete(sent));
      },
    };

    tellDamaged = (name) => host.alert({ code: "damaged", message: `a saved value could not be read and was set aside: ${name}`, file: name });

    const pipeline = createPipeline({
      state,
      host,
      clock,
      random,
      backoff: config.backoff,
      maxAttempts: config.maxAttempts,
      senderLimit: config.senderLimit,
      senderWindowMs: config.senderWindowMs,
    });
    const health = createHealth({ getStatus: () => pipeline.status(), state, host, clock });
    await pipeline.recover();

    // Every accepted change pokes the delivery loop, which otherwise sleeps until a
    // retry is due. So every accept goes through here, the handle's one included.
    let pokes = 0;
    let poke = () => {};
    const intake = {
      async accept(input) {
        try {
          return await pipeline.accept(input);
        } finally {
          pokes += 1;
          poke();
        }
      },
      reject: pipeline.reject,
    };

    let finish;
    const exited = new Promise((resolve) => {
      finish = resolve;
    });
    let ending = null;
    const loops = [];
    let server = null;
    const wakers = new Map();

    // A stop that needs a person, whose alert was not sent, ends with exit 7, so
    // the service manager restarts it and the alert is tried again; up to
    // STOP_ALERT_TRIES runs in a row, counted in the state folder. A count that
    // cannot be kept gives the stop's own code: no count, no restarts.
    async function clearStopAlertTries() {
      try {
        if (((await state.get("health", "stop-alert"))?.tries ?? 0) > 0) await state.put("health", "stop-alert", { tries: 0 });
      } catch (err) {
        log({ level: "error", message: "the stop alert count could not be cleared", fields: { error: String(err?.message ?? err) } });
      }
    }

    async function withStopAlert(outcome) {
      const code = STOP_ALERTS[outcome.code];
      if (code === undefined) {
        await clearStopAlertTries();
        return outcome;
      }
      const failed = failedAlerts.has(code);
      try {
        const tries = failed ? ((await state.get("health", "stop-alert"))?.tries ?? 0) + 1 : 0;
        const again = tries > 0 && tries <= STOP_ALERT_TRIES;
        await state.put("health", "stop-alert", { tries: again ? tries : 0 });
        if (failed && !again) log({ level: "error", message: "the stop alert was not sent, and the last try is used up", fields: { tries: STOP_ALERT_TRIES } });
        if (again) {
          log({ level: "error", message: "the stop alert was not sent, so the run ends for a restart", fields: { code: outcome.code, try: tries } });
          return { code: EXIT_CODES.alertFailed, reason: `${outcome.reason} (the stop alert was not sent)` };
        }
      } catch (err) {
        log({ level: "error", message: "the stop alert count could not be kept", fields: { error: String(err?.message ?? err) } });
      }
      return outcome;
    }

    function stop(given) {
      const outcome = given !== null && typeof given === "object" ? given : { code: EXIT_CODES.ok, reason: "stopped" };
      ending ??= (async () => {
        controller.abort();
        cancelAll();
        if (server) {
          await new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          });
        }
        await Promise.allSettled(loops);
        // After the loops, so no health check writes over it. doctor fails on
        // this report, and the next healthy check raises "recovered".
        if (outcome.code !== EXIT_CODES.ok) {
          // A sign-in failure carries the provider's own text, which is never saved.
          const why = outcome.code === EXIT_CODES.auth ? NEEDS_SIGN_IN : outcome.reason;
          await state
            .put("health", "status", { status: "stopped", code: outcome.code, reasons: [why], checkedAt: new Date(clock.now()).toISOString() })
            .catch((err) => log({ level: "error", message: "the stop could not be saved", fields: { error: String(err?.message ?? err) } }));
        }
        await Promise.allSettled([...pendingAlerts]);
        const result = await withStopAlert(outcome);
        for (const cleanup of cleanups.reverse()) await cleanup();
        finish(result);
      })();
      return ending;
    }

    const onPolled = (result) => {
      if (result.ok) return;
      const error = result.error;
      log({ level: "warn", message: "a poll failed", fields: { error: String(error?.message ?? error) } });
      if (error?.code === "auth" && error.transient === false) {
        // One alert per run, with a fixed reason: never the provider's own text.
        if (!ending) host.alert({ code: "auth", message: NEEDS_SIGN_IN });
        void stop({ code: EXIT_CODES.auth, reason: String(error.message) });
      }
    };

    if (pushSources.length) {
      // The first source whose parse() accepts the body takes the push.
      const parse = (body, headers) => {
        for (const candidate of pushSources) {
          try {
            return { candidate, notification: candidate.view.parse(body, headers) };
          } catch {
            // Try the next source.
          }
        }
        throw codedError("bad-envelope", "no source accepts this push");
      };
      // A push to a source that also reads starts its next read at once.
      const onNotification = async ({ candidate: { entry, view }, notification }) => {
        for (const input of view.toInputs(notification)) {
          await intake.accept(completeInput(view.name, entry.instance, input));
        }
        wakers.get(entry.instance)?.();
      };
      const handler = createHandler({
        verify: verify ?? createBearerVerifier(token),
        onNotification,
        parse,
        path: config.path,
        bodyLimitBytes: config.bodyLimitBytes,
        log,
      });
      server = await startReceiver({ port: config.port, host: config.host, handler }).catch(() => {
        throw codedError("config", "the push port cannot be used");
      });
    }

    for (const { entry, view } of pollSources) {
      const poller = createPoller({
        source: view,
        instance: entry.instance,
        state,
        pipeline: intake,
        clock,
        random,
        intervalMs: entry.pollIntervalMs ?? config.pollIntervalMs,
        jitter: config.jitter,
        health,
        onPolled,
      });
      wakers.set(entry.instance, poller.wake);
      loops.push(poller.run({ signal }));
    }

    loops.push(
      (async () => {
        while (!signal.aborted) {
          // null: nothing is due, so only a poke or a stop ends the wait.
          let waitMs = null;
          const seen = pokes;
          try {
            const { nextDueAt } = await pipeline.tick();
            if (nextDueAt !== null) waitMs = Math.min(MAX_TIMER_MS, Math.max(0, nextDueAt - clock.now()));
          } catch (err) {
            waitMs = FAILED_PASS_WAIT_MS;
            log({ level: "error", message: "a delivery pass failed", fields: { error: String(err?.message ?? err) } });
          }
          if (signal.aborted) break;
          if (pokes !== seen) continue;
          // A wait of its own each pass, which a poke, the timer or a stop ends.
          const rest = pause(clock, waitMs, signal);
          poke = rest.wake;
          await rest.done;
        }
      })(),
    );

    const startedAt = clock.now();
    let triesCleared = false;
    loops.push(
      (async () => {
        while (!signal.aborted) {
          try {
            const report = await health.tick();
            if (report.status === "unhealthy") {
              void stop({ code: EXIT_CODES.unhealthy, reason: report.reasons.join("; ") });
              return;
            }
            if (!triesCleared && clock.now() - startedAt >= STOP_ALERT_RESET_MS) {
              triesCleared = true;
              await clearStopAlertTries();
            }
          } catch (err) {
            log({ level: "error", message: "a health check failed", fields: { error: String(err?.message ?? err) } });
          }
          await pause(clock, healthIntervalMs, signal).done;
        }
      })(),
    );

    return {
      port: server ? server.address().port : null,
      exited,
      stop,
      pipeline: { ...pipeline, accept: intake.accept },
      state,
    };
  } catch (err) {
    for (const cleanup of cleanups.reverse()) await cleanup();
    cancelAll();
    throw err;
  }
}
