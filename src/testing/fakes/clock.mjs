// A clock that moves only when advance() is called. Sleepers wake in due order.
export function createFakeClock(startMs = Date.UTC(2026, 0, 1)) {
  let current = startMs;
  let sleepers = [];
  let count = 0;
  return {
    now: () => current,
    // A sleep whose signal aborts is dropped and never resolves.
    sleep(ms, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) return;
        const sleeper = { due: current + ms, order: count++, resolve };
        sleepers.push(sleeper);
        signal?.addEventListener("abort", () => (sleepers = sleepers.filter((s) => s !== sleeper)), { once: true });
      });
    },
    pending: () => sleepers.length,
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const next = sleepers
          .filter((s) => s.due <= target)
          .sort((a, b) => a.due - b.due || a.order - b.order)[0];
        if (!next) break;
        sleepers = sleepers.filter((s) => s !== next);
        current = next.due;
        next.resolve();
        // Let the woken code run, and maybe sleep again, before the next wake.
        await new Promise((resolve) => setImmediate(resolve));
      }
      current = target;
    },
  };
}
