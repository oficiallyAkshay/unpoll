#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createCommandSink } from "../alerts/index.mjs";
import { composeConfig, readConfigFile } from "../config/index.mjs";
import { EXIT_CODES, EXIT_MEANINGS } from "../contract/spec.mjs";
import { parseCommand } from "../delivery/index.mjs";
import { ALERT_COMMAND_ENV, CONFIG_ENV, DELIVER_COMMAND_ENV } from "../ports/env-names.mjs";
import { installShutdown, startUnpoll } from "../run/index.mjs";
import { codedError } from "../ports/coded-error.mjs";
import { formatChecks, runDoctor } from "./doctor.mjs";

const USAGE = `usage: unpoll <command> [options]

commands:
  run      keep the feeds alive and deliver each change
  doctor   check the settings, the sources, the command and the last health report

options:
  --config <file>            JSON settings file (or UNPOLL_CONFIG)
  --state-dir <dir>          where unpoll keeps its state
  --host <host>  --port <n>  where pushes are received
  --path <path>              URL path that receives pushes
  --poll-interval-ms <n>     time between polls of one source
  --max-attempts <n>         deliveries tried before an event is quarantined
  --deliver-command <cmd>    program that gets each event as one line of JSON on its
                             standard input (or UNPOLL_DELIVER_COMMAND); a JSON list
                             such as '["node","handler.mjs"]' gives it arguments
  --alert-command <cmd>      same, for alerts (or UNPOLL_ALERT_COMMAND)
  --help  --version

The token that trusts pushes is read from UNPOLL_TOKEN, never from a file.
exit codes: ${Object.entries(EXIT_CODES).map(([name, code]) => `${code} ${EXIT_MEANINGS[name]}`).join(", ")}
`;

const OPTIONS = {
  config: { type: "string" },
  "state-dir": { type: "string" },
  host: { type: "string" },
  port: { type: "string" },
  path: { type: "string" },
  "poll-interval-ms": { type: "string" },
  "max-attempts": { type: "string" },
  "deliver-command": { type: "string" },
  "alert-command": { type: "string" },
  help: { type: "boolean" },
  version: { type: "boolean" },
};

const CODE_BY_ERROR = {
  usage: EXIT_CODES.usage,
  config: EXIT_CODES.config,
  auth: EXIT_CODES.auth,
  locked: EXIT_CODES.locked,
  unhealthy: EXIT_CODES.unhealthy,
};

// The exit code an error stands for. Anything unnamed is a plain failure.
export const exitCodeFor = (err) => CODE_BY_ERROR[err?.code] ?? EXIT_CODES.failure;

// A run refused with one of these needs a person, and ends before the run has an
// alert path of its own. The messages are fixed: an error's own text may quote
// the settings.
const REFUSED_START = {
  config: "the settings are not valid, so unpoll did not start",
  locked: "another unpoll holds the lock, so this one did not start",
};

const HELP_HINT = "see 'unpoll --help'";

// One line in unpoll's words for a fault of the option parser, never its own text.
function parseFault(err) {
  const option = /'(--?[^']+?)'/.exec(err.message)?.[1];
  if (err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") return `unknown option ${option ?? ""}; ${HELP_HINT}`.replace("  ", " ");
  if (err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") return `option ${option ?? ""} needs a value; ${HELP_HINT}`.replace("  ", " ");
  return `the command line could not be read; ${HELP_HINT}`;
}

const number = (text) => (text === undefined ? undefined : Number(text));

async function settingsFrom(values, env) {
  const configPath = values.config ?? env[CONFIG_ENV];
  const file = configPath ? await readConfigFile(configPath) : {};
  const config = composeConfig({
    file,
    env,
    flags: {
      stateDir: values["state-dir"],
      host: values.host,
      port: number(values.port),
      path: values.path,
      pollIntervalMs: number(values["poll-interval-ms"]),
      maxAttempts: number(values["max-attempts"]),
    },
  });
  return { config, baseDir: configPath ? dirname(resolve(configPath)) : process.cwd() };
}

function commandFrom(text, what) {
  if (text === undefined || text === "") return undefined;
  try {
    return parseCommand(text);
  } catch (err) {
    throw codedError("usage", `${what}: ${err.message}`);
  }
}

// Run the command line and resolve with the exit code. Everything it touches
// comes in as an argument, so a test can run it without a terminal.
export async function main(
  argv,
  { env = process.env, stdout = process.stdout, stderr = process.stderr, proc = process, deps = {}, forceAfterMs } = {},
) {
  const say = (text) => stdout.write(`${text}\n`);
  const log = (entry) => stderr.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
  // Set once the command line asks for a run, for the alert of a refused start.
  let runAlert;
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    } catch (err) {
      throw codedError("usage", parseFault(err));
    }
    const { values, positionals } = parsed;
    if (values.version) {
      say(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version);
      return EXIT_CODES.ok;
    }
    if (values.help || positionals[0] === "help") {
      say(USAGE.trimEnd());
      return EXIT_CODES.ok;
    }
    const [name, ...extra] = positionals;
    if (name !== "run" && name !== "doctor") throw codedError("usage", name ? `unknown command ${name}; ${HELP_HINT}` : `no command given (run or doctor); ${HELP_HINT}`);
    if (extra.length) throw codedError("usage", `unexpected argument ${extra[0]}; ${HELP_HINT}`);

    const command = commandFrom(values["deliver-command"] ?? env[DELIVER_COMMAND_ENV], "deliver command");
    const alertCommand = commandFrom(values["alert-command"] ?? env[ALERT_COMMAND_ENV], "alert command");
    const token = env.UNPOLL_TOKEN || undefined;
    if (name === "run") runAlert = alertCommand;

    if (name === "doctor") {
      let config;
      let baseDir;
      try {
        ({ config, baseDir } = await settingsFrom(values, env));
      } catch (err) {
        say(`FAIL config: ${err.message}`);
        return exitCodeFor(err);
      }
      const { checks, code } = await runDoctor({ config, command, alertCommand, token, env, baseDir });
      say(formatChecks(checks));
      return code;
    }

    if (!command) throw codedError("usage", "run needs --deliver-command or UNPOLL_DELIVER_COMMAND");
    const { config, baseDir } = await settingsFrom(values, env);
    const unpoll = await (deps.startUnpoll ?? startUnpoll)({ config, command, alertCommand, token, baseDir, log });
    const shutdown = installShutdown({ stop: () => unpoll.stop(), proc, forceAfterMs });
    log({ level: "info", message: "unpoll is running", fields: { port: unpoll.port } });
    const { code, reason } = await unpoll.exited;
    shutdown.dispose();
    if (code !== EXIT_CODES.ok) log({ level: "error", message: "unpoll stopped", fields: { code, reason } });
    return code;
  } catch (err) {
    stderr.write(`unpoll: ${err.message}\n`);
    if (runAlert && Object.hasOwn(REFUSED_START, err.code)) {
      const sink = createCommandSink({
        argv: runAlert,
        onFailure: (reason) => log({ level: "error", message: "the alert command failed", fields: { reason } }),
      });
      await sink({ code: err.code, message: REFUSED_START[err.code] });
    }
    return exitCodeFor(err);
  }
}

// Run only when started as a program, not when imported.
const here = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(here)) {
  // Not a top-level await: a source that imports "unpoll" waits on this module
  // (the entry re-exports it), so this module must finish loading first.
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
