import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { decidePermission, decideFrozenFloorWrite, decideFrozenFloorBudgetChange, rejectsCredentials, serializePermissionModel, DEFAULT_PERMISSION_MODEL, DEFAULT_FROZEN_FLOOR_RULES } from "../permission-boundary.ts";

test("default permission model is bounded and local-only", () => {
  assert.equal(DEFAULT_PERMISSION_MODEL.host, "codex");
  assert.equal(DEFAULT_PERMISSION_MODEL.local_only, true);
  assert.equal(DEFAULT_PERMISSION_MODEL.no_credentials, true);
  assert.equal(DEFAULT_PERMISSION_MODEL.default_effect, "deny");
  assert.ok(DEFAULT_PERMISSION_MODEL.rules.length > 0);
});

test("workspace read is allowed", () => {
  const model = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "read-workspace", member: "all", effect: "allow" as const,
    path_prefix: "/workspace/project", reads: true }] };
  const decision = decidePermission(model, "codebase", "/workspace/project/src/example.ts", "read");
  assert.equal(decision.allowed, true);
  assert.ok(decision.rule_id);
  assert.equal(decidePermission(model, "codebase", "/workspace/project", "read").allowed, true, "the configured root itself is in scope");
});

test("workspace write is allowed", () => {
  const model = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "write-workspace", member: "all", effect: "allow" as const,
    path_prefix: "/workspace/project", writes: true }] };
  const decision = decidePermission(model, "all", "/workspace/project/src/example.ts", "write");
  assert.equal(decision.allowed, true);
});

test("craft data root write is allowed", () => {
  const model = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "write-craft-data", member: "all", effect: "allow" as const,
    path_prefix: "/home/user/.craft_data", writes: true }] };
  const decision = decidePermission(model, "all", "/home/user/.craft_data/store.db", "write");
  assert.equal(decision.allowed, true);
});

test("codebase read-only does not permit write", () => {
  const decision = decidePermission(DEFAULT_PERMISSION_MODEL, "codebase", "/workspace/project/src/example.ts", "write");
  assert.equal(decision.allowed, false);
  assert.equal(decision.rule_id, "deny-codebase-write");
});

test("codebase read-only does not permit execute", () => {
  const decision = decidePermission(DEFAULT_PERMISSION_MODEL, "codebase", "/workspace/project/src/example.ts", "execute");
  assert.equal(decision.allowed, false);
  assert.equal(decision.rule_id, "deny-codebase-write");
});

test("remote write surface is denied", () => {
  const decision = decidePermission(DEFAULT_PERMISSION_MODEL, "all", "https://example.com/write", "write");
  assert.equal(decision.allowed, false);
  assert.equal(decision.rule_id, "deny-remote-surface");
});

test("local-only denies remote reads and path roots do not match siblings or traversal", () => {
  assert.equal(decidePermission(DEFAULT_PERMISSION_MODEL, "all", "https://example.com/read", "read").allowed, false);
  const model = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "workspace-write", member: "all", effect: "allow" as const,
    path_prefix: "/workspace/project", writes: true }] };
  assert.equal(decidePermission(model, "all", "/workspace/project-other/file", "write").allowed, false);
  assert.equal(decidePermission(model, "all", "/workspace/project/../secrets.txt", "write").allowed, false);
  assert.equal(decidePermission(model, "all", "/workspace", "write").allowed, false, "a parent directory is outside the configured root");
  assert.equal(decidePermission(model, "all", "relative/project/file", "write").allowed, false, "relative paths cannot receive filesystem grants");
});

