import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatArchHotspots, scanArchHotspots } from "../arch-hotspots.ts";
import { runCraftCb } from "../cli.ts";

test("craft-cb hotspots identifies high-churn shallow modules and detects GLOSSARY/ADRs", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "craft-cb-hotspots-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));

  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "tester-local"], { cwd: repo });

  fs.writeFileSync(path.join(repo, "GLOSSARY.md"), "# Glossary\n", "utf8");
  fs.mkdirSync(path.join(repo, "docs", "adr"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "adr", "0001-init.md"), "# ADR 1\n", "utf8");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });

  const shallowFile = path.join(repo, "src", "wrappers.ts");
  for (let i = 1; i <= 3; i += 1) {
    fs.writeFileSync(
      shallowFile,
      [
        `export function a${i}() { return 1; }`,
        `export function b${i}() { return 2; }`,
        `export function c${i}() { return 3; }`,
        `export function d${i}() { return 4; }`,
        `export function e${i}() { return 5; }`,
      ].join("\n") + "\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", `iter ${i}`], { cwd: repo });
  }

  const report = scanArchHotspots(repo);
  assert.equal(report.hasGlossary, true);
  assert.equal(report.adrCount, 1);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0]!.file, "src/wrappers.ts");
  assert.equal(report.candidates[0]!.strength, "Strong");
  assert.match(formatArchHotspots(report), /\[Strong\] src\/wrappers\.ts/);

  const cli = runCraftCb(["hotspots", "--root", repo, "--json"], repo);
  assert.equal(cli.exitCode, 0);
  assert.equal(JSON.parse(cli.output).candidates[0].file, "src/wrappers.ts");
});
