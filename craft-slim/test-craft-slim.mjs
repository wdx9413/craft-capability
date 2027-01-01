import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { resolveProjectAnchor } from "../shared/project-anchor.mjs";
import { checkSlimGitIgnore, compressOutput, detectKind, main as slimMain, parseSlimArgs, pruneSlimLogs, runWrappedCommand, stripAnsi } from "./slim.mjs";
import { analyzeSlimCommand, decideSlimHook, detectCommandHint, isSensitiveCommand, processRawSlimHook, runSlimHookCli } from "./hook.mjs";

test("craft-slim detects output kinds, passes small output untouched, and dehydrates diff/status/grep/list/json/log losslessly", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-"));
  try {
    assert.equal(stripAnsi("\x1b[31mERR\x1b[0m"), "ERR");
    assert.equal(stripAnsi(null), "");
    assert.equal(detectKind("diff", "plain"), "diff");
    assert.equal(detectKind("auto", "   "), "log");
    assert.equal(detectKind("auto", "@@ -1,2 +1,2 @@\n+x"), "diff");
    assert.equal(detectKind("auto", "{broken json"), "log");
    assert.equal(detectKind("auto", '{"a":1}'), "json");

    // Small output passes through untouched (default options)
    const small = compressOutput("ok\n");
    assert.equal(small.compressed, false);
    assert.equal(small.text, "ok\n");
    assert.equal(small.rawPath, null);

    // 1) Diff compression with file stats & saved raw log
    const diffLines = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,30 @@",
      ...Array.from({ length: 25 }, (_, i) => `+const a${i} = ${i};`),
      ...Array.from({ length: 10 }, (_, i) => `-const old${i} = ${i};`),
      "diff --git no-b-prefix",
      "+orphan add",
      "-orphan del",
    ].join("\n");
    const diffRes = compressOutput(diffLines, { root, maxLines: 12, env: { CRAFT_TRACE: "off" } });
    assert.equal(diffRes.compressed, true);
    assert.equal(diffRes.kind, "diff");
    assert.match(diffRes.text, /diff summary/);
    assert.match(diffRes.text, /src\/a\.ts \(\+25\/-10\)/);
    assert.ok(diffRes.rawPath && fs.existsSync(path.resolve(root, diffRes.rawPath)));

    // Diff without `diff --git` header (hunk-only diff)
    const hunkOnly = ["@@ -1,1 +1,15 @@", ...Array.from({ length: 15 }, (_, i) => `+line ${i}`), "-old"].join("\n");
    const hunkRes = compressOutput(hunkOnly, { root, maxLines: 10, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(hunkRes.kind, "diff");

    // 2) Status compression (including equal-count top dirs for localeCompare tie-break)
    const statusLines = [
      ...Array.from({ length: 10 }, (_, i) => ` M src/file${i}.ts`),
      ...Array.from({ length: 10 }, (_, i) => ` M app/file${i}.ts`),
      ...Array.from({ length: 5 }, (_, i) => `?? README${i}.md`),
    ].join("\n");
    const statusRes = compressOutput(statusLines, { root, maxLines: 10, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(statusRes.kind, "status");
    assert.equal(statusRes.rawPath, null);
    assert.match(statusRes.text, /25 total; dirs:/);

    // 3) Grep compression (grouping per file + >3 hits truncation + extra line shown & truncated)
    const grepLines = [
      "banner line",
      ...Array.from({ length: 6 }, (_, i) => `src/a.ts:${i + 1}:match line ${i}`),
      ...Array.from({ length: 20 }, (_, i) => `src/f${i}.ts:10:hit ${i}`),
      "",
    ].join("\n");
    const grepRes = compressOutput(grepLines, { root, maxLines: 12, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(grepRes.kind, "grep");
    assert.match(grepRes.text, /\+3 more/);
    assert.match(grepRes.text, /grep summary:/);
    const grepWithBanner = compressOutput(
      ["banner line", ...Array.from({ length: 5 }, (_, i) => `src/a.ts:${i + 1}:${"x".repeat(100)}`)].join("\n"),
      { root, maxLines: 30, maxChars: 420, saveRaw: false, env: { CRAFT_TRACE: "off" } },
    );
    assert.match(grepWithBanner.text, /banner line/);

    // 4) File list compression
    const listLines = Array.from({ length: 30 }, (_, i) => `pkg/mod${i % 3}/f${i}.ts`).join("\n");
    const listRes = compressOutput(listLines, { root, maxLines: 12, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(listRes.kind, "list");
    assert.match(listRes.text, /30 paths; dirs:/);

    // 5) JSON compression (large array, nested object, long string, >20 keys, maxLines cap)
    const bigObj = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
    const bigJson = JSON.stringify({
      longStr: "x".repeat(150),
      smallArr: [1, 2, null],
      deepArr: [[1, 2, 3]],
      bigArr: Array.from({ length: 12 }, (_, i) => ({ id: i, nested: { deep: [1, 2], obj: { a: 1 } } })),
      extra: bigObj,
    });
    const jsonRes = compressOutput(bigJson, { root, maxLines: 15, maxChars: 600, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(jsonRes.kind, "json");
    assert.match(jsonRes.text, /__arrayLength|omitted|truncated/);

    const shortJsonRes = compressOutput(JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => i) }, null, 2), {
      root, maxLines: 10, maxChars: 2000, saveRaw: false, env: { CRAFT_TRACE: "off" },
    });
    assert.equal(shortJsonRes.kind, "json");
    assert.equal(shortJsonRes.compressed, true);
    assert.match(shortJsonRes.text, /__arrayLength/);

    // Invalid JSON with forced --hint json falls back safely to log compression
    const badJsonHint = compressOutput(Array.from({ length: 25 }, (_, i) => `{"line": ${i}}`).join("\n"), {
      root, hint: "json", maxLines: 10, saveRaw: false, env: { CRAFT_TRACE: "off" },
    });
    assert.equal(badJsonHint.kind, "json");
    assert.equal(badJsonHint.compressed, true);

    // Net-negative compression (compressed+footer >= raw) returns raw untouched and does NOT write raw log
    const tinyJson = JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => i) }, null, 2);
    const tinyRes = compressOutput(tinyJson, { root, maxLines: 10, maxChars: 2000, saveRaw: true, env: { CRAFT_TRACE: "off" } });
    assert.equal(tinyRes.compressed, false);
    assert.equal(tinyRes.text, tinyJson);
    assert.equal(tinyRes.savedChars, 0);
    assert.equal(tinyRes.savedPct, 0);
    assert.equal(tinyRes.rawPath, null);

    // 6) Log compression (consecutive dedup, error + neighbors kept, head + tail kept, char truncation)
    const logLines = [
      "boot 1",
      "info tick", "info tick", "info tick",
      ...Array.from({ length: 30 }, (_, i) => `ok step ${i}`),
      "ERROR: database timeout at pool.ts:42",
      "after error detail",
      ...Array.from({ length: 30 }, (_, i) => `pass ${i} ${"detail ".repeat(8)}`),
    ].join("\n");
    const logRes = compressOutput(logLines, { root, maxLines: 20, maxChars: 420, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(logRes.kind, "log");
    assert.match(logRes.text, /info tick \(x3\)/);
    assert.match(logRes.text, /ERROR: database timeout/);
    assert.match(logRes.text, /truncated to 420 chars/);

    // Error on first and last line boundary in compressLog
    const edgeLog = ["ERROR: first line", ...Array.from({ length: 30 }, (_, i) => `ok ${i}`), "FAIL: last line"].join("\n");
    const edgeRes = compressOutput(edgeLog, { root, maxLines: 12, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.match(edgeRes.text, /ERROR: first line/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("craft-slim CLI args, wrapped command execution, stdin pipe, and direct entrypoint work cleanly", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-cli-"));
  try {
    const parsed = parseSlimArgs(["--hint", "log", "--max-lines", "20", "--max-chars", "1000", "--root", root, "--no-save", "--json", "--", "echo", "hi"]);
    assert.equal(parsed.hint, "log");
    assert.equal(parsed.maxLines, 20);
    assert.equal(parsed.saveRaw, false);
    assert.deepEqual(parsed.command, ["echo", "hi"]);
    assert.equal(parseSlimArgs(["--root"]).root, process.cwd());
    assert.throws(() => parseSlimArgs(["--hint"]), /invalid --hint/);
    assert.throws(() => parseSlimArgs(["--bogus"]), /unknown option/);

    const wrapped = runWrappedCommand(["cmd", "arg"], {}, () => ({ status: 0, stdout: "out", stderr: "err" }));
    assert.equal(wrapped.exitCode, 0);
    assert.equal(wrapped.result.text, "out\nerr");
    const wrappedFail = runWrappedCommand(["cmd"], { root, saveRaw: false }, () => ({ status: null, stdout: "", stderr: "boom" }));
    assert.equal(wrappedFail.exitCode, 1);
    assert.equal(wrappedFail.result.text, "boom");

    let out = "";
    let err = "";
    const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
    assert.equal(await slimMain(["--help"], io), 0);
    assert.match(out, /Usage: craft-slim/);
    assert.equal(await slimMain(["--bogus"], io), 2);
    assert.match(err, /unknown option/);

    out = "";
    const cmdCode = await slimMain(["--root", root, "--no-save", "--json", "--", "echo", "ok"], {
      ...io,
      execSyncFn: () => ({ status: 0, stdout: "ok", stderr: "" }),
    });
    assert.equal(cmdCode, 0);
    assert.equal(JSON.parse(out).compressed, false);

    out = "";
    assert.equal(await slimMain(["--root", root, "--no-save", "--", "echo", "ok"], {
      ...io,
      execSyncFn: () => ({ status: 0, stdout: "ok", stderr: "" }),
    }), 0);
    assert.equal(out.trim(), "ok");

    out = "";
    assert.equal(await slimMain(["--root", root, "--no-save"], { ...io, stdin: Readable.from(["hello\n"]) }), 0);
    assert.equal(out.trim(), "hello");

    out = "";
    assert.equal(await slimMain(["--root", root, "--no-save", "--json"], { ...io, stdin: Readable.from(["hello\n"]) }), 0);
    assert.equal(JSON.parse(out).text, "hello\n");

    const realRun = runWrappedCommand([process.execPath, "-e", "process.stdout.write('real-ok')"], { root, saveRaw: false });
    assert.equal(realRun.exitCode, 0);
    assert.equal(realRun.result.text, "real-ok");

    const direct = spawnSync(process.execPath, [path.join(import.meta.dirname, "slim.mjs"), "--help"], { encoding: "utf8" });
    assert.equal(direct.status, 0);
    assert.match(direct.stdout, /Usage: craft-slim/);
    const directPipe = spawnSync(process.execPath, [path.join(import.meta.dirname, "slim.mjs"), "--no-save"], { input: "piped\n", encoding: "utf8" });
    assert.equal(directPipe.status, 0);
    assert.equal(directPipe.stdout.trim(), "piped");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("craft-slim-hook safely wraps allowlisted read-only/check commands on Antigravity & Claude and skips unsafe shell syntax", async () => {
  assert.equal(detectCommandHint(""), null);
  assert.equal(detectCommandHint("git diff | head"), null);
  assert.equal(detectCommandHint("node bin/craft-slim.mjs -- git diff"), null);
  assert.equal(detectCommandHint("git commit -m hi"), null);
  assert.equal(detectCommandHint("git diff HEAD"), "diff");
  assert.equal(detectCommandHint("git status -s"), "status");
  assert.equal(detectCommandHint("git log -n 20"), "log");
  assert.equal(detectCommandHint("rg foo src/"), "grep");
  assert.equal(detectCommandHint("find src -type f"), "list");
  assert.equal(detectCommandHint("pytest tests/"), "log");
  assert.equal(detectCommandHint("npm run test"), "log");

  // Off switch
  assert.deepEqual(decideSlimHook({ toolCall: { args: { CommandLine: "git diff" } } }, { env: { CRAFT_SLIM: "off" } }), {});
  // Non-allowlisted command
  assert.deepEqual(decideSlimHook({ toolCall: { args: { CommandLine: "rm -rf /tmp/x" } } }), {});

  // Antigravity overwrite
  const ag = decideSlimHook({ toolCall: { args: { CommandLine: "git diff HEAD" } } }, { slimBin: "/bin/craft-slim.mjs" });
  assert.equal(ag.decision, undefined);
  assert.equal(ag.overwrite.CommandLine, 'node "/bin/craft-slim.mjs" --hint diff --no-save -- git diff HEAD');

  // Claude updatedInput + Codex exec_command `cmd` field + default resolveSlimBin
  const cl = decideSlimHook({ tool_input: { command: "rg foo src/", timeout: 5000 } });
  assert.equal(cl.hookSpecificOutput.permissionDecision, undefined);
  assert.equal("permissionDecision" in cl.hookSpecificOutput, false);
  assert.ok(!JSON.stringify(cl).includes('"permissionDecision"'));
  assert.match(cl.hookSpecificOutput.updatedInput.command, /slim\.mjs" --hint grep --no-save -- rg foo src\//);
  assert.equal(cl.hookSpecificOutput.updatedInput.timeout, 5000);
  const cx = decideSlimHook({ tool_input: { cmd: "git diff HEAD" } }, { slimBin: "/bin/craft-slim.mjs" });
  assert.equal(cx.hookSpecificOutput.permissionDecision, undefined);
  assert.equal("permissionDecision" in cx.hookSpecificOutput, false);
  assert.equal(cx.hookSpecificOutput.updatedInput.cmd, 'node "/bin/craft-slim.mjs" --hint diff --no-save -- git diff HEAD');

  // Raw parser & CLI wrapper
  assert.deepEqual(processRawSlimHook(""), {});
  assert.deepEqual(processRawSlimHook("{bad"), {});
  let ttyOut = "";
  await runSlimHookCli({ stdin: { isTTY: true }, stdout: { write: (s) => { ttyOut += s; } } });
  assert.equal(ttyOut, "{}\n");
  let pipeOut = "";
  await runSlimHookCli({
    host: "antigravity",
    stdin: Readable.from([JSON.stringify({ toolCall: { args: { CommandLine: "git status" } } })]),
    stdout: { write: (s) => { pipeOut += s; } },
  });
  assert.equal(JSON.parse(pipeOut).decision, undefined);

  // Sibling craft-slim.mjs resolution branch
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-bin-"));
  try {
    fs.writeFileSync(path.join(fakeDir, "craft-slim.mjs"), "", "utf8");
    const bundled = decideSlimHook({ toolCall: { args: { CommandLine: "git log -n 5" } } }, { baseDir: fakeDir });
    assert.match(bundled.overwrite.CommandLine, /craft-slim\.mjs" --hint log --no-save -- git log -n 5/);
  } finally {
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }

  const directHook = spawnSync(process.execPath, [path.join(import.meta.dirname, "hook.mjs"), "--host", "antigravity"], {
    input: JSON.stringify({ toolCall: { args: { CommandLine: "echo hi" } } }),
    encoding: "utf8",
  });
  assert.equal(directHook.status, 0);
  assert.equal(directHook.stdout.trim(), "{}");
  const directHookNoHost = spawnSync(process.execPath, [path.join(import.meta.dirname, "hook.mjs")], {
    input: JSON.stringify({ tool_input: { command: "echo hi" } }),
    encoding: "utf8",
  });
  assert.equal(directHookNoHost.status, 0);
  assert.equal(directHookNoHost.stdout.trim(), "{}");
});

test("craft-slim compressDiff outputs full summary first and distributes budget fairly across files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-diff-"));
  try {
    const multiDiff = [
      "diff --git a/src/giant.ts b/src/giant.ts",
      "--- a/src/giant.ts",
      "+++ b/src/giant.ts",
      "@@ -1,2 +1,80 @@",
      ...Array.from({ length: 80 }, (_, i) => `+export const giant_${i} = ${i};`),
      "diff --git a/src/small.ts b/src/small.ts",
      "--- a/src/small.ts",
      "+++ b/src/small.ts",
      "@@ -1,1 +1,2 @@",
      "+export const small = 1;",
      "diff --git a/src/third.ts b/src/third.ts",
      "--- a/src/third.ts",
      "+++ b/src/third.ts",
      "@@ -1,1 +1,12 @@",
      ...Array.from({ length: 10 }, (_, i) => `+export const third_${i} = ${i};`),
    ].join("\n");

    const res = compressOutput(multiDiff, { root, maxLines: 24, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(res.compressed, true);
    assert.equal(res.kind, "diff");
    // Summary appears BEFORE diff hunks and includes ALL 3 files
    const sumIdx = res.text.indexOf("--- diff summary (3 files) ---");
    const firstDiffIdx = res.text.indexOf("diff --git a/src/giant.ts");
    assert.ok(sumIdx >= 0 && firstDiffIdx > sumIdx);
    assert.match(res.text, /src\/giant\.ts \(\+80\/-0\)/);
    assert.match(res.text, /src\/small\.ts \(\+1\/-0\)/);
    assert.match(res.text, /src\/third\.ts \(\+10\/-0\)/);
    // Later files are NOT starved by giant.ts
    assert.match(res.text, /export const small = 1;/);
    assert.match(res.text, /diff --git a\/src\/third\.ts/);
    // Explicit omitted count shown for truncated giant file
    assert.match(res.text, /lines omitted in src\/giant\.ts/);

    // Tiny budget where summary consumes all maxLines -> still outputs full summary + total omitted count
    const manyFilesDiff = Array.from({ length: 12 }, (_, idx) => [
      `diff --git a/src/f${idx}.ts b/src/f${idx}.ts`,
      `--- a/src/f${idx}.ts`,
      `+++ b/src/f${idx}.ts`,
      "@@ -1,1 +1,5 @@",
      ...Array.from({ length: 5 }, (__, j) => `+const x_${idx}_${j} = ${j};`),
    ].join("\n")).join("\n");
    const tightRes = compressOutput(manyFilesDiff, { root, maxLines: 10, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(tightRes.compressed, true);
    assert.match(tightRes.text, /diff summary \(12 files\)/);
    assert.match(tightRes.text, /diff lines omitted across 12 files/);

    // Budget smaller than file count (some files get 1 line, some get 0)
    const partialRes = compressOutput(manyFilesDiff, { root, maxLines: 16, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(partialRes.compressed, true);
    assert.match(partialRes.text, /lines omitted in src\/f0\.ts/);
    assert.match(partialRes.text, /diff lines omitted across \d+ files/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const maxChars of [400, 6000]) {
  test(`craft-slim preserves ordered log tails within ${maxChars} chars without saving raw logs`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-tail-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { CRAFT_DATA_DIR: root, CRAFT_TRACE: "off" };
    const compress = (text, options) => compressOutput(text, { root, hint: "log", maxChars, saveRaw: false, env, ...options });
    const check = (lines, expected, options) => {
      const result = compress(lines.join("\n"), options);
      assert.equal(result.compressed, true);
      assert.equal(result.rawPath, null);
      assert.ok(result.text.length <= maxChars, `${result.text.length} > ${maxChars}`);
      const output = result.text.split("\n");
      assert.match(output.pop(), /^\[craft-slim\]/u);
      if (output.at(-1)?.startsWith("... [truncated")) output.pop();
      assert.deepEqual(output, expected);
    };
    const longLine = "x".repeat(7000);
    const failure = "ERROR: build stopped";
    const target = "Target: parser.test.ts:37";
    const sample = ["boot", longLine, failure, target];
    check(sample, ["boot", failure, target]);
    check(sample, ["boot", failure, target], { env: { ...env, CRAFT_SLIM_FOCUS: "Target" } });
    check([longLine, "summary", "done"], ["summary", "done"]);

    const frame = "    at parse (parser.test.ts:37)";
    // The padding would fit only if the final savings summary were not counted.
    const padding = "p".repeat(maxChars - 170);
    check(["boot", longLine, "phase 2", failure, frame, padding, target, target, "done"],
      ["boot", "phase 2", failure, frame, `${target} (x2)`, "done"]);
    check(["boot", "n".repeat(maxChars - 75), ...Array(100).fill("tick"), failure, target],
      ["boot", "tick (x100)", failure, target]);

    const largeFailure = "ERROR: " + "e".repeat(maxChars - 80);
    check(["boot", longLine, largeFailure, target], ["boot", largeFailure, target]);
    const failures = Array.from({ length: 8 }, (_, i) => `${failure} ${i}`);
    const many = ["boot", longLine, ...failures, "p".repeat(maxChars - 270), "here", target];
    const result = compress(many.join("\n"), { maxLines: 10 });
    assert.ok(result.compressed && result.text.length <= maxChars);
    for (const line of [...failures, target]) assert.ok(result.text.split("\n").includes(line));
    const oversized = ["boot", longLine, `${failure} ${longLine}`, target].join("\n");
    assert.equal(compress(oversized).text, oversized);
    assert.deepEqual(fs.readdirSync(root), []);
  });
}

test("craft-slim compressLog prioritizes fatal errors over warnings and accounts net savings with footer", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-log-"));
  try {
    // 60 deprecation warnings followed by 1 fatal error + context: warnings must NOT crowd out fatal error
    const noisyWarnings = [
      "start build",
      "loading config",
      ...Array.from({ length: 60 }, (_, i) => `WARN: deprecated API usage #${i} in legacy_module_${i}.ts`),
      "before fatal context line",
      "FATAL ERROR: Cannot find module './broken-dep'",
      "after fatal context line",
      ...Array.from({ length: 15 }, (_, i) => `cleanup step ${i}`),
      "exit status 1",
    ].join("\n");

    const res = compressOutput(noisyWarnings, { root, maxLines: 16, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.equal(res.compressed, true);
    assert.equal(res.kind, "log");
    assert.match(res.text, /FATAL ERROR: Cannot find module/);
    assert.match(res.text, /before fatal context line/);
    assert.match(res.text, /after fatal context line/);
    assert.match(res.text, /exit status 1/);
    // Net savings accounting includes the footer
    assert.equal(res.slimChars, res.text.length);
    assert.equal(res.savedChars, res.rawChars - res.text.length);
    assert.equal(res.savedPct, Math.round((res.savedChars / res.rawChars) * 100));
    assert.match(res.text, new RegExp(`\\(-${res.savedPct}%, kind=log\\)`));

    // When budget has room left after head + tail + fatal, warnings ARE included
    const withRoom = compressOutput(noisyWarnings, { root, maxLines: 25, saveRaw: false, env: { CRAFT_TRACE: "off" } });
    assert.match(withRoom.text, /WARN: deprecated API usage/);

    // Exit code preservation on failing wrapped command
    const failRun = runWrappedCommand(
      [process.execPath, "-e", "for(let i=0;i<100;i++) console.log('WARN: dep '+i); console.error('ERROR: boom'); process.exit(42);"],
      { root, maxLines: 15, saveRaw: false, env: { CRAFT_TRACE: "off" } },
    );
    assert.equal(failRun.exitCode, 42);
    assert.match(failRun.result.text, /ERROR: boom/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("craft-slim enforces private raw-log permissions, size cap, scoped auto-prune, and read-only gitignore check", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-ret-"));
  try {
    const bigLog = Array.from({ length: 120 }, (_, i) => `step ${i}: ${"payload-data-".repeat(8)}`).join("\n");

    // 1) Permissions + raw file size cap
    const capped = compressOutput(bigLog, {
      root,
      maxLines: 12,
      maxRawBytes: 512,
      saveRaw: true,
      env: { CRAFT_TRACE: "off" },
    });
    assert.equal(capped.compressed, true);
    assert.equal(capped.rawTruncated, true);
    assert.ok(capped.rawPath);
    const savedFile = path.resolve(root, capped.rawPath);
    const slimDir = path.dirname(savedFile);
    assert.ok(fs.statSync(savedFile).size <= 512);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(slimDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(savedFile).mode & 0o777, 0o600);
    }

    // 2) Scoped auto-prune: keeps latest N and <= maxAgeMs, NEVER touches non-slim files or symlinks
    const userFile = path.join(slimDir, "keep-user-notes.log");
    fs.writeFileSync(userFile, "user data", "utf8");
    const symTarget = path.join(slimDir, "1234567890-bbbbbbbb.log");
    fs.symlinkSync(userFile, symTarget);
    const now = Date.now();
    // Create 1 expired slim file (10 days old) and 5 recent slim files
    const expiredFile = path.join(slimDir, `${now - 10 * 86_400_000}-aaaaaaaa.log`);
    fs.writeFileSync(expiredFile, "old", "utf8");
    const oldDate = new Date(now - 10 * 86_400_000);
    fs.utimesSync(expiredFile, oldDate, oldDate);

    for (let i = 0; i < 5; i += 1) {
      const f = path.join(slimDir, `${now - (5 - i) * 1000}-0000000${i}.log`);
      fs.writeFileSync(f, `recent ${i}`, "utf8");
      const t = new Date(now - (5 - i) * 1000);
      fs.utimesSync(f, t, t);
    }

    const removed = pruneSlimLogs(slimDir, { maxRawFiles: 3, maxRawAgeMs: 7 * 86_400_000, nowMs: now });
    assert.ok(removed >= 3); // 1 expired + overflow beyond 3
    assert.equal(fs.existsSync(expiredFile), false);
    assert.equal(fs.existsSync(userFile), true);
    assert.equal(fs.lstatSync(symTarget).isSymbolicLink(), true);
    const remainingSlim = fs.readdirSync(slimDir).filter((n) => fs.lstatSync(path.join(slimDir, n)).isFile() && /^\d+-[a-f0-9]{8}\.log$/u.test(n));
    assert.equal(remainingSlim.length, 3);
    assert.equal(pruneSlimLogs(path.join(root, "does-not-exist")), 0);

    // 3) Read-only Git ignore check inside a real git repo (NEVER mutates .gitignore or .git/info/exclude)
    const gitRepo = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-git-"));
    try {
      const init = spawnSync("git", ["init"], { cwd: gitRepo, encoding: "utf8" });
      assert.equal(init.status, 0);
      const excludePath = path.join(gitRepo, ".git", "info", "exclude");
      const excludeBefore = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
      const gitignorePath = path.join(gitRepo, ".gitignore");
      assert.equal(fs.existsSync(gitignorePath), false);

      const unignoredRes = compressOutput(bigLog, { root: gitRepo, maxLines: 12, saveRaw: true, env: { CRAFT_TRACE: "off" } });
      assert.equal(unignoredRes.compressed, true);
      assert.equal(fs.existsSync(path.join(gitRepo, ".craft")), false);
      assert.equal(unignoredRes.gitignore_hint, undefined);
      assert.equal(fs.existsSync(gitignorePath), false);
      assert.equal(fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "", excludeBefore);
      assert.ok(unignoredRes.rawPath && path.resolve(unignoredRes.rawPath).startsWith(path.resolve(resolveProjectAnchor(gitRepo).worktreeTmpDir)));
      assert.equal(checkSlimGitIgnore(gitRepo), null);

      // .gitignore content never produces a stale hint because logs never live in .craft/
      fs.writeFileSync(gitignorePath, "node_modules/\n", "utf8");
      assert.equal(checkSlimGitIgnore(gitRepo), null);
      assert.equal(compressOutput(bigLog, { root: gitRepo, maxLines: 12, saveRaw: true, env: { CRAFT_TRACE: "off" } }).gitignore_hint, undefined);
    } finally {
      fs.rmSync(gitRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("craft-slim-hook supports safe cd&&cmd, expanded read-only whitelist, and --no-save for sensitive commands", () => {
  // 1) Safe cd <dir> && <readonly-cmd> rewriting
  const cdSimple = decideSlimHook(
    { toolCall: { args: { CommandLine: "cd packages/app && git diff HEAD" } } },
    { slimBin: "/bin/craft-slim.mjs" },
  );
  assert.equal(cdSimple.overwrite.CommandLine, 'cd packages/app && node "/bin/craft-slim.mjs" --hint diff --no-save -- git diff HEAD');

  const cdQuoted = decideSlimHook(
    { tool_input: { command: 'cd "my repo/sub" && rg foo src/' } },
    { slimBin: "/bin/craft-slim.mjs" },
  );
  assert.equal(cdQuoted.hookSpecificOutput.updatedInput.command, 'cd "my repo/sub" && node "/bin/craft-slim.mjs" --hint grep --no-save -- rg foo src/');

  const cdSingleQuoted = decideSlimHook(
    { tool_input: { command: "cd 'sub dir' && git status -s" } },
    { slimBin: "/bin/craft-slim.mjs" },
  );
  assert.equal(cdSingleQuoted.hookSpecificOutput.updatedInput.command, "cd 'sub dir' && node \"/bin/craft-slim.mjs\" --hint status --no-save -- git status -s");

  // Unsafe cd rejections: path traversal, dash, shell meta, extra chains, pipes, redirects
  for (const unsafe of [
    "cd ../other && git diff",
    "cd a/../../b && git diff",
    "cd - && git diff",
    "cd -P src && git diff",
    'cd "a$b" && git diff',
    "cd a\\b && git diff",
    "cd src && git diff && echo done",
    "cd src && git diff | head",
    "cd src && git diff > out.txt",
    "cd src && rm -rf /tmp/x",
    "cd '' && git diff",
  ]) {
    assert.equal(analyzeSlimCommand(unsafe), null, `should reject: ${unsafe}`);
  }

  // 2) Expanded read-only whitelist: kubectl, docker, gh, jq
  assert.equal(detectCommandHint("kubectl get pods -n default"), "log");
  assert.equal(detectCommandHint("kubectl -n prod describe pod web-1"), "log");
  assert.equal(detectCommandHint("kubectl --context=dev get pods -o json"), "auto");
  assert.equal(detectCommandHint("kubectl logs web-1 --tail=50"), "log");
  // Reject streaming/mutating kubectl
  assert.equal(detectCommandHint("kubectl logs -f web-1"), null);
  assert.equal(detectCommandHint("kubectl get pods -w"), null);
  assert.equal(detectCommandHint("kubectl apply -f deploy.yaml"), null);
  assert.equal(detectCommandHint("kubectl exec -it web-1 -- sh"), null);

  assert.equal(detectCommandHint("docker ps -a"), "log");
  assert.equal(detectCommandHint("docker logs web --tail 50"), "log");
  assert.equal(detectCommandHint("docker inspect web"), "auto");
  assert.equal(detectCommandHint("docker logs -f web"), null);
  assert.equal(detectCommandHint("docker run alpine"), null);

  assert.equal(detectCommandHint("gh pr list"), "log");
  assert.equal(detectCommandHint("gh pr view 42 --json title,body"), "auto");
  assert.equal(detectCommandHint("gh pr diff 42"), "diff");
  assert.equal(detectCommandHint("gh issue list --limit 20"), "log");
  assert.equal(detectCommandHint("gh run view 12345"), "log");
  assert.equal(detectCommandHint("gh pr view 42 --web"), null);
  assert.equal(detectCommandHint("gh run view 12345 --watch"), null);
  assert.equal(detectCommandHint("gh pr merge 42"), null);

  assert.equal(detectCommandHint("jq '.items[]' data.json"), "auto");
  assert.equal(detectCommandHint('jq -r --indent 2 ".name" a.json b.json'), "auto");
  assert.equal(detectCommandHint("jq -- '.x' file.json"), "auto");
  // Reject jq without file args, stdin, ambiguous flags, shell vars, unbalanced quotes
  assert.equal(detectCommandHint("jq '.items'"), null);
  assert.equal(detectCommandHint("jq '.items' -"), null);
  assert.equal(detectCommandHint("jq -f filter.jq data.json"), null);
  assert.equal(detectCommandHint("jq --indent bad '.a' data.json"), null);
  assert.equal(detectCommandHint('jq "$VAR" data.json'), null);
  assert.equal(detectCommandHint("jq 'unclosed data.json"), null);
  assert.equal(detectCommandHint("jq foo'bar data.json"), null);
  assert.equal(detectCommandHint("jq "), null);

  // 3) Sensitive commands MUST pass --no-save
  assert.equal(isSensitiveCommand(""), false);
  assert.equal(isSensitiveCommand("git diff HEAD"), false);
  assert.equal(isSensitiveCommand("kubectl get secret db-pass -o yaml"), true);
  assert.equal(isSensitiveCommand("kubectl describe secrets api-creds"), true);
  assert.equal(isSensitiveCommand("kubectl get cm app-config"), true);
  assert.equal(isSensitiveCommand("docker inspect my-container"), true);
  assert.equal(isSensitiveCommand("docker inspect --format '{{.State.Status}}' my-container"), false);
  assert.equal(isSensitiveCommand("rg password src/"), true);
  assert.equal(isSensitiveCommand("git diff .env"), true);
  assert.equal(isSensitiveCommand("jq '.' secrets.json"), true);

  const secretHook = decideSlimHook(
    { toolCall: { args: { CommandLine: "cd infra && kubectl get secret db-pass" } } },
    { slimBin: "/bin/craft-slim.mjs" },
  );
  assert.equal(
    secretHook.overwrite.CommandLine,
    'cd infra && node "/bin/craft-slim.mjs" --hint log --no-save -- kubectl get secret db-pass',
  );

  const dockerInspectHook = decideSlimHook(
    { toolCall: { args: { CommandLine: "docker inspect web" } } },
    { slimBin: "/bin/craft-slim.mjs" },
  );
  assert.equal(
    dockerInspectHook.overwrite.CommandLine,
    'node "/bin/craft-slim.mjs" --hint auto --no-save -- docker inspect web',
  );

  const dockerSafeInspect = decideSlimHook(
    { toolCall: { args: { CommandLine: "docker inspect --format '{{.State.Status}}' web" } } },
    { slimBin: "/bin/craft-slim.mjs" },
  );
  assert.equal(
    dockerSafeInspect.overwrite.CommandLine,
    "node \"/bin/craft-slim.mjs\" --hint auto --no-save -- docker inspect --format '{{.State.Status}}' web",
  );
});
test("craft-slim preserves JSON array outliers, contiguous stack frames, and adapts to context pressure", () => {
  // Large JSON array with an error item buried in the middle
  const items = Array.from({ length: 40 }, (_, i) => ({ id: i, status: 200, ms: 10 }));
  items[20] = { id: 20, status: 500, error: "database deadlock", ms: 9999 };
  const jsonRes = compressOutput(JSON.stringify(items, null, 2), { maxLines: 30, saveRaw: false });
  assert.equal(jsonRes.compressed, true);
  assert.match(jsonRes.text, /database deadlock|error_item/);
  assert.ok(jsonRes.tokensBeforeEst > jsonRes.tokensAfterEst);

  // Numeric statistical outlier preserved
  const nums = [...Array(25).fill(10), 9999, ...Array(25).fill(10)];
  const numRes = compressOutput(JSON.stringify(nums, null, 2), { maxLines: 15, saveRaw: false });
  assert.match(numRes.text, /9999/);

  // Contiguous stack trace preserved under log compression
  const logLines = [
    ...Array.from({ length: 40 }, (_, i) => `INFO step ${i}`),
    "ERROR failed to connect",
    "    at connectDb (src/db.ts:42:11)",
    "    at initServer (src/server.ts:18:5)",
    ...Array.from({ length: 40 }, (_, i) => `INFO cleanup ${i}`),
  ].join("\n");
  const logRes = compressOutput(logLines, { maxLines: 25, saveRaw: false });
  assert.match(logRes.text, /at connectDb/);
  assert.match(logRes.text, /at initServer/);

  // Adaptive pressure tightens budget at >= 70% context usage
  const bigLog = Array.from({ length: 70 }, (_, i) => `INFO line ${i}`).join("\n");
  const normal = compressOutput(bigLog, { maxLines: 80, maxChars: 6000, contextUsagePct: 40, saveRaw: false });
  const pressured = compressOutput(bigLog, { maxLines: 80, maxChars: 6000, contextUsagePct: 80, saveRaw: false });
  assert.equal(normal.compressed, false);
  assert.equal(pressured.compressed, true);

  // Rolling log pruning caps both file count and total bytes
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-prune-"));
  try {
    for (let i = 0; i < 6; i += 1) {
      const p = path.join(tmpDir, `${i}-aaaaaaaa.log`);
      fs.writeFileSync(p, "x".repeat(600), "utf8");
      const t = new Date(Date.now() - (10 - i) * 1000);
      fs.utimesSync(p, t, t);
    }
    const removedByCount = pruneSlimLogs(tmpDir, { maxFiles: 3, maxBytes: 100_000 });
    assert.equal(removedByCount, 3);
    assert.deepEqual(fs.readdirSync(tmpDir).sort(), ["3-aaaaaaaa.log", "4-aaaaaaaa.log", "5-aaaaaaaa.log"]);

    const removedByBytes = pruneSlimLogs(tmpDir, { maxFiles: 10, maxBytes: 1024 });
    assert.equal(removedByBytes, 2);
    assert.deepEqual(fs.readdirSync(tmpDir), ["5-aaaaaaaa.log"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('credentials are masked before short output and never cached for long output', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-private-'));
  try {
    const providerKey = 'sk-' + 'x'.repeat(25);
    assert.deepEqual(decideSlimHook({ tool_input: { command: 'git log --grep=' + providerKey } }), {});
    const masked = compressOutput((providerKey + '\n').repeat(300), { root });
    assert.equal(masked.text.includes(providerKey), false);
    assert.equal(masked.rawPath, null);
    for (const repeats of [1, 120]) {
      const result = compressOutput('password=synthetic-secret\n'.repeat(repeats), { root });
      assert.doesNotMatch(result.text, /synthetic-secret/);
      assert.equal(result.rawPath, null);
    }
    assert.equal(fs.existsSync(path.join(root, '.craft/tmp/slim')), false);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test("identical output reuses only the same task's verified raw file", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-repeat-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const run = (id, text = 'same\n'.repeat(300)) => compressOutput(text, { root, env: { SC_TASK_ID: id } });
  const first = run('a');
  assert.equal(run('a').rawPath, first.rawPath);
  assert.equal(run('a').repeated, true);
  assert.notEqual(run('b').rawPath, first.rawPath);
  assert.equal(run('a', 'x'.repeat(8 * 1024 * 1024 + 1)).rawPath, null);
});

test('unsafe command scans do not rewrite, colliding names preserve both raw logs', t => {
  for (const command of ['git log --grep=password=synthetic', 'git diff ' + 'x'.repeat(8_388_608)]) {
    assert.deepEqual(decideSlimHook({ tool_input: { command } }), {});
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-collision-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const run = () => compressOutput('build\n'.repeat(400), { root, nowMs: 1000, env: {} });
  assert.notEqual(run().rawPath, run().rawPath);
});

test('scoped changes and controlled raw expansion', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-delta-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const opts = { root, command: ['build'], env: { SC_TASK_ID: 't' } };
  const lines = Array.from({ length: 300 }, (_, i) => 'compile src/' + i);
  compressOutput(lines.join('\n'), opts);
  lines[130] = 'ERROR lib.ts:7 missing';
  const result = compressOutput(lines.join('\n'), opts);
  assert.match(result.text, /changed lines 131/);
  assert.match(result.text, /compile src\/129/);
  const expand = async (...args) => {
    let out = '';
    const sink = { write(s) { out += s; } };
    const code = await slimMain(['--root', root, '--expand', result.rawPath, ...args], { stdout: sink, stderr: sink, env: opts.env });
    return { code, out };
  };
  assert.match((await expand('--lines', '131:132')).out, /compile src\/131/);
  assert.match((await expand('--errors')).out, /lib.ts/);
  assert.match((await expand('--file', 'lib.ts')).out, /ERROR/);
  assert.match((await expand('--contains', 'src/85')).out, /src\/85/);
  assert.match((await expand()).out, /src\/298/);
  assert.equal((await expand('--lines', '0:2')).code, 2);
  assert.doesNotMatch(compressOutput('new content\n'.repeat(300), opts).text, /changed lines/);
  const file = path.resolve(root, result.rawPath);
  fs.utimesSync(file, 1, 1);
  assert.equal((await expand()).code, 2);
  fs.writeFileSync(file, 'password=synthetic');
  assert.equal((await expand()).code, 2);
  assert.equal((await expand('--expand', '../bad')).code, 2);
  const errors = Array.from({ length: 300 }, (_, i) => 'ERROR test ' + i).join('\n');
  const fallback = compressOutput(errors, { root, maxLines: 10 });
  assert.equal(fallback.text, errors);
  assert.equal(fallback.compressed, false);
});

test('lost critical evidence disables that tool and output kind across processes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-quality-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const run = (tool, text) => compressOutput(text, { root, command: [tool], hint: 'log', maxLines: 10 });
  const noisy = Array.from({ length: 300 }, (_, i) => 'ERROR failure ' + i).join('\n');
  assert.equal(run('build', noisy).reason, 'missing-critical-evidence');
  const ordinary = 'progress\n'.repeat(500);
  assert.equal(run('build', ordinary).reason, 'quality-breaker');
  assert.equal(run('other', ordinary).compressed, true);
  const dir = path.join(resolveProjectAnchor(root).worktreeTmpDir, 'slim');
  const marker = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('disabled-')));
  fs.utimesSync(marker, 1, 1);
  assert.equal(run('build', noisy).reason, 'missing-critical-evidence');
});

test('shell protection and explicit third party rewrite ownership suppress automatic Slim edits', () => {
  const payload = { tool_input: { command: 'git diff HEAD' } };
  for (const env of [{ CRAFT_DATASEC_BLOCK_SHELL: '1' }, { CRAFT_SHELL_REWRITER: 'other' }, { CRAFT_SHELL_REWRITER: 'off' }]) {
    assert.deepEqual(decideSlimHook(payload, { env }), {});
  }
  assert.ok(decideSlimHook(payload, { env: { CRAFT_SHELL_REWRITER: 'craft-slim' } }).hookSpecificOutput);
});

test('prior denials and rewrites win, repeated failures remain visible across output kinds', t => {
  for (const change of [{ decision: 'deny' }, { overwrite: {} }, { hookSpecificOutput: { permissionDecision: 'deny' } },
    { hookSpecificOutput: { updatedInput: {} } }, { updatedInput: {} }]) {
    assert.deepEqual(decideSlimHook({ ...change, tool_input: { command: 'git diff HEAD' } }), {});
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  for (const hint of ['diff', 'log', 'grep', 'list', 'status', 'json']) {
    const input = 'progress\n'.repeat(200) + 'permission denied at file.ts:5\n' + 'progress\n'.repeat(200);
    for (let i = 0; i < 2; i++) {
      assert.match(compressOutput(input, { hint, root, env: { SC_TASK_ID: 'demo' } }).text, /permission denied at file.ts:5/);
    }
  }
  for (const error of [{ code: 'ETIMEDOUT' }, { code: 'ENOBUFS' }]) {
    const outcome = runWrappedCommand(['node'], {}, () => ({ error, stdout: 'partial' }));
    assert.equal(outcome.exitCode, error.code === 'ETIMEDOUT' ? 124 : 1);
    assert.doesNotMatch(outcome.result.text, /partial/);
  }
});

test('changed failures distinguish absent evidence from recovery and keep focus', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const opts = { root, env: { SC_TASK_ID: 'one', CRAFT_SLIM_FOCUS: 'src/60' } };
  const lines = Array.from({ length: 300 }, (_, i) => `compile src/${i}`);
  lines[101] = 'FAIL shared';
  lines[102] = 'FAIL old';
  compressOutput(lines.join('\n'), opts);
  lines[102] = 'FAIL new';
  const result = compressOutput(lines.join('\n'), opts);
  assert.match(result.text, /added=1 persistent=1 absent=1/);
  assert.match(result.text, /compile src\/60/);
  assert.match(result.text, /FAIL shared/);
  assert.ok(result.savedChars > 0);
});

test('two tools can share a verified identical output within one task', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (tool, task) => compressOutput('same\n'.repeat(500), { root, command: [tool], env: { SC_TASK_ID: task } });
  const first = run('one', 'shared');
  assert.equal(run('two', 'shared').rawPath, first.rawPath);
  assert.notEqual(run('two', 'private').rawPath, first.rawPath);
});

test('returning to earlier output still compares against the latest failure', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sequence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const lines = Array.from({ length: 300 }, (_, i) => `compile src/${i}`);
  const run = (nowMs) => compressOutput(lines.join('\n'), { root, nowMs, env: { SC_TASK_ID: 'one' } });
  const now = Date.now();
  run(now);
  lines[80] = 'FAIL test';
  run(now);
  lines[80] = 'compile src/80';
  assert.match(run(now).text, /absent=1/);
  assert.equal(run(now + 3).repeated, true);
});

test('explicit hint takes precedence over task intent', () => {
  const env = { CRAFT_SLIM_INTENT: 'review' };
  assert.equal(compressOutput('plain', { env, hint: 'auto' }).kind, 'diff');
  assert.equal(compressOutput('plain', { env, hint: 'log' }).kind, 'log');
});

test('a new focus survives cached identical content and pressure limits', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const content = Array.from({ length: 300 }, (_, i) => 'compiled path/' + i + '.ts').join('\n');
  const env = { SC_TASK_ID: 'same' };
  const options = { root, env, maxChars: 500, contextUsagePct: 90 };
  const first = compressOutput(content, options);
  assert.ok(first.compressed);
  const focus = (value) => compressOutput(content, { ...options, env: { ...env, CRAFT_SLIM_FOCUS: value } });
  const next = focus('path/154.ts');
  assert.ok(!next.repeated);
  assert.match(next.text, /compiled path\/154\.ts/);
  assert.doesNotMatch(focus('not-present').text, /not-present/);
});

test('focus is retained when five lines or a single line exceed the output budget', () => {
  const sample = (line) => compressOutput('begin\n'.repeat(200) + (line + '\n').repeat(5) + 'end\n'.repeat(200), {
    env: { CRAFT_SLIM_FOCUS: 'focus-' }, maxChars: 400, saveRaw: false,
  }).text;
  assert.match(sample('focus-' + 'x'.repeat(100)), /focus-/);
  assert.match(sample('x'.repeat(700) + 'focus-here'), /focus-here/);
  assert.match(sample('focus-match'), /focus-match/);
});

test('中文失败和进程退出证据在高压缩与重复读取时仍可见', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-cn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issues = ['工单查询失败', '请求超时', '权限不足', '异常退出', '错误码 504', '连接被拒绝', '退出码 137', 'exit status 137'];
  const sample = (line) => 'ok\n'.repeat(300) + line + '\nok\n'.repeat(300);
  const options = { root, env: { SC_TASK_ID: 'cn' }, hint: 'log', maxChars: 400, contextUsagePct: 90 };
  for (const issue of issues) {
    compressOutput(sample(issue), options);
    assert.ok(compressOutput(sample(issue), options).text.includes(issue), issue);
  }
});

test('passing Node test names do not crowd out real failures or force a full log', () => {
  const passed = Array.from({ length: 120 }, (_, i) => `✔ handle error case ${i} (2.01ms)`);
  const failed = '✖ 超时后恢复 (3.4ms)';
  const lines = [...passed, failed, '✔ deployment failed', ...passed, 'ℹ fail 1'];
  const result = compressOutput(lines.join('\n'), { maxChars: 1200, saveRaw: false, hint: 'log' });
  assert.equal(result.compressed, true);
  assert.ok(result.text.includes(failed));
  assert.ok(result.text.includes('✔ deployment failed'));
  assert.ok(result.text.includes('ℹ fail 1'));
});

test('structured media and encoded fields cannot enter Slim output, cache or expansion', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-envelope-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const media = { type: 'image', data: 'mediaMarker' };
  const secret = { body: JSON.stringify({ token: 'secretMarker' }) };
  const run = (text) => compressOutput(text, { root, env: { CRAFT_TRACE: 'off' } });
  for (const raw of [
    JSON.stringify(media),
    JSON.stringify(secret),
    JSON.stringify([media], null, 2),
    JSON.stringify(media, null, 2).replace('{', '{\n'),
    '{"type":\n"image", "data":"mediaMarker"}',
    JSON.stringify(JSON.stringify(media)),
    `[INFO] result=${JSON.stringify(media)} trailing`,
    `trace ${JSON.stringify(secret, null, 2)}`,
    'data:image/png;base64,mediaMarker',
    '{"type":"image","data":"mediaMarker"',
    JSON.stringify({ source: 'escaped "}"', fields: [media] }),
  ]) {
    const short = run(['step start', raw, 'step done'].join('\n'));
    assert.doesNotMatch(short.text, /mediaMarker|secretMarker/u);
    assert.match(short.text, /step start/u);
    assert.match(short.text, /step done/u);
    const large = run(`${raw}\n${'ordinary\n'.repeat(200)}`);
    assert.equal(large.rawPath, null);
  }
  assert.equal(fs.existsSync(path.join(root, '.craft/tmp/slim')), false);
  const normal = '[INFO] building\n{"status":"ok"}\n[WARN] retry\n';
  assert.equal(run(normal).text, normal);
  const code = [
    '+function run() {',
    '+  const options = [',
    '+    "one", "two"',
    '+  ];',
    'ERROR real failure',
    '+}',
    '[INFO] ["one","two"] selected',
    'const values = ["one", "two"];',
    'ordinary {',
    '  "message"',
    '}',
  ].join('\n');
  assert.equal(run(code).text, code);
  const cached = run(normal.repeat(200)).rawPath;
  assert.ok(cached);
  fs.writeFileSync(path.resolve(root, cached), JSON.stringify(media));
  let output = '';
  const sink = { write(text) { output += text; } };
  assert.equal(await slimMain(['--root', root, '--expand', cached], { stdout: sink, stderr: sink }), 2);
  assert.doesNotMatch(output, /mediaMarker/u);
});

test('failure query reports source lines, incomplete evidence and sensitive input', async () => {
  const inspect = (input) => compressOutput(input, parseSlimArgs(['--failures']));
  const rows = ['ok', 'ERROR module=core exit_code=13', 'module=api failed exit 1'];
  const result = inspect(rows.join('\n'));
  assert.deepEqual(result.failures, [
    { line: 2, module: 'core', exitCode: 13 },
    { line: 3, module: 'api', exitCode: 1 },
  ]);
  assert.equal(result.complete, true);
  assert.match(result.text, /core.*13/u);
  for (const row of ['ok', 'ERROR module=foo', 'fatal exit 8', 'module=a exit 0', 'module=a exit 3 exit 1']) {
    assert.equal(inspect(row).complete, false);
  }
  const sensitive = inspect(`ERROR module=core exit 1 ${['a', 'example.org'].join('@')}`);
  assert.equal(sensitive.complete, false);
  assert.equal(sensitive.rawPath, null);
  assert.doesNotMatch(JSON.stringify(sensitive), /example.org/u);
  assert.equal(inspect('module=foo exit 2').complete, true);
  assert.equal(inspect('ERROR module=a module=b exit 1').complete, false);
  assert.equal(inspect('ERROR module=b exit 0').complete, false);
  assert.equal(inspect('ERROR module=b exit 123456789012345678').complete, false);
});

test('verified task expansions increase retention without copying cached logs or overriding budgets', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const env = { SC_TASK_ID: 'retention-private', CRAFT_TRACE_DIR: root, CRAFT_SLIM_FEEDBACK: 'on' };
  const raw = Array.from({ length: 400 }, (_, i) => 'progress item number ' + i).join('\n');
  const run = (args, overrides = {}) => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'slim.mjs'), '--root', root, ...args], {
      input: raw, encoding: 'utf8', env: { ...process.env, ...env, ...overrides },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const first = JSON.parse(run(['--json']));
  const opts = { env, root };
  const log = path.join(root, fs.readdirSync(root).find(file => file.endsWith('.jsonl')));
  const expand = ['--expand', first.rawPath, '--lines', '100:200'];
  run(['--cross-task', ...expand], { SC_TASK_ID: 'foreign' });
  run(expand, { SC_TASK_ID: 'foreign', CRAFT_SLIM_CROSS_TASK: '1' });
  assert.doesNotMatch(compressOutput(raw, { root, env: { ...env, SC_TASK_ID: 'foreign' } }).text, /number 195\b/u);
  run(expand);
  const evidence = fs.readFileSync(log, 'utf8').trim().split('\n').at(-1);
  fs.appendFileSync(log, evidence + '\n');
  run(['--expand', first.rawPath, '--contains', 'nothing matches']);
  assert.match(compressOutput(raw, opts).text, /^\[craft-slim\] identical/u);
  run(expand);
  assert.match(JSON.parse(run(['--json'], { CRAFT_SLIM_FEEDBACK: undefined })).text, /^\[craft-slim\] identical/u);
  const repeated = JSON.parse(run(['--json']));
  assert.equal(repeated.rawPath, first.rawPath);
  assert.equal(repeated.repeated, true);
  assert.match(repeated.text, /number 195\b/u);
  assert.equal(fs.readdirSync(path.dirname(path.resolve(root, first.rawPath))).length, 2);
  const short = raw.split('\n').slice(0, 95).join('\n');
  assert.equal(compressOutput(short, opts).text, short);
  assert.equal(compressOutput(short, { ...opts, command: ['pressure'], contextUsagePct: 80 }).compressed, true);
  assert.equal(compressOutput(short, { ...opts, command: ['explicit'], maxChars: 6000 }).compressed, true);
  assert.equal(compressOutput(short, { ...opts, saveRaw: false }).compressed, true);
  for (const settings of [
    { CRAFT_SLIM_FEEDBACK: 'off' }, { CRAFT_TRACE: 'off' }, { CRAFT_TASK_PROVIDERS: '{"compression":{}}' },
  ]) {
    assert.match(compressOutput(raw, { root, env: { ...env, ...settings } }).text, /^\[craft-slim\] identical/u);
  }
  const events = fs.readFileSync(log, 'utf8');
  assert.match(events, /"retention_bonus_lines":40/u);
  assert.doesNotMatch(events, /retention-private|progress item|nothing matches/u);
  fs.appendFileSync(log, 'broken\n');
  assert.match(compressOutput(raw, opts).text, /^\[craft-slim\] identical/u);
  fs.writeFileSync(log, events.replace(/"at":"[^"]+"/gu, '"at":"2001-01-01T00:00:00Z"'));
  assert.match(compressOutput(raw, opts).text, /^\[craft-slim\] identical/u);
});

test('only trusted numeric pressure selects smaller default output', () => {
  const wrap = pct => decideSlimHook({toolCall:{args:{CommandLine:'git diff HEAD'}},context_usage_pct:pct},
    {slimBin:'/bin/craft-slim.mjs',env:{}}).overwrite.CommandLine;
  assert.match(wrap(70), /--context-pressure /);
  assert.doesNotMatch(wrap(69), /--context-pressure/);
  assert.doesNotMatch(wrap('80; echo bad'), /--context-pressure/);
  assert.equal(parseSlimArgs(['--context-pressure']).contextUsagePct,70);
});