test("path checks reject cross-drive Windows paths and accept an authorized file URL", () => {
  const model = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "workspace-read", member: "all", effect: "allow" as const,
    path_prefix: "C:\\workspace\\project", reads: true }] };
  assert.equal(decidePermission(model, "all", "D:\\secrets\\private.txt", "read").allowed, false);
  assert.equal(decidePermission(model, "all", "C:\\workspace\\project\\src\\main.ts", "read").allowed, true);
  assert.equal(decidePermission(model, "all", "/workspace/project/src/main.ts", "read").allowed, false);
  // `file:///workspace/...` is a UNC path on Windows, so use a native absolute
  // root when exercising file-URL normalization on that platform.
  const posixRoot = process.platform === "win32" ? "C:\\workspace\\project" : "/workspace/project";
  const posixTarget = process.platform === "win32" ? "C:\\workspace\\project\\src\\main.ts" : "/workspace/project/src/main.ts";
  const posixModel = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "workspace-read", member: "all", effect: "allow" as const,
    path_prefix: posixRoot, reads: true }] };
  assert.equal(decidePermission(posixModel, "all", pathToFileURL(posixTarget).href, "read").allowed, true);
  const fileRootModel = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "file-root-read", member: "all", effect: "allow" as const,
    path_prefix: pathToFileURL(posixRoot).href, reads: true }] };
  assert.equal(decidePermission(fileRootModel, "all", posixTarget, "read").allowed, true);
  const noLocalOnly = { ...DEFAULT_PERMISSION_MODEL, local_only: false, rules: [{ id: "unc-read", member: "all", effect: "allow" as const,
    path_prefix: "\\\\server\\share", reads: true }] };
  assert.equal(decidePermission(noLocalOnly, "all", "\\\\server\\share\\src\\main.ts", "read").allowed, true);
  const malformedFileUrl = { ...DEFAULT_PERMISSION_MODEL, local_only: false, rules: [{ id: "file-read", member: "all", effect: "allow" as const,
    path_prefix: "/workspace/project", reads: true }] };
  assert.equal(decidePermission(malformedFileUrl, "all", "file://%invalid", "read").allowed, false);
  assert.equal(decidePermission(DEFAULT_PERMISSION_MODEL, "all", "//server/share/private.txt", "read").allowed, false);
  assert.equal(decidePermission(DEFAULT_PERMISSION_MODEL, "all", "\\\\server\\share\\private.txt", "read").allowed, false);
  const localOnlyAllowByDefault = { ...DEFAULT_PERMISSION_MODEL, default_effect: "allow" as const, rules: [] };
  assert.equal(decidePermission(localOnlyAllowByDefault, "all", "file://server/share/private.txt", "read").allowed, false,
    "file URLs that resolve to UNC shares are remote surfaces");
});

test("explicit remote policy still uses default deny and explicit rules use default reasons", () => {
  const remoteAllowedModel = { ...DEFAULT_PERMISSION_MODEL, local_only: false, default_effect: "allow" as const, rules: [] };
  assert.deepEqual(decidePermission(remoteAllowedModel, "all", "https://example.com/read", "read"),
    { allowed: true, rule_id: null, reason: "no matching rule" });
  const noReasonModel = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "no-reason", member: "all", effect: "allow" as const,
    path_prefix: "/workspace/project", writes: true }] };
  assert.deepEqual(decidePermission(noReasonModel, "all", "/workspace/project/a.ts", "write"),
    { allowed: true, rule_id: "no-reason", reason: "allowed by rule" });
  const operationMismatch = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "write-only", member: "all", effect: "allow" as const,
    path_prefix: "/workspace/project", writes: true }] };
  assert.equal(decidePermission(operationMismatch, "all", "/workspace/project/a.ts", "read").allowed, false);
  const noDenyReason = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "deny", member: "all", effect: "deny" as const,
    path_prefix: "/workspace/project", writes: true }] };
  assert.deepEqual(decidePermission(noDenyReason, "all", "/workspace/project/a.ts", "write"),
    { allowed: false, rule_id: "deny", reason: "denied by rule" });
});

test("default model grants no path access without runtime-provided roots", () => {
  assert.equal(decidePermission(DEFAULT_PERMISSION_MODEL, "all", "/workspace/project/a.ts", "read").allowed, false);
  assert.equal(decidePermission(DEFAULT_PERMISSION_MODEL, "all", "/workspace/project/a.ts", "write").allowed, false);
});

test("a pathless allow rule does not grant access", () => {
  const model = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "unsafe", member: "all", effect: "allow" as const, writes: true }] };
  assert.equal(decidePermission(model, "all", "/workspace/project/a.ts", "write").allowed, false);
  const whitespaceRoot = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "empty-root", member: "all", effect: "allow" as const,
    path_prefix: " ", writes: true }] };
  assert.equal(decidePermission(whitespaceRoot, "all", "/workspace/project/a.ts", "write").allowed, false);
  const globalDeny = { ...DEFAULT_PERMISSION_MODEL, rules: [{ id: "global-deny", member: "all", effect: "deny" as const,
    path_prefix: " ", writes: true }] };
  assert.deepEqual(decidePermission(globalDeny, "all", "/workspace/project/a.ts", "write"),
    { allowed: false, rule_id: "global-deny", reason: "denied by rule" });
});

