import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { detectLanguage, parseSourceStructure } from "../structural-parser.ts";
import { StructuralCodebaseIndex } from "../structural-index.ts";
import { runCraftCb, runCraftCbAsync } from "../cli.ts";
import { LazyLspBroker } from "../lsp-broker.ts";
import { digestValue, isTrusted, recordTrust } from "../../shared/trust.mjs";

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
    let brokerCalls = 0;
    const fakeBroker = new LazyLspBroker({ transport: async (_, method, params) => { brokerCalls++; assert.ok(params.textDocument); assert.ok(params.position); return method === "textDocument/implementation" ? [{ uri: "file:///OrderImpl.java" }] : []; } });
    const untrusted = await runCraftCbAsync(["impact", "createOrder", "--lsp", "--root", root, "--json"], root, fakeBroker);
    assert.equal(untrusted.exitCode, 0);
    assert.equal(brokerCalls, 0, "untrusted repository LSP config must never spawn a server");
    const untrustedJson = JSON.parse(untrusted.output);
    assert.equal(untrustedJson.lsp_status.mode, "fallback");
    assert.equal(untrustedJson.lsp_status.reason, "untrusted_repository_lsp_config");
    assert.equal(untrustedJson.lsp_status.repository_lsp_config_trusted, false);

    // Explicit digest-based trust authorizes the configured command.
    const cfgDigest = digestValue({ java: { command: "jdtls" } });
    assert.equal(isTrusted("lsp", root, cfgDigest).trusted, false);
    recordTrust("lsp", root, cfgDigest);
    const cfgLsp = await runCraftCbAsync(["impact", "createOrder", "--lsp", "--root", root], root, fakeBroker);
    assert.equal(cfgLsp.exitCode, 0);
    assert.match(cfgLsp.output, /\[lsp:java\] 1 semantic/);
    assert.ok(brokerCalls > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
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

test('profile and field use bounded sources with explicit peer roots', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.writeFileSync(path.join(root, 'main.ts'), 'const orderId = 1;\nconsole.log(orderId);');
  fs.writeFileSync(path.join(root, 'order.proto'), 'message Order { string orderId = 1; }');
  fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"test":"false"}}');
  const inspect = (...args: string[]) => JSON.parse(runCraftCb(args, root).output)[0].result;
  assert.deepEqual(inspect('profile').manifests[0].scripts, ['test']);
  assert.deepEqual(inspect('onboard').entries, ['main.ts']);
  assert.deepEqual(inspect('contracts').candidates, ['order.proto']);
  assert.equal(inspect('field', 'orderId', '--max', '1').truncated, true);
  assert.equal(inspect('field', 'orderId').candidates.length, 3);
  assert.equal(JSON.parse(runCraftCb(['field', 'orderId', root], root).output).length, 2);
  const { repositoryFiles } = await import('../repository-files.ts');
  assert.throws(() => repositoryFiles(root, 1 as never), /text query/);
  fs.writeFileSync(path.join(root, 'package.json'), '{"dependencies":{"example":"1"}}');
  assert.deepEqual(inspect('profile').manifests[0].dependencies, ['example']);
  fs.writeFileSync(path.join(root, 'schema.ts'), 'type Order = { orderId: number };');
  assert.ok(inspect('field', 'orderId').candidates.some((item: { kind: string }) => item.kind === 'possible-definition'));
  fs.writeFileSync(path.join(root, 'package.json'), '{invalid');
  fs.writeFileSync(path.join(root, 'pom.xml'), '<project/>');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/api.ts'), 'export function lookup() {}\nlookup();');
  fs.writeFileSync(path.join(root, 'src/api.test.ts'), 'lookup();');
  assert.ok(inspect('profile').manifests.some((m: { unresolved?: boolean }) => m.unresolved));
  assert.match(runCraftCb(['tests', 'lookup'], root).output, /api.test.ts/);
  assert.match(runCraftCb(['flow', 'lookup'], root).output, /api.ts/);
  fs.writeFileSync(path.join(root, 'src/call.ts'), 'export function outer() {\n lookup();\n outer();\n}');
  fs.writeFileSync(path.join(root, 'src/other.test.ts'), 'outer();');
  assert.match(runCraftCb(['tests', 'lookup'], root).output, /other.test.ts/);
  const impact = JSON.parse(runCraftCb(['impact', 'lookup', '--json'], root).output);
  assert.match(impact.verification.lines.join(), /other.test.ts.*lookup <- outer/);
  assert.equal(JSON.parse(runCraftCb(['flow', 'lookup', '--max', '1'], root).output).truncated, true);
  assert.equal(runCraftCb(['flow', 'lookup', '--max', '0'], root).exitCode, 1);
  execFileSync('git', ['add', 'main.ts'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=local', 'commit', '-qm', 'fixture'], { cwd: root });
  assert.equal(inspect('history', 'main.ts').length, 1);
  assert.equal(runCraftCb(['field', 'x.*'], root).exitCode, 1);
  assert.equal(runCraftCb(['history', '../bad'], root).exitCode, 1);
  assert.equal(runCraftCb(['profile', '--max', '0'], root).exitCode, 1);
});

