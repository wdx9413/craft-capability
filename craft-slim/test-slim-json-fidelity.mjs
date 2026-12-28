import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { resolveProjectAnchor } from "../shared/project-anchor.mjs";
import {
  compressOutput,
  detectKind,
  isFailureLine,
  main as slimMain,
  parseSlimArgs,
  summarizeErrorRecord,
} from "./slim.mjs";
import { decideSlimHook, isSensitiveCommand, processRawSlimHook } from "./hook.mjs";

function makeRoot(t, prefix = "slim-fidelity-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('JSON retains explicit failure flags and isolates structural outliers from ordinary sampling', t => {
  const root = makeRoot(t);
  const compress = (data, maxChars = 2200) => compressOutput(JSON.stringify(data), { root, hint: 'json', maxChars, saveRaw: false, env: { CRAFT_TRACE: 'off' } }).text;
  const rows = Array.from({ length: 150 }, (_, i) => ({ index: i, text: 'normal'.repeat(10) }));
  Object.assign(rows[20], { detail: 'structural' });
  Object.assign(rows[21], { extra_column: 'additional value' });
  for (const [i, flag] of [{ failed: true }, { fatal: 'yes' }, { isError: 1 }, { is_error: false }, { failed: 'false' }].entries()) {
    Object.assign(rows[30 + i], flag);
  }
  const summary = JSON.parse(compress(rows).split('\n[craft-slim]')[0]);
  const errors = summary.outliers.filter(entry => entry.reason === 'error_item');
  assert.deepEqual(errors.map(entry => entry.index), [30, 31, 32]);
  assert.ok(summary.outliers.some(entry => entry.reason === 'extra_keys:detail' && entry.value.detail === 'structural'));
  assert.ok(summary.outliers.some(entry => entry.reason === 'extra_keys:extra_column' && entry.value.extra_column === 'additional value'));
  assert.equal(summarizeErrorRecord(null), null);
  assert.equal(parseSlimArgs(['--pattern', 'foo']).pattern, 'foo');
  const divergent = rows.slice(0, 26);
  const nested = JSON.parse(compress({ items: divergent }, 1100).split('\n[craft-slim]')[0]);
  assert.equal(nested.items.outliers[0].value.detail, 'structural');
  const tight = compress({ items: divergent }, 400);
  assert.match(tight, /__arrayLength/);
  assert.doesNotMatch(tight, /error_item/);
  const fields = Object.fromEntries(Array.from({ length: 25 }, (_, i) => ['label'.repeat(12) + i, 'content'.repeat(32)]));
  for (const payload of [fields, Array(20).fill(fields)]) assert.match(compress(payload, 400), /truncated to 400 chars/);
});

test('empty payloads do not rewrite commands, and grep windows keep matches at either end', t => {
  const root = makeRoot(t);
  assert.deepEqual(decideSlimHook({ tool_name: 'Bash', tool_input: { cmd: [] } }), {});
  assert.notEqual(detectKind('auto', '  \n\n  '), 'ndjson');
  const text = Array.from({ length: 180 }, (_, i) => `src/main.ts:${i + 1}:${i % 2 ? 'Needle' : ''}${'v'.repeat(500)}${i % 2 ? '' : 'Needle'}`).join('\n');
  const search = compressOutput(text, { root, hint: 'grep', pattern: 'needle', maxLines: 25, saveRaw: false });
  assert.match(search.text, /Needle[v]+\.\.\./);
  assert.match(search.text, /\.\.\.[v]+Needle/);
  const rows = Array.from({ length: 180 }, (_, i) => ({ code: i === 65 ? 'ERR_TIMEOUT' : 'NORMAL', id: i }));
  const json = compressOutput(JSON.stringify(rows), { root, hint: 'json', maxChars: 1000, saveRaw: false });
  assert.match(json.text, /ERR_TIMEOUT/);
  const ndjson = [JSON.stringify({ deep: { a: { b: { c: { status: 502 } } } } }), '', ...rows.map(row => JSON.stringify(row))].join('\n');
  const result = compressOutput(ndjson, { root, hint: 'ndjson', maxChars: 1000, saveRaw: false });
  assert.match(result.text, /records=181/);
  assert.match(result.text, /ERR_TIMEOUT/);
});

function taskHash12(root, taskId) {
  return createHash("sha256").update(JSON.stringify([path.resolve(root), taskId])).digest("hex").slice(0, 12);
}

