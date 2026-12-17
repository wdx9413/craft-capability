import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAllCliPlugins } from "./build-cli-plugins.mjs";

test("shipped Super Code hook generates a usable handoff outside the source tree", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-package-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugins = path.join(root, "plugins");
  buildAllCliPlugins(plugins);
  for (const name of fs.readdirSync(plugins)) {
    const manifest = host => JSON.parse(fs.readFileSync(path.join(plugins, name, "." + host + "-plugin/plugin.json"), "utf8"));
    const codex = manifest("codex");
    const claude = manifest("claude");
    assert.equal(claude.version, codex.version);
    assert.equal(manifest("antigravity").version, codex.version);
    assert.equal(claude.cli, undefined);
    assert.ok(Array.isArray(codex.cli));
    for (const command of codex.cli) assert.ok(fs.existsSync(path.join(plugins, name, command.path)));
  }
  const dir = path.join(plugins, "craft-super-code");
  const output = execFileSync(process.execPath, [path.join(dir, "bin/pre-compact.mjs")], {
    cwd: root, input: JSON.stringify({ cwd: root }), encoding: "utf8",
  });
  assert.match(JSON.parse(output).hookSpecificOutput?.additionalContext ?? "", /handoff.md/);
  const index = JSON.parse(fs.readFileSync(path.join(root, ".super-code/handoff-index.json"), "utf8"));
  assert.equal(index.reason, "compact");
  assert.match(fs.readFileSync(path.join(root, index.path), "utf8"), /Context snapshot/);
  const skill = fs.readFileSync(path.join(dir, "skills/craft-super-code/SKILL.md"), "utf8");
  assert.match(skill, /user-specified branch/);
  assert.match(skill, /Git worktree/);
  assert.match(skill, /default to manual/);
  assert.match(skill, /WAIT_ACCEPTANCE/);
  const linked = path.join(root, "linked-plugin");
  fs.symlinkSync(dir, linked, "junction");
  for (const command of ["craft-review", "craft-verify"]) {
    const help = execFileSync(process.execPath, [path.join(linked, "bin", command + ".mjs"), "--help"], { encoding: "utf8" });
    assert.match(help, /Usage:/);
  }
  const classify = path.join(linked, "bin/craft-classify.mjs");
  const plan = (...args) => spawnSync(process.execPath, [classify, "--gate", "plan", "--json", ...args], { cwd: root, encoding: "utf8" });
  const manual = plan();
  assert.equal(manual.status, 1);
  assert.equal(JSON.parse(manual.stdout).action, "WAIT_PLAN");
  const auto = plan("--mode", "auto");
  assert.equal(auto.status, 0);
  assert.equal(JSON.parse(auto.stdout).action, "IMPLEMENT");
});
