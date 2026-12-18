import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { compressOutput, detectKind, main as slimMain, parseSlimArgs, pruneSlimLogs, runWrappedCommand, stripAnsi } from "./slim.mjs";
import { decideSlimHook, detectCommandHint, processRawSlimHook, runSlimHookCli } from "./hook.mjs";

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
    assert.ok(diffRes.rawPath && fs.existsSync(path.join(root, diffRes.rawPath)));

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

    const shortJsonRes = compressOutput(JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => i) }, null, 2), {
      root, maxLines: 10, maxChars: 2000, saveRaw: false, env: { CRAFT_TRACE: "off" },
    });
    assert.equal(shortJsonRes.kind, "json");
    assert.match(shortJsonRes.text, /__arrayLength/);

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

    const direct = spawnSync(process.execPath, [path.resolve("craft-slim/slim.mjs"), "--help"], { encoding: "utf8" });
    assert.equal(direct.status, 0);
    assert.match(direct.stdout, /Usage: craft-slim/);
    const directPipe = spawnSync(process.execPath, [path.resolve("craft-slim/slim.mjs"), "--no-save"], { input: "piped\n", encoding: "utf8" });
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
  assert.equal(ag.decision, "allow");
  assert.equal(ag.overwrite.CommandLine, 'node "/bin/craft-slim.mjs" --hint diff -- git diff HEAD');

  // Claude updatedInput + Codex exec_command `cmd` field + default resolveSlimBin
  const cl = decideSlimHook({ tool_input: { command: "rg foo src/", timeout: 5000 } });
  assert.equal(cl.hookSpecificOutput.permissionDecision, "allow");
  assert.match(cl.hookSpecificOutput.updatedInput.command, /slim\.mjs" --hint grep -- rg foo src\//);
  assert.equal(cl.hookSpecificOutput.updatedInput.timeout, 5000);
  const cx = decideSlimHook({ tool_input: { cmd: "git diff HEAD" } }, { slimBin: "/bin/craft-slim.mjs" });
  assert.equal(cx.hookSpecificOutput.updatedInput.cmd, 'node "/bin/craft-slim.mjs" --hint diff -- git diff HEAD');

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
  assert.equal(JSON.parse(pipeOut).decision, "allow");

  // Sibling craft-slim.mjs resolution branch
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-slim-bin-"));
  try {
    fs.writeFileSync(path.join(fakeDir, "craft-slim.mjs"), "", "utf8");
    const bundled = decideSlimHook({ toolCall: { args: { CommandLine: "git log -n 5" } } }, { baseDir: fakeDir });
    assert.match(bundled.overwrite.CommandLine, /craft-slim\.mjs" --hint log -- git log -n 5/);
  } finally {
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }

  const directHook = spawnSync(process.execPath, [path.resolve("craft-slim/hook.mjs"), "--host", "antigravity"], {
    input: JSON.stringify({ toolCall: { args: { CommandLine: "echo hi" } } }),
    encoding: "utf8",
  });
  assert.equal(directHook.status, 0);
  assert.equal(directHook.stdout.trim(), "{}");
  const directHookNoHost = spawnSync(process.execPath, [path.resolve("craft-slim/hook.mjs")], {
    input: JSON.stringify({ tool_input: { command: "echo hi" } }),
    encoding: "utf8",
  });
  assert.equal(directHookNoHost.status, 0);
  assert.equal(directHookNoHost.stdout.trim(), "{}");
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
      const p = path.join(tmpDir, `log-${i}.log`);
      fs.writeFileSync(p, "x".repeat(600), "utf8");
      const t = new Date(Date.now() - (10 - i) * 1000);
      fs.utimesSync(p, t, t);
    }
    const removedByCount = pruneSlimLogs(tmpDir, { maxFiles: 3, maxBytes: 100_000 });
    assert.equal(removedByCount, 3);
    assert.deepEqual(fs.readdirSync(tmpDir).sort(), ["log-3.log", "log-4.log", "log-5.log"]);

    const removedByBytes = pruneSlimLogs(tmpDir, { maxFiles: 10, maxBytes: 1024 });
    assert.equal(removedByBytes, 2);
    assert.deepEqual(fs.readdirSync(tmpDir), ["log-5.log"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
