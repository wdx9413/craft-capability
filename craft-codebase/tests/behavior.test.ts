import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCraftCb } from '../cli.ts';

test('field provenance, state guards, sinks, test hints and limitations through CLI', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'behavior-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q', root]);
  const write = (name: string, content: string) => writeFileSync(join(root, name), content);
  const query = (...args: string[]) => {
    const result = runCraftCb(args, root);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output);
  };
  write('app.ts', [
    'function charge(req) {',
    '  // db.save(req.amount)',
    '  const fee = normalize(req.amount)',
    '  db.save(fee)',
    '  bus.publish(fee)',
    '  fee = 0',
    '  bus.publish(fee)',
    '  return req.amount',
    '}',
  ].join('\n'));
  write('worker.py', 'if order.state == "OPEN":\n    order.state = "DONE"\nraise Error(order.state)');
  write('Main.java', 'if (flags.ENABLED) run();');
  write('service.go', 'fee := req.amount\nsend(fee)');
  write('config.yaml', 'ENABLED: hidden\nfast-mode: yes');
  write('other.rb', 'req.amount');
  write('app.test.js', 'expect(req.amount)');
  const result = query('dataflow', 'req.amount');
  assert.deepEqual(result.events.filter((e: any) => e.path === 'app.ts').map((e: any) => [e.kind, e.line, e.originLine]),
    [['transform', 3, 3], ['storage', 4, 3], ['message', 5, 3], ['return', 8, 8]]);
  assert.deepEqual(result.tests, ['app.test.js']);
  assert.deepEqual(result.unsupported, ['rb']);
  assert.equal(result.events.find((e: any) => e.path === 'service.go' && e.line === 2).kind, 'message');
  assert.equal(query('dataflow', 'req.amount', '--max', '1').truncated, true);
  const states = query('state', 'state').events;
  assert.deepEqual(states.map((e: any) => e.kind), ['guard', 'transition', 'exception']);
  assert.equal(states[1].guardLine, 1);
  assert.deepEqual(query('state', 'state').transitions, [{ path: 'worker.py', line: 2, from: 1, to: 2 }]);
  write('more.py', 'if state == "X":\n    state = "X"');
  assert.equal(query('state', 'state').transitions[0].from, query('state', 'state').transitions[0].to);
  assert.equal(query('config-impact', 'fast-mode').events[0].kind, 'configuration');
  const config = query('config-impact', 'ENABLED');
  assert.deepEqual(config.events.map((e: any) => e.kind), ['guard', 'configuration']);
  assert.doesNotMatch(JSON.stringify(config), /hidden/);
  assert.equal(query('dataflow', 'absent').status, 'unresolved');
  assert.equal(runCraftCb(['dataflow', '.*'], root).exitCode, 1);
  assert.equal(runCraftCb(['state', 'x', '--max', '0'], root).exitCode, 1);
  write('app.ts', 'function charge(req) {\n  return req.amount\n}');
  write('app.ts', `function charge(req) {\n\n${' '.repeat(4100)}\n  return req.amount\n}`);
  write('Payment.java', 'public int charge(int value) {\n return value;\n}');
  const business = query('flow', 'charge').behavior;
  assert.deepEqual(business.events.map((event: any) => event.kind), ['entry', 'return', 'entry', 'return']);
  assert.equal(business.truncated, true);
  write('app.ts', 'req.amount = []');
  assert.equal(query('dataflow', 'req.amount').events.find((e: any) => e.path === 'app.ts').kind, 'transform');
  assert.equal(query('dataflow', 'amount').events.some((e: any) => e.kind === 'storage'), false);
});

test('contract consumers include mapped wire fields and primitive type risks', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const peer = mkdtempSync(join(tmpdir(), 'peer-'));
  t.after(() => rmSync(peer, { recursive: true, force: true, maxRetries: 5 }));
  for (const dir of [root, peer]) execFileSync('git', ['init', '-q', dir]);
  const schema = join(root, 'item.schema.json');
  writeFileSync(schema, JSON.stringify({ properties: { price: { type: 'string' }, deleted: { type: 'string' } } }));
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'base']);
  writeFileSync(schema, JSON.stringify({ properties: { price: { type: 'number' } } }));
  writeFileSync(join(peer, 'service.go'), 'Price string `json:"price,omitempty"`\nArchived string `json:"deleted"`');
  writeFileSync(join(peer, 'app.ts'), 'interface Product {\nprice?: number;\nprice: Money;\nignored: number;');
  const report = (...args: string[]) => JSON.parse(runCraftCb(['contracts', 'item.schema.json', peer, ...args], root).output);
  writeFileSync(join(peer, 'z.rb'), 'print(price)');
  writeFileSync(join(peer, 'z.py'), 'print(price)');
  writeFileSync(join(peer, 'worker.py'), 'class Model:\n    fee: float | None = Field(alias="price")');
  writeFileSync(join(peer, 'worker.java'), 'class Model {\n  @JsonProperty("price")\n  private String fee;\n}');
  const [app, service, java, python] = report().consumers[0].candidates;
  assert.equal(java.bindings[0].wire, 'price');
  assert.equal(java.bindings[0].risk, 'type-mismatch');
  assert.equal(python.bindings[0].member, 'fee');
  assert.equal(python.bindings[0].optional, true);
  assert.equal(python.bindings[0].risk, 'shape-match');
  assert.deepEqual(app.bindings.map((b: any) => b.risk), ['shape-match', 'unknown']);
  assert.equal(app.bindings[0].optional, true);
  assert.equal(service.bindings[0].member, 'Price');
  assert.equal(service.bindings[0].risk, 'type-mismatch');
  assert.equal(service.bindings[1].risk, 'removed');
  assert.equal(report('--max', '1').consumers[0].truncated, true);
  writeFileSync(schema, JSON.stringify({ properties: { price: { type: 'integer' } } }));
  assert.equal(report().consumers[0].candidates[0].bindings[0].risk, 'shape-match');
});

