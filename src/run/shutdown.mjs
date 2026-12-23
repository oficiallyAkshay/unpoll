const DEFAULT_FORCE_AFTER_MS = 15000;

// Stop cleanly on the first of the signals: call stop(signalName) once. A second
// signal, or a stop that takes longer than forceAfterMs, ends the process at
// once with exit code 1, so a stuck source cannot keep a service from stopping.
// dispose() removes the handlers.
export function installShutdown({
  stop,
  signals = ["SIGINT", "SIGTERM"],
  proc = process,
  exit = (code) => proc.exit(code),
  forceAfterMs = DEFAULT_FORCE_AFTER_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  if (typeof stop !== "function") throw new TypeError("stop must be a function");
  let signalled = false;
  let timer = null;

  const handlers = signals.map((name) => {
    const handler = () => {
      if (signalled) {
        exit(1);
        return;
      }
      signalled = true;
      timer = setTimer(() => exit(1), forceAfterMs);
      timer.unref?.();
      Promise.resolve(stop(name)).catch(() => exit(1));
    };
    proc.on(name, handler);
    return [name, handler];
  });

  return {
    dispose() {
      for (const [name, handler] of handlers) proc.off(name, handler);
      if (timer !== null) clearTimer(timer);
    },
  };
}
