// The one list of the UNPOLL_* names unpoll defines. The settings read their
// names from SETTING_ENV; the deliver and alert commands get exactly these
// names (plus the three below) from unpoll's environment, never the push token
// and never a source's sign-in names.
export const SETTING_ENV = Object.freeze({
  stateDir: "UNPOLL_STATE_DIR",
  host: "UNPOLL_HOST",
  port: "UNPOLL_PORT",
  path: "UNPOLL_PATH",
  bodyLimitBytes: "UNPOLL_BODY_LIMIT_BYTES",
  pollIntervalMs: "UNPOLL_POLL_INTERVAL_MS",
  jitter: "UNPOLL_JITTER",
  maxAttempts: "UNPOLL_MAX_ATTEMPTS",
  senderLimit: "UNPOLL_SENDER_LIMIT",
  senderWindowMs: "UNPOLL_SENDER_WINDOW_MS",
  backoff: null,
  sources: null,
});

export const CONFIG_ENV = "UNPOLL_CONFIG";
export const DELIVER_COMMAND_ENV = "UNPOLL_DELIVER_COMMAND";
export const ALERT_COMMAND_ENV = "UNPOLL_ALERT_COMMAND";

// The settings' names and the three that name the settings file and the commands.
export const SETTING_ENV_NAMES = Object.freeze([
  ...Object.values(SETTING_ENV).filter(Boolean),
  CONFIG_ENV,
  DELIVER_COMMAND_ENV,
  ALERT_COMMAND_ENV,
]);
