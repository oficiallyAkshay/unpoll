import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;
const ADAPTER_CALL = /(?<!JSON)\.(poll|toEvent|parse|toInputs)\s*\(/;
// Parts that talk to a source or load one. Delivery and alerts only ever see events.
const SOURCE_SIDE = ["poll", "snapshot", "auth", "config"];

// files: { "src/a/b.mjs": text }. Returns the rules each file breaks.
// Core parts hold the rules; they never reach out to the shell, config, alerts, cli or run.
const CORE = ["state", "lock", "pipeline", "poll", "health", "snapshot", "ports"];
const OUTER = ["shell", "config", "alerts", "cli", "run"];

export function findViolations(files) {
  const found = [];
  for (const [file, source] of Object.entries(files)) {
    const area = file.split("/")[1];
    const add = (rule, detail) => found.push({ file, rule, detail });
    for (const [, spec] of source.matchAll(IMPORT)) {
      if (!spec.startsWith("node:") && !spec.startsWith(".")) add("no-packages", spec);
      if (!spec.startsWith(".")) continue;
      const target = posix.join(posix.dirname(file), spec);
      const targetArea = target.split("/")[1];
      if (area !== "testing" && targetArea === "testing") add("no-testing-in-production", spec);
      if (area === "contract" && targetArea !== "contract") add("contract-stands-alone", spec);
      if (CORE.includes(area) && OUTER.includes(targetArea)) add("core-stays-inside", spec);
      if ((area === "delivery" || area === "alerts") && SOURCE_SIDE.includes(targetArea)) add("no-source-side-import", spec);
    }
    if ((area === "delivery" || area === "alerts") && ADAPTER_CALL.test(source)) add("no-adapter-call", "calls a source method");
  }
  return found;
}

async function readTree() {
  const files = {};
  for (const name of await readdir(`${ROOT}src`, { recursive: true })) {
    if (name.endsWith(".mjs")) files[`src/${name}`] = await readFile(`${ROOT}src/${name}`, "utf8");
  }
  return files;
}

test("the source tree keeps the boundaries", async () => {
  const files = await readTree();
  assert.ok(Object.keys(files).length > 20, "the tree was read");
  assert.deepEqual(findViolations(files), []);
});

test("a planted violation is found, one rule at a time", () => {
  const planted = {
    "src/delivery/bad.mjs": 'import { createPoller } from "../poll/index.mjs";\nexport const go = (source) => source.poll();\n',
    "src/alerts/bad.mjs": 'import { loadSource } from "../config/index.mjs";\n',
    "src/run/bad.mjs": 'import { makeEvent } from "../testing/index.mjs";\nimport pg from "pg";\n',
    "src/state/bad.mjs": 'import { codedError } from "../shell/read-body.mjs";\n',
    "src/contract/bad.mjs": 'import { openState } from "../state/index.mjs";\n',
  };
  const rules = findViolations(planted).map((v) => `${v.file} ${v.rule}`);
  assert.deepEqual(rules.sort(), [
    "src/alerts/bad.mjs no-source-side-import",
    "src/contract/bad.mjs contract-stands-alone",
    "src/delivery/bad.mjs no-adapter-call",
    "src/delivery/bad.mjs no-source-side-import",
    "src/run/bad.mjs no-packages",
    "src/run/bad.mjs no-testing-in-production",
    "src/state/bad.mjs core-stays-inside",
  ]);
});

test("clean files are not flagged", () => {
  const clean = {
    "src/delivery/ok.mjs": 'import { validateReply } from "../contract/validate.mjs";\nimport { spawn } from "node:child_process";\n',
    "src/testing/kit/ok.mjs": 'import { createPoller } from "../../poll/index.mjs";\n',
  };
  assert.deepEqual(findViolations(clean), []);
});
