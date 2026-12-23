// Port: time. now() is epoch milliseconds; sleep(ms) resolves after ms. A sleep
// whose signal aborts drops its timer and never resolves.
export const systemClock = Object.freeze({
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return;
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }),
});

// A wait in a loop that runs until a stop: it ends after ms on the clock (never,
// when ms is null), when the signal aborts, or when wake() is called. Once it
// ends it leaves nothing on the clock or the signal, so a loop that waits like
// this on every pass keeps its memory flat. The sleep gets a signal of its own,
// as a clock never takes back the listener it puts on the signal it is given.
export function pause(clock, ms, signal) {
  let wake = () => {};
  const done = new Promise((resolve) => {
    wake = resolve;
  });
  if (signal?.aborted) {
    wake();
    return { done, wake };
  }
  const own = new AbortController();
  signal?.addEventListener("abort", wake, { once: true });
  if (ms !== null) clock.sleep(ms, own.signal).then(wake);
  done.then(() => {
    own.abort();
    signal?.removeEventListener("abort", wake);
  });
  return { done, wake };
}