test("summarizeErrorRecord preserves deep error message/stack/cause up to 600 chars and never emits {Object} for error roots", () => {
  const stack = "Error: database deadlock\n    at acquire (src/db/pool.ts:42:19)\n    at query (src/db/query.ts:108:7)";
  const longMsg = "deadlock detail ".repeat(80); // > 600 chars
  assert.ok(longMsg.length > 600);
  const record = {
    id: 21,
    status: 500,
    requestId: "req-21",
    payload: { rows: Array.from({ length: 20 }, (_, i) => ({ a: i })), extra: "ignored detail ".repeat(10) },
    error: {
      message: stack.split("\n")[0],
      stack,
      code: "ERR_DB_DEADLOCK",
      statusCode: 500,
      cause: {
        message: "upstream write conflict",
        error: {
          message: longMsg,
          cause: {
            message: "root cause 5",
            cause: { message: "root cause 6", detail: "deep detail 6" },
          },
        },
      },
    },
  };
  const out = summarizeErrorRecord(record);
  assert.equal(out.status, 500);
  assert.equal(out.error.message, "Error: database deadlock");
  assert.equal(out.error.stack, stack);
  assert.equal(out.error.code, "ERR_DB_DEADLOCK");
  assert.equal(out.error.statusCode, 500);
  assert.equal(out.error.cause.message, "upstream write conflict");
  assert.equal(out.error.cause.error.message, `${longMsg.slice(0, 600)}…`);
  assert.ok(!JSON.stringify(out).includes("{Object("), "root error record must not collapse to {Object(...)}");

  // Outlier root objects with error-bearing keys must not be summarized to {Object(...)}
  const shallow = summarizeErrorRecord({ error: { message: "plain", code: 42 }, item: { nested: { deep: [1, 2] } } });
  assert.equal(shallow.error.message, "plain");
  assert.equal(shallow.error.code, 42);
});

