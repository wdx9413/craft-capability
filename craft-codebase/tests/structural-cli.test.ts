import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { detectLanguage, parseSourceStructure } from "../structural-parser.ts";
import { StructuralCodebaseIndex } from "../structural-index.ts";
import { runCraftCb, runCraftCbAsync } from "../cli.ts";
import { LazyLspBroker } from "../lsp-broker.ts";

test("structural parser handles Java, TS/JS, Python, and Go with doc comments and annotations", () => {
  assert.equal(detectLanguage("OrderService.java"), "java");
  assert.equal(detectLanguage("index.ts"), "typescript");
  assert.equal(detectLanguage("app.mjs"), "javascript");
  assert.equal(detectLanguage("worker.py"), "python");
  assert.equal(detectLanguage("server.go"), "go");
  assert.equal(detectLanguage("README.md"), null);
  assert.throws(() => parseSourceStructure("README.md", "# hi"), /unsupported language/);

  const javaCode = [
    "package com.example.order;",
    "public class OrderService {",
    "  /**",
    "   * Creates an order atomically.",
    "   */",
    "  @Transactional",
    "  @Async",
    "  public CreateOrderResp createOrder(CreateOrderReq req) {",
    "    return repo.save(req);",
    "  }",
    "}",
  ].join("\n");
  const javaParsed = parseSourceStructure("src/OrderService.java", javaCode);
  const method = javaParsed.symbols.find((s) => s.name === "createOrder");
  assert.ok(method);
  assert.equal(method.kind, "method");
  assert.equal(method.startLine, 8);
  assert.equal(method.endLine, 10);
  assert.equal(method.docStartLine, 3);
  assert.match(method.signature, /public CreateOrderResp createOrder/);

  const pyCode = [
    "class PaymentWorker:",
    "    # retries safely",
    "    @retry(3)",
    "    def charge(self, amt):",
    "        return gateway.pay(amt)",
    "",
    "def helper():",
    "    return 1",
  ].join("\n");
  const pyParsed = parseSourceStructure("pay/worker.py", pyCode);
  const pyMethod = pyParsed.symbols.find((s) => s.name === "charge");
  assert.equal(pyMethod?.kind, "method");
  assert.equal(pyMethod?.docStartLine, 2);
  assert.equal(pyParsed.symbols.find((s) => s.name === "helper")?.kind, "function");

  const goCode = [
    "package order",
    "// Store persists orders.",
    "type Store struct {",
    "  db string",
    "}",
    "// Save writes an order.",
    "func (s *Store) Save(id string) error {",
    "  return writeRow(id)",
    "}",
    "func Init() {}",
  ].join("\n");
  const goParsed = parseSourceStructure("order/store.go", goCode);
  assert.equal(goParsed.symbols.find((s) => s.name === "Store")?.kind, "struct");
  assert.equal(goParsed.symbols.find((s) => s.name === "Save")?.kind, "method");
  assert.equal(goParsed.symbols.find((s) => s.name === "Save")?.docStartLine, 6);
  assert.equal(goParsed.symbols.find((s) => s.name === "Init")?.kind, "function");

  const tsCode = [
    "/** Handle checkout */",
    "export const checkout = async (id: string) => {",
    "  return createOrder(id);",
    "};",
    "export class Cart {",
    "  add(x: number) {",
    "    return x;",
    "  }",
    "}",
  ].join("\n");
  const tsParsed = parseSourceStructure("web/cart.ts", tsCode);
  assert.equal(tsParsed.symbols.find((s) => s.name === "checkout")?.docStartLine, 1);
  assert.equal(tsParsed.symbols.find((s) => s.name === "add")?.kind, "method");
});

