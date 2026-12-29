#!/usr/bin/env node
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeTmpDir } from "./lib/runtime-paths.mjs";

const hook = fileURLToPath(new URL("../hooks/subagent-stop.mjs", import.meta.url));

test("subagent-stop 检测到缺失 handoff 的 running 任务并在 strict 模式拦截（不再因缺 import fail-open）", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-subagent-stop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(project, { recursive: true });
  const env = { ...process.env, CRAFT_DATA_DIR: dataDir };
  delete env.SC_ORCH_WORKSPACE;
  delete env.SC_SUBAGENT_STOP_STRICT;

  const orchDir = path.join(resolveRuntimeTmpDir(project, { dataDir }), "orchestration");
  fs.mkdirSync(orchDir, { recursive: true });
  fs.writeFileSync(path.join(orchDir, "state.json"), JSON.stringify({
    tasks: {
      T1: { status: "running", handoff: "" },
    },
  }));

  // Advisory mode returns continue + reason detailing missing handoff
  const advisory = spawnSync(process.execPath, [hook], {
    cwd: project,
    env,
    input: JSON.stringify({ hook_event_name: "SubagentStop", cwd: project }),
    encoding: "utf8",
  });
  assert.equal(advisory.status, 0, advisory.stderr);
  const advOut = JSON.parse(advisory.stdout);
  assert.equal(advOut.continue, true);
  assert.match(advOut.reason, /T1.*没有交接文件/);

  // Strict mode blocks until handoff exists
  const strict = spawnSync(process.execPath, [hook], {
    cwd: project,
    env: { ...env, SC_SUBAGENT_STOP_STRICT: "true" },
    input: JSON.stringify({ hook_event_name: "SubagentStop", cwd: project }),
    encoding: "utf8",
  });
  assert.equal(strict.status, 0, strict.stderr);
  const strictOut = JSON.parse(strict.stdout);
  assert.equal(strictOut.decision, "block");
  assert.match(strictOut.reason, /T1.*没有交接文件/);

  // Creating the declared handoff file allows SubagentStop
  const handoffPath = path.join(orchDir, "handoffs", "T1.md");
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  fs.writeFileSync(handoffPath, "# Handoff T1\n");
  fs.writeFileSync(path.join(orchDir, "state.json"), JSON.stringify({
    tasks: {
      T1: { status: "running", handoff: "handoffs/T1.md" },
    },
  }));
  const ok = spawnSync(process.execPath, [hook], {
    cwd: project,
    env: { ...env, SC_SUBAGENT_STOP_STRICT: "true" },
    input: JSON.stringify({ hook_event_name: "SubagentStop", cwd: project }),
    encoding: "utf8",
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { continue: true });
});
