import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSmokeArgs } from "../scripts/smoke-real-logs.mjs";

test("smoke args use defaults", () => {
  const args = parseSmokeArgs([]);
  assert.equal(args.from, undefined);
  assert.equal(args.to, undefined);
  assert.equal(args.json, false);
  assert.equal(args.help, false);
});

test("smoke args accept from and to bounds", () => {
  const args = parseSmokeArgs(["--from", "2026-12-01T00:00:00Z", "--to", "2026-12-07T00:00:00Z"]);
  assert.equal(args.from, "2026-12-01T00:00:00Z");
  assert.equal(args.to, "2026-12-07T00:00:00Z");
});

test("smoke args accept --json and --help", () => {
  assert.equal(parseSmokeArgs(["--json"]).json, true);
  assert.equal(parseSmokeArgs(["--help"]).help, true);
  assert.equal(parseSmokeArgs(["-h"]).help, true);
});

test("smoke args reject an unknown flag", () => {
  assert.throws(() => parseSmokeArgs(["--nope"]), /unknown argument/);
});