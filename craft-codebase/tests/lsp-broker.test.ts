import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

test('LSP advertised methods and successful empty replies are distinct from omissions', async () => {
  const spec = { language: 'typescript', command: 'in-memory', cwd: process.cwd() };
  const target = { relPath: 'fake.ts', line: 1, symbolName: 'alpha', content: 'function alpha() {}' };
  for (const enabled of [true, false]) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0 });
    const broker = new LazyLspBroker({ spawn: () => child as unknown as ChildProcessWithoutNullStreams });
    const calls: string[] = [];
    child.stdin.on('data', chunk => {
      const { id, method } = JSON.parse(chunk.toString().split('\r\n\r\n')[1]);
      calls.push(method);
      if (!id) return;
      const result = method === 'initialize' ? { capabilities: { referencesProvider: enabled } } : null;
      const body = JSON.stringify({ id, result });
      child.stdout.write(`Content-Length: ${body.length}\r\n\r\n${body}`);
    });
    const result = await broker.querySymbol(spec, target);
    assert.equal(result.status, enabled ? 'partial' : 'unsupported');
    assert.equal(result.methods![0].queried, false);
    assert.equal(calls.includes('textDocument/references'), enabled);
    assert.equal(calls.includes('textDocument/implementation'), false);
    assert.equal(broker.activeCount(), 0);
  }
  const broker = new LazyLspBroker({ transport: async () => ({ uri: 'memory:alpha', line: 2 }) });
  assert.equal((await broker.querySymbol(spec, target, { methods: [] })).status, 'unsupported');
  assert.equal((await broker.querySymbol(spec, target)).items[1].kind, 'reference');
});
import { LazyLspBroker, normalizeLspLocations } from "../lsp-broker.ts";

test("LazyLspBroker releases each single-use session, and falls back to syntactic on timeout", async () => {
  let calls = 0;
  const broker = new LazyLspBroker({
    transport: async (_spec, method, _params) => {
      calls += 1;
      if (method === "textDocument/slow") {
        await new Promise((r) => setTimeout(r, 150));
        return [];
      }
      if (method === "textDocument/fail") throw new Error("server crashed");
      return [{ uri: "file:///OrderImpl.java", line: 12 }];
    },
  });

  const spec = { language: "java", command: "jdtls", cwd: "/repo", idleTimeoutMs: 80, queryTimeoutMs: 50 };
  const ok1 = await broker.query(spec, "textDocument/implementation", { symbol: "OrderService" });
  assert.equal(ok1.mode, "lsp");
  assert.equal(ok1.items.length, 1);
  assert.equal(broker.activeCount(), 0);

  const ok2 = await broker.query(spec, "textDocument/implementation", { symbol: "OrderService" });
  assert.equal(ok2.mode, "lsp");
  assert.equal(calls, 2);
  assert.equal(broker.activeCount(), 0);

  // Timeout gracefully falls back to syntactic
  const timedOut = await broker.query(spec, "textDocument/slow", {});
  assert.equal(timedOut.mode, "syntactic_fallback");
  assert.match(timedOut.reason ?? "", /timed out/);

  // Error gracefully falls back to syntactic
  const failed = await broker.query(spec, "textDocument/fail", {});
  assert.equal(failed.mode, "syntactic_fallback");
  assert.match(failed.reason ?? "", /server crashed/);

  // No session survives after a timeout
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(broker.activeCount(), 0);

  broker.dispose();
});

test("normalizeLspLocations tolerates drive-less file URLs on Windows without crashing", () => {
  const cwd = process.platform === "win32" ? "D:\\repo" : "/repo";
  const items = normalizeLspLocations([{ uri: "file:///OrderImpl.java", line: 12 }], "implementation", cwd, "utf-16");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.uri, "file:///OrderImpl.java");
  assert.ok(items[0]!.location.length > 0);
});
