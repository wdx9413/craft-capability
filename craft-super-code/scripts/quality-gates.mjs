#!/usr/bin/env node
/** Standalone policy runner also vendored by install-quality-ci. Stop passes its verified snapshot. */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { isPlaceholder, nowIso, readJson, runShell, writeJson } from "./lib/quality.mjs";

const MODES = ["fast", "full", "docs"];
const USAGE = `quality-gates.mjs — run policy.checks.fast/full/docs
Usage: node scripts/quality-gates.mjs [--root DIR] [--policy FILE] [--mode fast|full|docs|all]
       [--timeout MS] [--report FILE] [--check] [--json] [--help]
--check explicitly runs the selected commands in manual/CI mode after review.
Exit codes: 0 pass, 1 failure, 2 usage/IO/policy error.`;

export function selectChecks(checks, mode) {
  if (mode !== "all" && !MODES.includes(mode)) throw new Error("--mode must be fast|full|docs|all");
  const commands = [];
  const skipped = [];
  for (const key of mode === "all" ? MODES : [mode]) {
    const list = Array.isArray(checks[key]) ? checks[key] : [];
    for (const [index, command] of list.entries()) {
      if (isPlaceholder(command)) skipped.push({ mode: key, index, command: String(command ?? "") });
      else commands.push({ id: `${key}:${index}`, mode: key, command });
    }
  }
  return { commands, skipped };
}

/** Only execute the already selected entries. Never re-read repository policy after approval. */
export function runQualityChecks({ root, mode, timeout, report, deadline = Infinity }, { commands, skipped }) {
  const results = commands.map((entry) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("quality gate timed out");
    return { ...entry, ...runShell(entry.command, { cwd: root, timeout: Math.min(timeout, remaining) }) };
  });
  const failed = results.filter((entry) => entry.exit_code !== 0).length;
  const result = {
    schema: "super-code.quality.v1", root, mode, generated_at: nowIso(), ok: failed === 0,
    summary: { total: results.length, passed: results.length - failed, failed, skipped: skipped.length },
    commands: results, skipped,
  };
  if (report) writeJson(path.resolve(report), result);
  return result;
}

export function formatQualityReport(report) {
  const lines = [`quality-gates: root=${report.root} mode=${report.mode}`];
  for (const entry of report.commands) {
    const status = entry.exit_code === 0 ? "PASS" : "FAIL";
    lines.push(`${status} ${entry.id} (${entry.duration_ms}ms) ${entry.command}`);
    if (entry.exit_code !== 0) {
      const combined = [entry.stdout, entry.stderr, entry.error].filter(Boolean).join("\n").trim();
      if (combined) lines.push(...combined.split(/\r?\n/u).slice(-12));
    }
  }
  for (const entry of report.skipped) lines.push(`SKIP ${entry.mode}:${entry.index} ${entry.command || "(empty)"}`);
  const { passed, total, failed, skipped } = report.summary;
  lines.push(`Summary: ${passed}/${total} passed, ${failed} failed, ${skipped} skipped — ${report.ok ? "PASS" : "FAIL"}`);
  return lines.join("\n");
}

function main() {
  const string = Object.freeze({ type: "string" });
  const { values } = parseArgs({ options: {
    root: string, policy: string, mode: string, timeout: string, report: string,
    check: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(USAGE);
  const root = path.resolve(values.root ?? process.cwd());
  const mode = values.mode ?? "all";
  const timeout = Number(values.timeout ?? 120000);
  if (!Number.isSafeInteger(timeout) || timeout < 1000) throw new Error("--timeout must be an integer >= 1000");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error("project root not found");
  const policy = readJson(values.policy ?? path.join(root, ".super-code", "policy.json"));
  if (!policy?.checks) throw new Error("no checks found in policy\nRun: node scripts/init-policy.mjs --dir . --detect");
  const selected = selectChecks(policy.checks, mode);
  if (!values.check && selected.commands.length) throw new Error("untrusted_configuration: review policy.checks and pass --check for a manual or CI run");
  const report = runQualityChecks({ root, mode, timeout, report: values.report }, selected);
  console.log(values.json ? JSON.stringify(report, null, 2) : formatQualityReport(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (path.basename(process.argv[1] || "") === "quality-gates.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    console.error(`quality-gates: ${error.message}\n${USAGE}`);
    process.exitCode = 2;
  }
}
