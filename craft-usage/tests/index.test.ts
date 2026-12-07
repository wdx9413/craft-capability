import assert from "node:assert/strict";
import { test } from "node:test";
import * as usage from "../index.ts";
import "../types.ts";

test("the public entry re-exports the usage API", () => {
  assert.equal(typeof usage.buildUsageReport, "function");
  assert.equal(typeof usage.recordsFromLogs, "function");
  assert.equal(typeof usage.readHostLogs, "function");
  assert.equal(typeof usage.aggregateOverview, "function");
  assert.equal(usage.USAGE_REPORT_SCHEMA, "craft.usage-host.v1");
});
