import assert from "node:assert/strict";
import test from "node:test";
import { routeValueGateDecision } from "../domain-router.ts";
import { DEFAULT_FROZEN_FLOOR_RULES } from "../permission-boundary.ts";

const decision = (action: string) => ({ action, reasons: [], digest: "sha256:test" } as never);

test("domain router checks frozen floor before routing a value gate decision", () => {
  const frozen = { ...DEFAULT_FROZEN_FLOOR_RULES, guardrails: { read: [], write: ["/workspace/project"] } };
  const denied = routeValueGateDecision({
    decision: decision("store_as_fact"),
    scenarioDomain: "knowledge",
    writePath: "/workspace/other/note.md",
    frozen,
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.domain, null);
  assert.match(denied.reason, /frozen floor denied write/u);
});

test("domain router routes allowed decisions only to the matching scenario domain", () => {
  const frozen = { ...DEFAULT_FROZEN_FLOOR_RULES, guardrails: { read: [], write: ["/workspace/project"] } };
  const allowed = routeValueGateDecision({
    decision: decision("store_as_fact"),
    scenarioDomain: "knowledge",
    writePath: "/workspace/project/note.md",
    frozen,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.domain, "knowledge");

  const mismatch = routeValueGateDecision({
    decision: decision("store_as_fact"),
    scenarioDomain: "memory",
    writePath: "/workspace/project/note.md",
    frozen,
  });
  assert.equal(mismatch.allowed, false);
  assert.match(mismatch.reason, /scenario domain mismatch/u);
});