test("compressOutput retains every JSON error item, including those past the sample cap, with conservative fallback", (t) => {
  const root = makeRoot(t);
  const stackA = `Error: connection refused\n    at connect (src/net/client.ts:88:13)\n    at run (src/jobs/worker.ts:33:5)`;
  const stackB = `AssertionError [ERR_ASSERTION]: expected 200 to equal 500\n    at Context.<anonymous> (test/api.test.mjs:17:9)`;
  const items = Array.from({ length: 60 }, (_, i) => ({
    id: i,
    status: 200,
    durationMs: 12,
    blob: "normal-response-payload-".repeat(8),
  }));
  items[15] = {
    id: 15,
    status: 500,
    error: { message: "database deadlock", stack: stackA, code: "ECONNREFUSED" },
    context: { query: "UPDATE accounts SET balance = balance - 100 WHERE id = 1" },
    extraPayload: "z".repeat(400),
  };
  items[30] = {
    id: 30,
    status: 503,
    error: { message: "upstream timeout", stack: stackB, detail: "gateway timeout after 30000ms" },
    extraPayload: "q".repeat(400),
  };
  const raw = JSON.stringify(items); // minified single line
  const res = compressOutput(raw, { root, maxLines: 40, maxChars: 8000, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  assert.equal(res.kind, "json");
  assert.equal(res.compressed, true, `expected compressed summary, got: ${res.text.slice(0, 200)}`);
  assert.ok(!res.text.includes("{Object("), `no error object collapsed to {Object}: ${res.text}`);
  const summary = JSON.parse(res.text.split("\n[craft-slim]")[0]);
  assert.deepEqual(summary.outliers.map(entry => entry.value.error.stack), [stackA, stackB]);
  assert.ok(res.text.includes("gateway timeout after 30000ms"));
  assert.ok(res.text.includes("ECONNREFUSED"));

  // The ordinary outlier cap must not hide the ninth failure.
  const filler = "normal-filler-payload ".repeat(12);
  const manyErr = Array.from({ length: 60 }, (_, i) => ({ id: i, ok: true, blob: filler }));
  const expectedMessages = [];
  for (let i = 5; i <= 15; i += 1) {
    const msg = `unique-deadlock-${i}-detected`;
    manyErr[i] = { id: i, status: 500, blob: filler, error: { message: msg, stack: `${msg} stack trace` } };
    expectedMessages.push(msg);
  }
  const manyRaw = JSON.stringify(manyErr);
  assert.ok(manyRaw.length > 12000, `fixture must exceed budget, got ${manyRaw.length}`);
  const manyRes = compressOutput(manyRaw, { root, maxLines: 40, maxChars: 12000, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  assert.equal(manyRes.compressed, true, manyRes.text.slice(0, 300));
  const retainedErrors = expectedMessages.filter((m) => manyRes.text.includes(m));
  assert.deepEqual(retainedErrors, expectedMessages, "the sample cap cannot drop failures");

  // Budget exceeded and critical error fields cannot fit -> return full cleaned text, never body.slice truncation
  const fallback = compressOutput(raw, { root, maxLines: 10, maxChars: 400, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  assert.equal(fallback.compressed, false);
  assert.equal(fallback.text, raw);
  const escapedA = JSON.stringify(stackA).slice(1, -1);
  const escapedB = JSON.stringify(stackB).slice(1, -1);
  assert.ok(fallback.text.includes(escapedA) && fallback.text.includes(escapedB), "critical stack evidence survives the fallback intact");

  // Existing fallback reason contract for log inputs with unkeepable critical lines still works
  const noisyErrors = Array.from({ length: 300 }, (_, i) => `ERROR test ${i}`).join("\n");
  const logFallback = compressOutput(noisyErrors, { root, maxLines: 10, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  assert.equal(logFallback.text, noisyErrors);
  assert.equal(logFallback.compressed, false);
});

test("grep long-line context centers around pattern when known and keeps tail when unknown; short lines intact", (t) => {
  const root = makeRoot(t);
  const prefix = "const x = 1; ".repeat(30); // 390 chars before match
  const suffix = " // tail-detail".repeat(30); // 450 chars after match
  const content = `${prefix}NEEDLE_SYMBOL_42${suffix}`;
  const lines = Array.from({ length: 30 }, (_, i) => `src/file${i}.ts:${i + 1}:${content}`).join("\n");
  const base = { root, hint: "grep", maxLines: 40, maxChars: 8000, saveRaw: false, env: { CRAFT_TRACE: "off" } };

  // 1) Explicit options.pattern
  const viaOpt = compressOutput(lines, { ...base, pattern: "NEEDLE_SYMBOL_42" });
  assert.equal(viaOpt.compressed, true);
  assert.ok(viaOpt.text.includes("NEEDLE_SYMBOL_42"), viaOpt.text.slice(0, 400));
  assert.match(viaOpt.text, /\.\.\..*NEEDLE_SYMBOL_42.*\.\.\./u);

  // 2) CRAFT_SLIM_GREP_PATTERN env
  const viaEnv = compressOutput(lines, { ...base, env: { CRAFT_TRACE: "off", CRAFT_SLIM_GREP_PATTERN: "NEEDLE_SYMBOL_42" } });
  assert.ok(viaEnv.text.includes("NEEDLE_SYMBOL_42"));

  // 3) Inferred from command args (rg / grep -e)
  const viaCmd = compressOutput(lines, { ...base, command: ["rg", "NEEDLE_SYMBOL_42", "src/"] });
  assert.ok(viaCmd.text.includes("NEEDLE_SYMBOL_42"));
  const viaGrepE = compressOutput(lines, { ...base, command: ["grep", "-rn", "-e", "NEEDLE_SYMBOL_42", "src/"] });
  assert.ok(viaGrepE.text.includes("NEEDLE_SYMBOL_42"));
  for (const args of [['--regexp', 'NEEDLE_SYMBOL_42'], ['--regexp=NEEDLE_SYMBOL_42'], ['-eNEEDLE_SYMBOL_42'], ['-g', '*.ts', '--', 'NEEDLE_SYMBOL_42']]) {
    assert.ok(compressOutput(lines, { ...base, command: ['rg', ...args, 'src/'] }).text.includes('NEEDLE_SYMBOL_42'));
  }
  for (const command of [['rg', '-n'], ['rg', '-e'], ['grep', '--']]) {
    assert.match(compressOutput(lines, { ...base, command }).text, /tail-detail/u);
  }

  // 4) Unknown pattern: keep first 60 + ... + last 60 (error/identifier tail preserved)
  const unknown = compressOutput(lines, { ...base, command: ["ls"] });
  assert.ok(unknown.text.includes("... // tail-detail"), unknown.text.slice(0, 400));
  assert.ok(unknown.text.includes(prefix.slice(0, 20)));
  assert.ok(!unknown.text.includes("NEEDLE_SYMBOL_42"), "long prefix must not starve tail when pattern unknown");

  // 5) Short lines (<160 chars) kept intact even when pattern given
  const shortLine = `src/ok.ts:7:export function ${"shortish".repeat(10)} targetSymbol ${"y".repeat(20)}`;
  assert.ok(shortLine.split(":").slice(2).join(":").length < 160);
  const shortRes = compressOutput(
    Array.from({ length: 20 }, () => shortLine).join("\n"),
    { ...base, pattern: "targetSymbol" },
  );
  assert.ok(shortRes.text.includes(shortLine.split(":").slice(2).join(":").trim()));
});

test("multilingual failure recognition matches real failures but excludes passing test names containing error", () => {
  const nonFailures = [
    "✔ handles error gracefully (12ms)",
    "✔ should throw TypeError on invalid input (3.4ms)",
    "✓ should handle Error",
    "✓ handles NullPointerException in negative case",
    "√ timeout handling works",
    "PASS test/error-boundary.test.ts handles failure",
  ];
  for (const line of nonFailures) {
    assert.equal(isFailureLine(line), false, `expected NOT failure: ${line}`);
  }

  const failures = [
    "✗ handles error gracefully",
    "✘ negative case failed",
    "❌ assertion mismatch",
    "✖ negative test failed",
    "java.lang.NullPointerException: Cannot read field 'x' because 'a' is null",
    "AssertionError [ERR_ASSERTION]: 1 !== 2",
    "RuntimeError: CUDA out of memory",
    "TypeError: Cannot read properties of undefined",
    "ReferenceError: foo is not defined",
    "SyntaxError: Unexpected token",
    "TimeoutError: operation timed out",
    "OutOfMemoryError: Java heap space",
    "FATAL: cluster leader lost",
    "SEVERE: JVM fatal error",
    "CRITICAL kernel panic",
    "CRIT database unreachable",
    "EMERG filesystem readonly",
    "PANIC runtime index out of range",
    "Segmentation fault (core dumped)",
    "ERR_MODULE_NOT_FOUND",
    "Error: cannot find module",
    "Exception in thread main",
    "BUILD FAILED",
    "FAILURE: task execution aborted",
    "连接数据库失败",
    "系统内部错误",
    "未捕获的异常",
    "请求超时",
    "服务崩溃",
    "连接被拒绝",
    "权限不足无法写入",
    "段错误 (core dumped)",
    "内存不足无法分配",
    "接続エラー",
    "リクエスト失敗",
    "연결 오류",
    "테스트 실패",
    "レベル: 致命的",
    "process exited with code 17",
    "worker exit_code=-1",
    "レベル: FATAL 致命的エラー",
  ];
  for (const line of failures) {
    assert.equal(isFailureLine(line), true, `expected failure: ${line}`);
  }

  // End-to-end: middle multilingual failures survive log compression while pass lines with 'Error' do not crowd them out
  const root = os.tmpdir();
  const logs = [
    ...Array.from({ length: 50 }, (_, i) => `✔ handles Error case ${i} (1.2ms)`),
    "中间普通进度行 1",
    "java.lang.NullPointerException at com.craft.Worker.run(Worker.java:17)",
    "段错误 (core dumped)",
    "接続エラー: タイムアウト",
    ...Array.from({ length: 50 }, (_, i) => `✓ should handle Error #${i}`),
  ].join("\n");
  const res = compressOutput(logs, { root, maxLines: 25, maxChars: 4000, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  assert.ok(res.text.includes("NullPointerException"), res.text);
  assert.ok(res.text.includes("段错误"), res.text);
  assert.ok(res.text.includes("接続エラー"), res.text);
});

test("NDJSON detection, compression, 4xx/5xx and error preservation, long line accounting and expand hints", (t) => {
  const root = makeRoot(t);
  const records = [];
  for (let i = 0; i < 40; i += 1) {
    records.push(JSON.stringify({
      ts: `2026-12-26T10:00:${String(i).padStart(2, "0")}Z`,
      level: "info",
      status: 200,
      msg: `request completed ${i} with normal info message`,
      reqId: `r-${i}`,
      body: "x".repeat(180),
    }));
  }
  const errMsg = "ERESOLVE unable to resolve dependency tree: peer dependency conflict";
  records[12] = JSON.stringify({ ts: "2026-12-26T10:00:12Z", level: "error", status: 502, msg: errMsg, code: "ERR_UPSTREAM_502", stack: "Error: 502\n    at proxy (src/proxy.ts:71:3)" });
  records[25] = JSON.stringify({ ts: "2026-12-26T10:00:25Z", status: 403, msg: "forbidden by gateway policy", path: "/api/private" });
  // A very long non-error NDJSON line (> 4096 chars)
  records[28] = JSON.stringify({ ts: "2026-12-26T10:00:28Z", level: "info", status: 200, msg: "large payload", blob: "B".repeat(6000) });
  const text = records.join("\n");

  assert.equal(detectKind("auto", text), "ndjson");
  assert.equal(detectKind("ndjson", text), "ndjson");
  // At least 80% of non-empty lines must be independent objects or arrays.
  assert.equal(detectKind("auto", `${text}\nnot json 1\nnot json 2\nnot json 3`), "ndjson");

  const res = compressOutput(text, { root, hint: "ndjson", maxLines: 30, maxChars: 12000, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  assert.equal(res.kind, "ndjson");
  assert.equal(res.compressed, true, res.text.slice(0, 400));
  assert.match(res.text, /\[ndjson\] records=40 /u);
  assert.ok(res.text.includes("errors="), "header reports error count");
  assert.ok(res.text.includes("non2xx="), "header reports non-2xx count");
  assert.ok(res.text.includes(errMsg), `error message preserved: ${res.text}`);
  assert.ok(res.text.includes("ERR_UPSTREAM_502"));
  assert.ok(res.text.includes("forbidden by gateway policy"));
  assert.match(res.text, /expand/u);
  assert.ok(res.text.includes("long") || res.text.length < text.length);

  // Long non-error lines must not be emitted raw and must be counted in header/footer
  assert.ok(!res.text.includes("B".repeat(6000)), "6KB blob line must not be emitted raw");
  assert.match(res.text, /long(?:_omitted|=|: )?\s*1|1 long/u);

  // When --hint json is passed on NDJSON, compressJson also handles NDJSON without collapsing to a single blob
  const viaJsonHint = compressOutput(text, { root, hint: "json", maxLines: 30, maxChars: 12000, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  assert.ok(viaJsonHint.text.includes(errMsg));
  assert.ok(viaJsonHint.text.includes("[ndjson]"));
});

test("structured errors survive tight budgets, focus, repeat reuse, and task deltas", t => {
  const root = makeRoot(t);
  const lines = Array.from({ length: 80 }, (_, index) => ({ index, note: "ordinary".repeat(30) }));
  const message = "detail-" + "d".repeat(493);
  const stack = "frame-0\n    at module.load (file.ts:42:1)";
  lines[30] = { result: { entries: [{ exitCode: -3, message, stack }] } };
  lines[31] = { exit_code: 17, message: "worker stopped early" };
  lines[32] = { output: "CRITICAL unexpected child termination" };
  for (const format of [() => JSON.stringify(lines), () => lines.map(line => JSON.stringify(line)).join("\n")]) {
    const env = { SC_TASK_ID: "bound", CRAFT_TRACE: "off" };
    const check = (overrides = {}) => {
      const output = compressOutput(format(), { root, env, maxChars: 3000, ...overrides });
      assert.ok(output.text.includes(message), "500 characters must stay intact");
      assert.ok(output.text.includes(JSON.stringify(stack)));
      assert.match(output.text, /worker stopped early/u);
      assert.match(output.text, /unexpected child termination/u);
      assert.notEqual(output.repeated, true);
      return output;
    };
    assert.equal(check().compressed, true);
    check();
    lines[50].note += "changed";
    check();
    check({ env: { ...env, CRAFT_SLIM_FOCUS: "ordinary" }, maxChars: 900 });
    assert.equal(check({ maxChars: 400 }).text, format());
  }
});

test("NDJSON counts long lines once, labels truncated records privately and measures the whole input", t => {
  const root = makeRoot(t);
  const records = Array.from({ length: 100 }, (_, id) => JSON.stringify({ id, ok: true, error: null }));
  const dirty = Array(30).fill("plain text");
  assert.equal(detectKind("auto", [...records.slice(0, 50), ...dirty, ...records.slice(50)].join("\n")), "log");
  const bad = [...records.slice(0, 50), ...Array(25).fill("plain text"), ...records.slice(50)];
  assert.equal(detectKind("auto", bad.join("\n")), "ndjson");
  records[0] = JSON.stringify({ id: 0, payload: "x".repeat(5000) });
  records[20] = JSON.stringify({ id: 20, error: { message: "critical detail" }, payload: "y".repeat(5000) });
  records[29] = '{"error":"private-fragment",';
  records[30] = JSON.stringify({ id: 30, status: 501, message: "after truncated line" });
  const result = compressOutput(records.join("\n"), { root, maxChars: 1200, env: { CRAFT_TRACE: "off" } });
  assert.match(result.text, /records=100 errors=2 non2xx=1/u);
  assert.match(result.text, /unparsed=1 long_omitted=2/u);
  assert.match(result.text, /truncated=1/u);
  assert.match(result.text, /critical detail/u);
  assert.match(result.text, /after truncated line/u);
  assert.doesNotMatch(result.text, /private-fragment/u);
  assert.equal(result.rawPath, null);
  assert.match(compressOutput('{"error":"private-fragment"', { root }).text, /truncated/u);
  const mixed = [...Array(20).fill('{"ok":true}'), '{"type":"image",', '"data":"private-media"}', '{"error":"safe diagnostic"}'];
  const safe = compressOutput(mixed.join("\n"), { root });
  assert.doesNotMatch(safe.text, /private-media/u);
  assert.match(safe.text, /safe diagnostic/u);
});

test("JSON compaction preserves nested failures, flags, and the second array element", t => {
  const root = makeRoot(t);
  const run = value => compressOutput(JSON.stringify(value), { root, maxChars: 400, saveRaw: false, env: { CRAFT_TRACE: "off" } });
  const detail = "worker stopped " + "b".repeat(200);
  const problem = { ok: false, message: detail };
  assert.ok(run([`FAILED ${detail}`, "x".repeat(4000)]).text.includes(detail));
  const small = run([{ rows: [problem] }, "x".repeat(4000)]);
  assert.ok(small.text.includes(detail));
  const large = { rows: [problem, { success: false, message: "c".repeat(450) }] };
  assert.equal(run(large).text, JSON.stringify(large));
  const items = [{ id: 1, blob: "a".repeat(2000) }, problem, 1, 2, 3];
  assert.ok(run(items).text.includes(detail));
  assert.match(run(Array(40).fill({ id: "z".repeat(400), blob: "a".repeat(400) })).text, /omitted|truncated/u);
  const raw = [JSON.stringify({ statusCode: 500, message: "x".repeat(4200) }), ...Array(30).fill('{"message":"ordinary progress"}')].join("\n");
  const long = compressOutput(raw, { root, maxLines: 10, maxChars: 5000, saveRaw: false });
  assert.match(long.text, /long_omitted=0/u);
  assert.ok(long.text.includes("x".repeat(4200)));
  const exactlyThree = [JSON.stringify({ status: 500 }), JSON.stringify({ note: "x".repeat(4400) }), "{}"].join("\n");
  assert.match(compressOutput(exactlyThree, { root, maxChars: 700, saveRaw: false }).text, /omitted=0 .*long_omitted=1/u);
});

test("stack frames remain visible when the log line budget is exhausted", t => {
  const root = makeRoot(t);
  const frames = Array.from({ length: 16 }, (_, index) => `    at fn${index} (app.ts:${index}:4)`);
  const text = ["progress\n".repeat(120), "ERROR call", ...frames, "ok\n".repeat(120)].join("\n");
  const result = compressOutput(text, { root, maxLines: 10, maxChars: 400, saveRaw: false });
  assert.ok(result.text.includes(frames.join("\n")));
});

test("PreToolUse hook pairs permissionDecision only with Codex rewrites for safe, sensitive, and cross-host command keys", () => {
  const sensitiveCmds = [
    "kubectl get secrets -o json",
    "kubectl get secret db-pass -o yaml",
    "docker inspect web",
    "rg password src/",
    "git diff .env",
  ];
  const safeCmds = ["git diff HEAD", "git status --short", "rg foo src/", "npm test", "kubectl get pods"];

  for (const command of [...sensitiveCmds, ...safeCmds]) {
    // Antigravity
    const ag = decideSlimHook({ toolCall: { args: { CommandLine: command } } }, { env: {}, slimBin: "/bin/craft-slim.mjs" });
    assert.equal(ag.overwrite.CommandLine.includes("craft-slim"), true, command);
    assert.ok(!JSON.stringify(ag).includes("permissionDecision"), `no permissionDecision for ${command}: ${JSON.stringify(ag)}`);

    // Claude (`command`)
    const cl = decideSlimHook({ tool_input: { command, timeout: 123 } }, { env: {}, slimBin: "/bin/craft-slim.mjs" });
    assert.equal(cl.hookSpecificOutput.permissionDecision, undefined);
    assert.equal("permissionDecision" in cl.hookSpecificOutput, false);
    assert.ok(!JSON.stringify(cl).includes("permissionDecision"));
    assert.equal(cl.hookSpecificOutput.updatedInput.timeout, 123);
    assert.equal(cl.hookSpecificOutput.updatedInput.command, ag.overwrite.CommandLine);
    if (isSensitiveCommand(command)) {
      assert.match(cl.hookSpecificOutput.updatedInput.command, /--no-save -- /u, command);
      assert.equal(cl.hookSpecificOutput.updatedInput.command, `node "/bin/craft-slim.mjs" --hint ${cl.hookSpecificOutput.updatedInput.command.match(/--hint (\w+)/u)[1]} --no-save -- ${command}`);
    }

    // Codex exec_command (`cmd`) and `command` and shell
    const cx = decideSlimHook({ tool_name: "exec_command", tool_input: { cmd: command } }, { host: "codex", env: {}, slimBin: "/bin/craft-slim.mjs" });
    assert.equal(cx.hookSpecificOutput.permissionDecision, "allow", command);
    assert.ok(cx.hookSpecificOutput.updatedInput.cmd.includes(`-- ${command}`), cx.hookSpecificOutput.updatedInput.cmd);
    assert.ok(!("command" in cx.hookSpecificOutput.updatedInput), "cmd key preserved without inventing command");

    const cxCmd = decideSlimHook({ tool_name: "exec_command", tool_input: { command } }, { host: "codex", env: {}, slimBin: "/bin/craft-slim.mjs" });
    assert.equal(cxCmd.hookSpecificOutput.permissionDecision, "allow", command);
    assert.ok(cxCmd.hookSpecificOutput.updatedInput.command.includes(`-- ${command}`));
    assert.ok(!("cmd" in cxCmd.hookSpecificOutput.updatedInput));

    const shellPayload = { tool_name: "shell", tool_input: { command } };
    const sh = processRawSlimHook(JSON.stringify(shellPayload), { host: "codex", env: {}, slimBin: "/bin/craft-slim.mjs" });
    assert.equal(sh.hookSpecificOutput.permissionDecision, "allow");

    // Antigravity key preserved even on non-toolCall payload
    const agInput = decideSlimHook({ tool_input: { CommandLine: command } }, { env: {}, slimBin: "/bin/craft-slim.mjs" });
    assert.ok(!JSON.stringify(agInput).includes("permissionDecision"));
    assert.ok(agInput.hookSpecificOutput.updatedInput.CommandLine.includes(`-- ${command}`));
  }

  // `kubectl get secrets -o json` explicit check
  const secJson = decideSlimHook({ tool_input: { command: "kubectl get secrets -o json" } }, { env: {}, slimBin: "/bin/craft-slim.mjs" });
  assert.equal(JSON.stringify(secJson).includes("permissionDecision"), false);
  assert.match(secJson.hookSpecificOutput.updatedInput.command, /--no-save -- kubectl get secrets -o json$/u);

  // Raw saving opt-in via CRAFT_SLIM_SAVE_RAW=1
  const optIn = decideSlimHook({ tool_input: { command: "git diff HEAD" } }, { env: { CRAFT_SLIM_SAVE_RAW: "1" }, slimBin: "/bin/craft-slim.mjs" });
  assert.equal(optIn.hookSpecificOutput.updatedInput.command, 'node "/bin/craft-slim.mjs" --hint diff -- git diff HEAD');
  for (const command of ["kubectl get secrets -o json", "kubectl -n prod logs app", "cd secrets && git diff", "rg GITHUB_TOKEN config/", "rg client_secret", "rg $PATTERN src/"]) {
    const optInSensitive = decideSlimHook({ tool_input: { command } }, { env: { CRAFT_SLIM_SAVE_RAW: "1" }, slimBin: "/bin/craft-slim.mjs" });
    assert.match(optInSensitive.hookSpecificOutput.updatedInput.command, /--no-save -- /u, command);
  }
  assert.deepEqual(decideSlimHook({ tool_input: { command: "git diff & git status" } }), {});
  assert.deepEqual(decideSlimHook({ tool_input: { command: "git status", description: ["private", "example.invalid"].join("@") } }), {});
  for (const [tool_name, hook_event_name] of [["mcp__test", "PreToolUse"], ["Bash", "PostToolUse"]]) {
    assert.deepEqual(decideSlimHook({ tool_name, hook_event_name, tool_input: { command: "git diff" } }), {});
  }
  assert.deepEqual(decideSlimHook({ toolCall: { name: "other", args: { CommandLine: "git diff" } } }), {});
});

test("CLI read, write, and delta paths share the injected task and data directory", async t => {
  const root = makeRoot(t);
  const data = path.join(root, "test-data");
  const env = { CRAFT_DATA_DIR: data, SC_TASK_ID: "bound", CRAFT_TRACE: "off" };
  const lines = Array.from({ length: 300 }, (_, i) => `working on item ${i}`);
  const run = async args => {
    let text = "";
    const status = await slimMain(["--root", root, ...args], {
      env, stdin: [lines.join("\n")], stdout: { write(chunk) { text += chunk; } },
    });
    assert.equal(status, 0);
    return text;
  };
  const first = JSON.parse(await run(["--save", "--json"]));
  assert.ok(first.rawPath.startsWith(fs.realpathSync(data) + path.sep));
  assert.match(path.basename(first.rawPath), new RegExp(taskHash12(root, env.SC_TASK_ID)));
  assert.equal(await run(["--expand", first.rawPath, "--lines", "31:31"]), "working on item 30\n");
  lines[30] = "changed item 30";
  assert.match(await run(["--save"]), /changed lines 31/u);
});

test("--save flag and scoped --expand task binding, --cross-task overrides, and hardlink rejection", async (t) => {
  const root = makeRoot(t, "slim-scope-");
  const taskA = "task-alpha";
  const taskB = "task-beta";
  const makeLog = (n) => Array.from({ length: 400 }, (_, i) => `record-${n}-${i}`).join("\n");

  // --save CLI flag parses to saveRaw: true
  assert.equal(parseSlimArgs(["--save"]).saveRaw, true);
  assert.equal(parseSlimArgs(["--save", "--no-save"]).saveRaw, false);
  assert.equal(parseSlimArgs(["--no-save", "--save"]).saveRaw, true);
  assert.equal(parseSlimArgs(["--cross-task"]).crossTask, true);

  const first = compressOutput(makeLog(1), { root, env: { SC_TASK_ID: taskA, CRAFT_TRACE: "off" } });
  assert.ok(first.rawPath && fs.existsSync(first.rawPath), `raw log saved: ${first.rawPath}`);
  const rawFileName = path.basename(first.rawPath);
  assert.ok(rawFileName.includes(taskHash12(root, taskA)), `filename contains task hash: ${rawFileName}`);

  const expandWith = async (args, env = {}) => {
    let out = "";
    let err = "";
    const code = await slimMain(["--root", root, "--expand", first.rawPath, ...args], {
      stdout: { write(s) { out += s; } },
      stderr: { write(s) { err += s; } },
      env: { CRAFT_TRACE: "off", ...env },
    });
    return { code, out, err };
  };

  // Same task succeeds without cross-task
  const sameTask = await expandWith(["--contains", "record-1-120"], { SC_TASK_ID: taskA });
  assert.equal(sameTask.code, 0, sameTask.err);
  assert.match(sameTask.out, /record-1-120/u);

  // Other task with SC_TASK_ID set is rejected without --cross-task
  const otherTask = await expandWith(["--contains", "record-1-120"], { SC_TASK_ID: taskB });
  assert.equal(otherTask.code, 2);
  assert.match(otherTask.err, /Cross-task log expansion denied|unavailable log/u);

  // Explicit --cross-task allows cross-task expansion
  const withFlag = await expandWith(["--cross-task", "--contains", "record-1-120"], { SC_TASK_ID: taskB });
  assert.equal(withFlag.code, 0, withFlag.err);
  assert.match(withFlag.out, /record-1-120/u);

  // CRAFT_SLIM_CROSS_TASK=1 allows cross-task expansion
  const withEnv = await expandWith(["--contains", "record-1-120"], { SC_TASK_ID: taskB, CRAFT_SLIM_CROSS_TASK: "1" });
  assert.equal(withEnv.code, 0, withEnv.err);

  // Clearing SC_TASK_ID must not bypass task binding.
  for (const env of [{ SC_TASK_ID: "" }, {}]) {
    const unsetTask = await expandWith(["--contains", "record-1-120"], env);
    assert.equal(unsetTask.code, 2);
    assert.equal(unsetTask.out, "");
    assert.match(unsetTask.err, /Cross-task log expansion denied/u);
  }
  assert.equal((await expandWith(["--cross-task"])).code, 0);

  const realpath = fs.realpathSync;
  const redirected = t.mock.method(fs, 'realpathSync', file => file === first.rawPath ? file + '.changed' : realpath(file));
  const changed = await expandWith([], { SC_TASK_ID: taskA });
  redirected.mock.restore();
  assert.equal(changed.code, 2);
  assert.equal(changed.out, '');
  assert.match(changed.err, /redirection not allowed/);

  // Hardlink (nlink > 1) and symlink logs are rejected cross-platform
  const rawAbs = path.resolve(first.rawPath);
  const slimDir = path.dirname(rawAbs);
  const hardlinkPath = path.join(slimDir, `${Date.now() + 100000}-dddddddd.log`);
  fs.linkSync(rawAbs, hardlinkPath);
  try {
    let out = "";
    const codeHard = await slimMain(["--root", root, "--expand", hardlinkPath], {
      stdout: { write(s) { out += s; } },
      stderr: { write(s) { out += s; } },
      env: { CRAFT_TRACE: "off" },
    });
    assert.equal(codeHard, 2, "hardlinked log must be rejected");
    assert.match(out, /unavailable log/u);

    const symlinkPath = path.join(slimDir, `${Date.now() + 200000}-eeeeeeee.log`);
    fs.symlinkSync(rawAbs, symlinkPath);
    try {
      const codeSym = await slimMain(["--root", root, "--expand", symlinkPath], {
        stdout: { write(s) { out += s; } },
        stderr: { write(s) { out += s; } },
        env: { CRAFT_TRACE: "off" },
      });
      assert.equal(codeSym, 2, "symlinked log must be rejected");
    } finally {
      fs.rmSync(symlinkPath, { force: true });
    }
  } finally {
    fs.rmSync(hardlinkPath, { force: true });
  }

  // Raw logs are stored under project anchor worktreeTmpDir/slim, NOT inside repo .craft/tmp/slim
  const expectedDir = path.join(resolveProjectAnchor(root).worktreeTmpDir, "slim");
  assert.equal(path.dirname(rawAbs), expectedDir);
  assert.equal(fs.existsSync(path.join(root, ".craft")), false);

  // CLI --save flag via subprocess works even when CRAFT_SLIM_SAVE_RAW is unset
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, "slim.mjs"), "--root", root, "--save", "--json"], {
    input: makeLog(2),
    encoding: "utf8",
    env: { ...process.env, SC_TASK_ID: taskB, CRAFT_TRACE: "off" },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(JSON.parse(cli.stdout).rawPath, "explicit --save writes raw log");
});
