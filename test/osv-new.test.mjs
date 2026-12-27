import test from "node:test";
import assert from "node:assert/strict";
import { holes, newHoles } from "../.github/scripts/osv-new.mjs";

const report = (...entries) => ({
  results: [{ packages: entries.map(([name, version, ...ids]) => ({ package: { name, version, ecosystem: "npm" }, vulnerabilities: ids.map((id) => ({ id })) })) }],
});

test("holes lists each package, version and advisory once", () => {
  const out = holes(report(["left-pad", "1.0.0", "ADV-1", "ADV-2"], ["right-pad", "2.0.0", "ADV-1"]));
  assert.deepEqual([...out].sort(), ["left-pad@1.0.0 ADV-1", "left-pad@1.0.0 ADV-2", "right-pad@2.0.0 ADV-1"]);
});

test("a hole already in the base report is not new", () => {
  const base = report(["left-pad", "1.0.0", "ADV-1"]);
  const head = report(["left-pad", "1.0.0", "ADV-1"], ["right-pad", "2.0.0", "ADV-9"]);
  assert.deepEqual(newHoles(head, base), ["right-pad@2.0.0 ADV-9"]);
});

test("a report with no results has no holes", () => {
  assert.deepEqual(newHoles({}, {}), []);
});