test("craft-cb supports outline, symbol, annotation-aware read, WAL incremental sync, and aggregated impact", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-cb-e2e-"));
  try {
    fs.mkdirSync(path.join(root, "order"), { recursive: true });
    fs.mkdirSync(path.join(root, "pay"), { recursive: true });
    fs.mkdirSync(path.join(root, "tests"), { recursive: true });

    fs.writeFileSync(path.join(root, "order", "OrderService.java"), [
      "package order;",
      "public class OrderService {",
      "  /** Must run inside TX */",
      "  @Transactional",
      "  public void createOrder(String id) {",
      "    validate(id);",
      "  }",
      "}",
    ].join("\n"), "utf8");

    // Create 18 callers across order/ and pay/ plus 2 tests to trigger truncation + directory summary + escalation
    for (let i = 0; i < 12; i += 1) {
      fs.writeFileSync(path.join(root, "order", `Caller${i}.java`), `class Caller${i} { void run() { createOrder("x"); } }\n`, "utf8");
    }
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(root, "pay", `Pay${i}.java`), `class Pay${i} { void run() { createOrder("y"); } }\n`, "utf8");
    }
    fs.writeFileSync(path.join(root, "tests", "OrderServiceTest.java"), `class OrderServiceTest { void t() { createOrder("z"); } }\n`, "utf8");
    fs.writeFileSync(path.join(root, "tests", "createOrder.test.ts"), `export function check() { return true; }\n`, "utf8");

    const idx = new StructuralCodebaseIndex(root);
    const firstSync = idx.sync();
    assert.equal(firstSync.parsed, 21);
    const secondSync = idx.sync();
    assert.equal(secondSync.parsed, 0);
    assert.equal(secondSync.reused, 21);

    // Outline
    const outline = runCraftCb(["outline", "order/OrderService.java", "--root", root]);
    assert.equal(outline.exitCode, 0);
    assert.match(outline.output, /order\/OrderService\.java:5-7 \| method \| public void createOrder\(String id\)/);

    // Symbol lookup with scope
    const sym = runCraftCb(["symbol", "createOrder", "order", "--root", root]);
    assert.equal(sym.exitCode, 0);
    assert.match(sym.output, /order\/OrderService\.java:5-7/);

    // Read automatically pulls @Transactional and Javadoc above line 5
    const slice = runCraftCb(["read", "order/OrderService.java:5-7", "--root", root]);
    assert.equal(slice.exitCode, 0);
    assert.match(slice.output, /expanded_from:5/);
    assert.match(slice.output, /@Transactional/);
    assert.match(slice.output, /Must run inside TX/);

    // Impact caps at 15 items, emits directory aggregation, includes tests, and signals ESCALATE (>5 callers)
    const impact = runCraftCb(["impact", "createOrder", "--root", root, "--max", "15"]);
    assert.equal(impact.exitCode, 0);
    assert.match(impact.output, /共 20 处：order\/ \(12\), pay\/ \(6\), tests\/ \(2\)/);
    assert.match(impact.output, /ESCALATE \| callers=18 \(>5\)/);

    const impactJson = JSON.parse(runCraftCb(["impact", "createOrder", "--root", root, "--json"]).output);
    assert.equal(impactJson.callerCount, 18);
    assert.equal(impactJson.testCount, 2);
    assert.equal(impactJson.escalate, true);

    // File deletion removes stale rows on next sync
    fs.rmSync(path.join(root, "pay", "Pay5.java"));
    const thirdSync = idx.sync();
    assert.equal(thirdSync.removed, 1);
    idx.close();

    // Usage / error paths
    assert.equal(runCraftCb(["--help"]).exitCode, 0);
    assert.equal(runCraftCb(["--bad"]).exitCode, 2);
    assert.equal(runCraftCb(["outline"]).exitCode, 2);
    assert.equal(runCraftCb(["bogus", "x", "--root", root]).exitCode, 2);
    assert.equal(runCraftCb(["read", "bad-spec", "--root", root]).exitCode, 1);

    // Async --lsp falls back cleanly to [syntactic] when unconfigured, and enriches when configured
    const uncfgLsp = await runCraftCbAsync(["impact", "createOrder", "--lsp", "--root", root]);
    assert.equal(uncfgLsp.exitCode, 0);
    assert.match(uncfgLsp.output, /\[syntactic\] LSP not configured for java/);

    fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
    fs.writeFileSync(path.join(root, ".craft", "config.yaml"), "codebase:\n  lsp:\n    java:\n      command: jdtls\n", "utf8");
    const fakeBroker = new LazyLspBroker({ transport: async (_, method, params) => { assert.ok(params.textDocument); assert.ok(params.position); return method === "textDocument/implementation" ? [{ uri: "file:///OrderImpl.java" }] : []; } });
    const cfgLsp = await runCraftCbAsync(["impact", "createOrder", "--lsp", "--root", root], root, fakeBroker);
    assert.equal(cfgLsp.exitCode, 0);
    assert.match(cfgLsp.output, /\[lsp:java\] 1 semantic/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dependency edges and diff impact through CLI",async t=>{
  const {execFileSync}=await import("node:child_process");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"craft-impact-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root});
  git("init","-q");
  fs.writeFileSync(path.join(root,"a.ts"),"export function loadData() { return 1; }\n");
  fs.writeFileSync(path.join(root,"b.ts"),"import { loadData } from './a';\nexport const v = loadData();\n");
  git("add","a.ts","b.ts");
  git("-c","user.name=Test","-c","user.email=test-local","commit","-qm","initial");
  const deps=await runCraftCbAsync(["deps","a.ts","--json"],root);
  assert.equal(JSON.parse(deps.output).importedBy.length,1);
  fs.writeFileSync(path.join(root,"a.ts"),"export function loadData() { /* } */ return 2; }\n");
  const result=await runCraftCbAsync(["diff-impact","--json"],root);
  assert.equal(result.exitCode,0,result.output);
  assert.equal(JSON.parse(result.output).changedSymbols[0].name,"loadData");
  assert.equal(JSON.parse(result.output).resolvedCalls[0].file,"b.ts");
});
