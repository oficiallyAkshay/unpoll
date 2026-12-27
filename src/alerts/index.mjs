import { runCommand, describeFailure } from "../delivery/command.mjs";
import { DEFAULT_REPEAT_MS } from "../contract/spec.mjs";
import { systemClock } from "../ports/clock.mjs";

export { DEFAULT_REPEAT_MS };

// Health times its own repeats (once per DEFAULT_REPEAT_MS, reset by a change of
// level), so each of its alerts is passed on.
const HEALTH_CODES = new Set(["degraded", "unhealthy", "recovered"]);

// An alert sink that runs a command with the alert as one line of JSON on its
// standard input. Resolves with false when the run failed, which is also
// reported to onFailure, never thrown.
export function createCommandSink({ argv, timeoutMs, spawn, env, onFailure = () => {} }) {
  return async (alert) => {
    const run = await runCommand({ argv, input: `${JSON.stringify(alert)}\n`, timeoutMs, spawn, env });
    if (run.code !== 0) onFailure(describeFailure(run));
    return run.code === 0;
  };
}

// Sends each alert to the consumer's sink and writes it to the log. The same
// alert (same code and message) is passed on once per repeatMs, so a fault that
// repeats does not flood the consumer; health alerts are the exception, as
// above. raise() never rejects; the pipeline and
// the health check call it without waiting, so a slow or failing sink cannot
// hold up delivery.
export function createAlerts({ sink, log = () => {}, clock = systemClock, repeatMs = DEFAULT_REPEAT_MS } = {}) {
  const lastSent = new Map();
  const note = (level, message, fields) => {
    try {
      log({ level, message, fields });
    } catch {
      // A broken log hook must not stop an alert.
    }
  };

  return {
    // Resolves with true when the alert was passed on, false when it was a repeat.
    async raise(alert) {
      const code = String(alert?.code ?? "unknown");
      const key = `${code}\n${alert?.message ?? ""}`;
      const now = clock.now();
      const before = lastSent.get(key);
      if (!HEALTH_CODES.has(code) && before !== undefined && now - before < repeatMs) return false;
      lastSent.set(key, now);
      note("warn", `alert ${code}: ${alert?.message ?? ""}`, { code, instance: alert?.instance });
      if (!sink) return true;
      try {
        await sink({ ...alert, code });
      } catch (err) {
        note("error", "the alert sink failed", { error: String(err?.message ?? err) });
      }
      return true;
    },
  };
}
