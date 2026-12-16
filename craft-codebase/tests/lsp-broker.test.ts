import assert from "node:assert/strict";
import test from "node:test";
import { LazyLspBroker } from "../lsp-broker.ts";

test("LazyLspBroker reuses warm session, auto-recycles on idle, and falls back to syntactic on timeout", async () => {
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
  assert.equal(broker.activeCount(), 1);

  const ok2 = await broker.query(spec, "textDocument/implementation", { symbol: "OrderService" });
  assert.equal(ok2.mode, "lsp");
  assert.equal(calls, 2);
  assert.equal(broker.activeCount(), 1);

  // Timeout gracefully falls back to syntactic
  const timedOut = await broker.query(spec, "textDocument/slow", {});
  assert.equal(timedOut.mode, "syntactic_fallback");
  assert.match(timedOut.reason ?? "", /timed out/);

  // Error gracefully falls back to syntactic
  const failed = await broker.query(spec, "textDocument/fail", {});
  assert.equal(failed.mode, "syntactic_fallback");
  assert.match(failed.reason ?? "", /server crashed/);

  // Idle timer auto-recycles the warm session
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(broker.activeCount(), 0);

  broker.dispose();
});
