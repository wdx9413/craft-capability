import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compilerImpact } from '../../craft-codebase/compiler.mjs';
import { businessImpact } from './lib/scoped-impact.mjs';

const entry = (index, source, file = `${index}.ts`) =>
  ({ index, repo: 0, language: 'typescript', file, source });
const input = [entry(0, 'export class Hidden { method() {} }', 'lib/item.ts'),
  entry(1, "import { Hidden as Product } from '../lib/item.js';\nnew Product().method();", 'test/unit.js')];

test('TypeScript resolves aliases and methods in memory, even with missing imports', (t) => {
  const files = [...input,
    { ...input[1], repo: 1 },
    entry(2, '/// <reference path="unknown.ts" />\nimport "unknown";\nconst x=1; x; missing;'),
    entry(3, 'let = ;')];
  const reads = ['readFileSync', 'readdirSync', 'statSync', 'existsSync', 'realpathSync'].map((key) =>
    t.mock.method(fs, key, () => { throw new Error('disk read'); }));
  const result = compilerImpact(files, ts);
  assert.equal(result.status, 'scoped');
  assert.ok(result.partial);
  assert.ok(result.edges.some(({ from, to }) =>
    from.index === 0 && to.index === 1 && to.line === 2));
  assert.ok(result.edges.every(({ from, to }) => from.repo === 0 && to.repo === 0));
  assert.doesNotMatch(JSON.stringify(result), /Hidden|item|Product|method/u);
  for (const read of reads) assert.equal(read.mock.callCount(), 0);
});

test('business impact attaches compiler evidence without exposing paths', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compiler-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const { file, source } of input) {
    fs.mkdirSync(path.dirname(path.join(root, file)));
    fs.writeFileSync(path.join(root, file), source);
  }
  const scope = input.map(({ file }) => file);
  const repos = [{ root, scope, changed: [scope[0]] }];
  const { intelligence } = businessImpact(repos, { history: false, typescript: ts });
  assert.ok(intelligence.compiler.edges.length);
  assert.ok(!intelligence.compiler.partial);
  assert.equal(intelligence.affected.length, 2);
  scope.push('unsupported.txt');
  assert.ok(businessImpact(repos, { history: false, typescript: ts }).partial);
  const fallback = businessImpact(repos, { history: false, typescript: {} });
  assert.equal(fallback.intelligence.compiler.status, 'unavailable');
});

test('opt-in loader and bounded scope', (t) => {
  const original = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key === 'CRAFT_TYPESCRIPT'));
  t.after(() => {
    delete process.env.CRAFT_TYPESCRIPT;
    Object.assign(process.env, original);
  });
  delete process.env.CRAFT_TYPESCRIPT;
  assert.equal(compilerImpact(input).status, 'off');
  process.env.CRAFT_TYPESCRIPT = 'on';
  assert.deepEqual(compilerImpact(input), compilerImpact(input, ts));
  const skip = [{ language: 'python' }, entry(0, '', ''), entry(0, '', '../stray.ts'),
    entry(1, ' '.repeat(32769))];
  assert.ok(compilerImpact(skip, ts).partial);
  assert.ok(compilerImpact(Array.from({ length: 33 }, (_, i) => entry(i, '')), ts).partial);
  const large = Array.from({ length: 5 }, (_, i) => entry(i, ' '.repeat(32768)));
  assert.ok(compilerImpact(large, ts).partial);
  assert.ok(compilerImpact([entry(1, 'missing;'.repeat(1025))], ts).partial);
  const many = compilerImpact([entry(1, `const x=1;\n${'x;\n'.repeat(300)}`)], ts);
  assert.equal(many.edges.length, 256);
  assert.ok(many.partial);
});