test('contract comparison preserves unresolved results and locates explicit consumers', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contracts-'));
  t.after(() => fs.rmSync(root, { recursive: true, maxRetries: 5 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const write = (name: string, data: string) => fs.writeFileSync(path.join(root, name), data);
  write('order.proto', 'message Order { string id = 1; int32 amount = 2; }');
  write('order.schema.json', '{"properties":{"id":{"type":"string"},"key":{"type":"number"}}}');
  write('api.graphql', 'type Order { id: ID amount: Int }');
  write('db.sql', 'CREATE TABLE orders (id INTEGER, amount INTEGER);');
  write('openapi.json', '{"components":{"schemas":{"Order":{"properties":{"id":{"type":"string"}}}}}}');
  write('empty.proto', 'syntax = "proto3";');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=local', 'commit', '-qm', 'fixture');
  write('order.proto', 'message Order { bytes id = 1; }');
  write('order.schema.json', '{"properties":{"id":{"type":"string"},"extra":{"type":"number"}},"required":["id","extra"]}');
  write('api.graphql', 'type Order { id: ID! amount: Int }');
  write('db.sql', 'CREATE TABLE orders (id TEXT, amount INTEGER NOT NULL);');
  write('openapi.json', '{"components":{"schemas":{"Order":{"properties":{}}}}}');
  write('app.test.ts', 'console.log(order.amount);');
  const compare = (file: string) => JSON.parse(runCraftCb(['contracts', file, root], root).output);
  assert.equal(compare('order.proto').changes.length, 2);
  assert.match(JSON.stringify(compare('order.proto').consumers), /app.test.ts/);
  assert.equal(compare('order.schema.json').changes.length, 3);
  assert.equal(compare('api.graphql').changes.length, 1);
  assert.equal(compare('db.sql').changes.length, 2);
  assert.equal(compare('openapi.json').changes.length, 1);
  assert.equal(compare('empty.proto').status, 'unresolved');
  write('order.proto', 'message A { int32 x = 1; int32 x = 2; }');
  assert.equal(compare('order.proto').status, 'unresolved');
  write('openapi.json', '{"properties":{"key":{"$ref":"X"}}}');
  assert.equal(compare('openapi.json').status, 'unresolved');
  write('openapi.json', '{');
  assert.equal(compare('openapi.json').status, 'unresolved');
  assert.equal(compare('missing.proto').status, 'unresolved');
  assert.equal(compare('../app.ts').status, 'unresolved');
});

test('nested schemas, array items and deleted files retain field-level impact', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const file = 'order.schema.json';
  const name = path.join(root, file);
  const write = (schema: unknown) => fs.writeFileSync(name, JSON.stringify(schema));
  const compare = (...args: string[]) => JSON.parse(runCraftCb(['contracts', file, root, ...args], root).output);
  const schema = (type: string) => ({
    definitions: { Details: { properties: { ext: { type } } } },
    properties: {
      lines: { type: 'array', items: { type: 'object', properties: { sku: { type } } } },
      address: { properties: { zip: { type } } },
    },
  });
  git('init', '-q');
  write(schema('string'));
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=local', 'commit', '-qm', 'fixture');
  write(schema('number'));
  fs.writeFileSync(path.join(root, 'consumer.ts'), 'const zip = order.lines[0].sku;');
  assert.deepEqual(compare().changes.map((c: { field: string }) => c.field), ['Details.ext', 'root.lines[].sku', 'root.address.zip']);
  assert.equal(compare('--max', '1').consumers[0].truncated, true);
  write({ properties: {}, required: 'bad' });
  assert.equal(compare().status, 'unresolved');
  let deep = {};
  for (let i = 0; i < 34; i++) deep = { properties: { child: { type: 'object', ...deep } } };
  write(deep);
  assert.equal(compare().status, 'unresolved');
  fs.unlinkSync(name);
  assert.equal(compare().deleted, true);
  assert.equal(compare().changes.length, 5);
  git('add', '-u');
  assert.equal(compare().deleted, true);
  fs.writeFileSync(name, 'a'.repeat(1200000));
  assert.equal(compare().status, 'unresolved');
});

test('bounded schema composition compares referenced files at each Git version', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const write = (file: string, value: object) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  const file = 'order.schema.json';
  const base = (type: string) => write('shared.schema.json', { defs: { Order: { properties: { amount: { type } }, required: ['amount'] } } });
  const ref = { $ref: 'shared.schema.json#/defs/Order' };
  const local = { $ref: '#/definitions/Local' };
  const schema = { definitions: { Local: { properties: { sku: { type: 'string' } } } },
    properties: { details: { allOf: [ref, local] } } };
  git('init', '-q');
  base('string');
  write(file, schema);
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=local', 'commit', '-qm', 'fixture');
  base('number');
  fs.writeFileSync(path.join(root, 'consumer.test.ts'), 'const x = order.details.amount;');
  const compare = () => JSON.parse(runCraftCb(['contracts', file, root], root).output);
  assert.equal(compare().changes[0].field, 'root.details.amount');
  assert.deepEqual(compare().consumers[0].tests, ['consumer.test.ts']);
  for (const item of [{}, { allOf: [ref, ref] }, { $ref: '#/none' }, { $ref: 'other.schema.json#/x' },
    { $ref: '../shared.schema.json#/defs/Order' }, { oneOf: [] }, { $ref: '#/properties/details' }]) {
    write(file, { properties: { details: item } });
    assert.equal(compare().status, 'unresolved');
  }
  const many: Record<string, unknown> = {};
  for (let i = 0; i < 16; i++) {
    const name = 'part' + i + '.schema.json';
    write(name, { part: { type: 'string' } });
    many['k' + i] = { $ref: name + '#/part' };
  }
  write(file, { properties: many });
  assert.equal(compare().status, 'unresolved');
});

test('architecture checks explicit forbidden directory edges and identifies unscanned languages', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'ui'));
  fs.writeFileSync(path.join(root, 'ui/module.ts'), "import '../store/a'; import './view'; require('../store/b');");
  fs.writeFileSync(path.join(root, 'ui/main.go'), 'package main');
  fs.writeFileSync(path.join(root, 'root.ts'), "import './store/c';");
  const check = (...args: string[]) => runCraftCb(['architecture', 'ui', ...args], root);
  assert.equal(check('../bad').exitCode, 1);
  const report = JSON.parse(check('store', '--max', '1').output);
  assert.deepEqual(report.candidates, [{ file: 'ui/module.ts', target: 'store/a' }]);
  assert.equal(report.unresolved, 1);
  assert.equal(report.truncated, true);
  assert.equal(JSON.parse(check('store').output).candidates.length, 2);
});

import { execFileSync } from 'node:child_process';
import { inspectProject } from '../profile.ts';

test('codebase can navigate a specific module or the repository',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'navigate-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  execFileSync('git',['init','-q'],{cwd:root});
  fs.writeFileSync(path.join(root,'README.md'),'project');
  for (const target of ['','module']) assert.ok('knowledge' in inspectProject(root,'profile',target));
});
