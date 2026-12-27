import { DEFAULT_REPEAT_MS } from "../contract/spec.mjs";
import { systemClock } from "../ports/clock.mjs";

const DEFAULT_STUCK_AFTER_MS = 10 * 60 * 1000;
const DEFAULT_POLL_FAILURE_LIMIT = 3;

const RANK = { ok: 0, degraded: 1, unhealthy: 2 };

// Reads the pipeline status, decides ok, degraded or unhealthy, saves the
// report, and raises an alert each time the state changes. A fault that lasts is
// raised again once per DEFAULT_REPEAT_MS, so a lost alert comes back.
//   unhealthy: an instance stopped after a failed write of the state.
//   degraded: events in the quarantine, an event waiting longer than
//             stuckAfterMs, an instance whose last pollFailureLimit polls failed,
//             or a source that names a part it holds back (degraded()).
export function createHealth({
  getStatus,
  state,
  host,
  clock = systemClock,
  stuckAfterMs = DEFAULT_STUCK_AFTER_MS,
  pollFailureLimit = DEFAULT_POLL_FAILURE_LIMIT,
}) {
  if (typeof getStatus !== "function") throw new TypeError("createHealth needs getStatus");
  const polls = new Map();
  const notes = new Map();

  return {
    recordPoll(instance, ok, error) {
      const failures = ok ? 0 : (polls.get(instance)?.failures ?? 0) + 1;
      polls.set(instance, { failures, error: ok ? null : String(error ?? "poll failed") });
    },

    // A source that polls fine but holds a part back (one calendar that keeps
    // failing) names it: a list of plain reasons, empty when all is well.
    recordDegraded(instance, reasons) {
      if (Array.isArray(reasons) && reasons.length) notes.set(instance, reasons.map(String));
      else notes.delete(instance);
    },

    async tick() {
      const status = await getStatus();
      const now = clock.now();
      let level = "ok";
      const reasons = [];
      const flag = (to, text) => {
        if (RANK[to] > RANK[level]) level = to;
        reasons.push(text);
      };
      if (status.fatal.length) flag("unhealthy", `stopped after a failed write: ${status.fatal.join(", ")}`);
      if (status.quarantined) flag("degraded", `${status.quarantined} events in the quarantine`);
      if (status.oldestPendingAt !== null && now - status.oldestPendingAt > stuckAfterMs) {
        flag("degraded", `an event has been waiting for ${Math.round((now - status.oldestPendingAt) / 1000)} seconds`);
      }
      for (const [instance, { failures, error }] of polls) {
        if (failures >= pollFailureLimit) flag("degraded", `${instance}: the last ${failures} polls failed (${error})`);
      }
      for (const [instance, list] of notes) for (const reason of list) flag("degraded", `${instance}: ${reason}`);

      const report = { status: level, reasons, checkedAt: new Date(now).toISOString(), ...status };
      const last = await state.get("health", "status");
      // A report with no alertedAt gives NaN, which counts as due.
      const due =
        (last?.status ?? "ok") !== level || (level !== "ok" && !(now - Date.parse(last.alertedAt) < DEFAULT_REPEAT_MS));
      if (level !== "ok") report.alertedAt = due ? report.checkedAt : last.alertedAt;
      await state.put("health", "status", report);
      if (due) {
        const code = level === "ok" ? "recovered" : level;
        host?.alert?.({ code, message: reasons.join("; ") || "all clear" });
      }
      return report;
    },
  };
}