test("remote execute surface is denied", () => {
  const decision = decidePermission(DEFAULT_PERMISSION_MODEL, "all", "http://example.com/run", "execute");
  assert.equal(decision.allowed, false);
});

test("execute is denied by default surface", () => {
  const decision = decidePermission(DEFAULT_PERMISSION_MODEL, "all", "src/example.ts", "execute");
  assert.equal(decision.allowed, false);
  assert.equal(decision.rule_id, null);
});

test("unknown member execute falls back to default deny", () => {
  const decision = decidePermission(DEFAULT_PERMISSION_MODEL, "unknown", "src/example.ts", "execute");
  assert.equal(decision.allowed, false);
  assert.equal(decision.rule_id, null);
});

test("unknown member write falls back to default deny", () => {
  const decision = decidePermission(DEFAULT_PERMISSION_MODEL, "unknown", "src/example.ts", "write");
  assert.equal(decision.allowed, false);
  assert.equal(decision.rule_id, null);
});

test("rejectsCredentials catches secrets and tokens", () => {
  const secret = rejectsCredentials({ statement: "api_key = abcdefgh12345678" });
  assert.equal(secret.rejected, true);
  assert.ok(secret.reason);

  const token = rejectsCredentials({ text: "Authorization: Bearer xyz1234567890abcdef" });
  assert.equal(token.rejected, true);

  const clean = rejectsCredentials({ statement: "use pnpm for this project" });
  assert.equal(clean.rejected, false);
  assert.equal(clean.reason, null);

  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  assert.deepEqual(rejectsCredentials(cyclic), { rejected: true, reason: "payload cannot be safely serialized" });
});

test("serializePermissionModel produces bounded JSON", () => {
  const serialized = serializePermissionModel(DEFAULT_PERMISSION_MODEL);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.schema_version, "craft-context.permission.v1");
  assert.equal(parsed.local_only, true);
  assert.equal(parsed.no_credentials, true);
  assert.equal(parsed.default_effect, "deny");
  assert.equal(typeof parsed.rule_count, "number");
});

test("frozen floor denies writes outside the explicit allowlist with an audit trace", () => {
  const rules = { ...DEFAULT_FROZEN_FLOOR_RULES, guardrails: { read: [], write: ["/workspace/project"] } };
  const denied = decideFrozenFloorWrite(rules, "/workspace/other/file.md", "evolution-loop");
  assert.equal(denied.allowed, false);
  assert.equal(denied.rule_id, "deny-frozen-floor-write");
  assert.equal(denied.audit_trace?.operation, "frozen-floor.write");
  assert.equal(denied.audit_trace?.actor, "evolution-loop");

  const allowed = decideFrozenFloorWrite(rules, "/workspace/project/note.md", "evolution-loop");
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.audit_trace, null);
});

test("frozen floor rejects budget increases and malformed proposals but permits lowering", () => {
  const rules = { ...DEFAULT_FROZEN_FLOOR_RULES, budget: { maxTokensPerTurn: 1000, maxCostUsd: 2 } };
  const raised = decideFrozenFloorBudgetChange(rules, { maxTokensPerTurn: 1001 }, "evolution-loop");
  assert.equal(raised.allowed, false);
  assert.equal(raised.rule_id, "deny-frozen-floor-budget-increase");
  assert.equal(raised.audit_trace?.operation, "budget.update");

  const malformed = decideFrozenFloorBudgetChange(rules, { maxCostUsd: Number.NaN }, "evolution-loop");
  assert.equal(malformed.allowed, false);
  assert.equal(malformed.rule_id, "deny-frozen-floor-budget-change");

  const lowered = decideFrozenFloorBudgetChange(rules, { maxTokensPerTurn: 500, maxCostUsd: 1 }, "evolution-loop");
  assert.equal(lowered.allowed, true);
  assert.equal(lowered.audit_trace, null);
});
