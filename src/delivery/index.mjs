import { describeIssues, validateReply } from "../contract/validate.mjs";
import { describeFailure, runCommand } from "./command.mjs";

export { describeFailure, runCommand } from "./command.mjs";

// Parse the argv of a command given as text: a JSON list of strings
// (["node", "handler.mjs"]) or the path of one program. No shell is used, so
// nothing in the text is split, expanded or run by a shell.
export function parseCommand(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "") throw new TypeError("the command is empty");
  if (!trimmed.startsWith("[")) return [trimmed];
  let argv;
  try {
    argv = JSON.parse(trimmed);
  } catch {
    throw new TypeError("the command looks like a list but is not valid JSON");
  }
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((x) => typeof x === "string" && x !== "")) {
    throw new TypeError("the command must be a non-empty list of non-empty strings");
  }
  return argv;
}

// What a command that exited with code 0 says about the event. Nothing on its
// output, or output that is not a reply, means delivered. Output that is JSON
// holding a status is a reply, and must keep the contract.
function replyFromOutput(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { status: "delivered" };
  }
  if (parsed === null || typeof parsed !== "object" || !("status" in parsed)) return { status: "delivered" };
  const verdict = validateReply(parsed);
  if (verdict.ok) return parsed;
  const text = describeIssues(verdict.issues);
  return { status: "retry", reason: `the command's reply broke the contract: ${text}` };
}

// The consumer's side of delivery. Give a deliver function, or a command. The
// result is deliver(event), which resolves with a reply of the contract.
//
// A command gets one line of JSON on its standard input: the event, then a
// newline. Exit code 0 is delivered (or the reply printed on its output); any
// other exit, a start failure or a timeout is a retry. unpoll only hands over
// the event: it never calls the source that produced it.
export function createDelivery({ deliver, command, timeoutMs, spawn, env } = {}) {
  if ((deliver === undefined) === (command === undefined)) {
    throw new TypeError("give either deliver or command, not both and not neither");
  }
  if (deliver !== undefined) {
    if (typeof deliver !== "function") throw new TypeError("deliver must be a function");
    return async (event) => deliver(event);
  }
  const argv = typeof command === "string" ? parseCommand(command) : command;
  if (!Array.isArray(argv) || argv.length === 0) throw new TypeError("command must be a non-empty list");
  return async (event) => {
    const run = await runCommand({ argv, input: `${JSON.stringify(event)}\n`, timeoutMs, spawn, env });
    if (run.code === 0) return replyFromOutput(run.stdout);
    return { status: "retry", reason: describeFailure(run) };
  };
}