test('contracts preserve hyphenated aliases across four consumer languages', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wire-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const peer = join(root, 'peer');
  for (const dir of [root, peer]) execFileSync('git', ['init', '-q', dir]);
  const schema = join(root, 'item.schema.json');
  writeFileSync(schema, JSON.stringify({ properties: { 'item-id': { type: 'integer' } } }));
  execFileSync('git', ['-C', root, 'add', 'item.schema.json']);
  execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'base']);
  writeFileSync(schema, JSON.stringify({ properties: { 'item-id': { type: 'string' } } }));
  writeFileSync(join(peer, 'item.go'), 'ID int `json:"item-id,omitempty"`');
  writeFileSync(join(peer, 'item.java'), '@JsonProperty("item-id")\nprivate String id;');
  writeFileSync(join(peer, 'item.py'), 'id: int = Field(alias="item-id")');
  writeFileSync(join(peer, 'item.ts'), 'interface Item {\n  "item-id"?: string;\n}');
  writeFileSync(join(peer, 'other.ts'), 'const diff = item-id; const other = "other-name";');
  const result = runCraftCb(['contracts', 'item.schema.json', peer], root);
  assert.equal(result.exitCode, 0, result.output);
  const { candidates } = JSON.parse(result.output).consumers[0];
  assert.deepEqual(candidates.map((c: any) => [c.path, c.bindings[0].wire, c.bindings[0].risk]), [
    ['item.go', 'item-id', 'type-mismatch'],
    ['item.java', 'item-id', 'shape-match'],
    ['item.py', 'item-id', 'type-mismatch'],
    ['item.ts', 'item-id', 'shape-match'],
  ]);
});

test('named contract paths follow unique TypeScript members and retain source locations', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'named-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const peer = join(root, 'consumer');
  for (const dir of [root, peer]) execFileSync('git', ['init', '-q', dir]);
  const schema = (type: string, legacy: object) => JSON.stringify({ components: { schemas: {
    Order: { properties: {
      billing: { properties: { status: { type }, ...legacy } },
      shipping: { properties: { status: { type: 'string' } } },
    } },
  } } });
  const file = join(root, 'openapi.json');
  writeFileSync(file, schema('string', { legacy: { type: 'string' } }));
  execFileSync('git', ['-C', root, 'add', 'openapi.json']);
  execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'base']);
  writeFileSync(file, schema('number', {}));
  const write = (name: string, text: string) => writeFileSync(join(peer, name), text);
  write('order.ts', 'export interface Order { billing: Bill; shipping: Address }');
  write('bill.ts', 'export type Bill = {\n  status?: string;\n  legacy: string;\n};');
  write('address.ts', 'interface Address { status: string }');
  write('other.py', 'status: str');
  const report = (...args: string[]) => JSON.parse(runCraftCb(['contracts', 'openapi.json', peer, ...args], root).output).consumers[0];
  const result = report();
  assert.deepEqual(result.candidates.map((row: any) => row.path), ['bill.ts']);
  const [status, legacy] = result.candidates[0].bindings;
  assert.equal(status.field, 'Order.billing.status');
  assert.equal(status.risk, 'type-mismatch');
  assert.equal(status.optional, true);
  assert.equal(legacy.risk, 'removed');
  assert.deepEqual(status.sources.map((row: any) => [row.path, row.line]), [['order.ts', 1], ['bill.ts', 2]]);
  assert.match(status.sources[1].digest, /^[a-f0-9]{64}$/u);
  assert.equal(report('--max', '1').truncated, true);
  write('bill.ts', 'export interface Bill { "status": number; check(): void; }');
  assert.equal(report().candidates[0].bindings[0].risk, 'shape-match');
  write('duplicate.ts', 'interface Bill { status: number }');
  assert.deepEqual(report().candidates, []);
  assert.deepEqual(report().unresolvedNamedFields, ['Order.billing.status', 'Order.billing.legacy']);
  write('duplicate.ts', 'type Alias = string;');
  write('order.ts', 'interface Order { billing: Bill[]; shipping: Address }');
  assert.deepEqual(report().candidates, []);
});

test('domain locates field rules, guarded transitions and bounded static evidence', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'domain-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'service.py'), [
    'if order.status == "OPEN" and hasPermission(user):',
    '    order.status = APPROVED',
    '    save(order.status)',
    '    retry(order.status)',
    '    invoke(order.status)',
    '    publish(order.status)',
    '    if idempotency(order.status): pass',
    '    if featureFlag(order.status): pass',
    '    amount = order.price * order.quantity',
    '    if transaction(order.status): pass',
    '    if order.status == "PRIVATE_VALUE": pass',
    '    debug("status = OPEN")',
    '    debug() # status = CANCELLED',
  ].join('\n'));
  const domain = (target: string) => JSON.parse(runCraftCb(['domain', target], root).output);
  const result = domain('status');
  assert.deepEqual(result.transitions, [{ path: 'service.py', line: 2, from: 1, to: 2 }]);
  assert.equal(result.events.length, 10);
  assert.deepEqual(result.events[0].fields, ['order.status']);
  assert.equal(result.events[1].guardLine, 1);
  assert.deepEqual(result.events.flatMap((e: any) => e.rules),
    ['permission', 'approval', 'storage', 'recovery', 'dynamic', 'message', 'idempotency', 'feature', 'consistency']);
  assert.deepEqual(domain('amount').events[0].rules, ['calculation']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_VALUE/);
  assert.equal(domain('missing').status, 'unresolved');
});
