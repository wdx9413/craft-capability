#!/usr/bin/env node
/**
 * test-generate-docs.mjs — fixture tests for scripts/generate-docs.mjs.
 *
 * Zero dependencies. Node.js >= 18.
 *
 * The generator's contract is byte-determinism, so the tests compare bytes
 * rather than parsing. Fixtures live in evals/fixtures/generate-docs/:
 *
 *   schema.sql              valid DDL covering inline PK/UK/FK, a composite
 *                           primary key, a named table-level FK, and a
 *                           nullable FK (1:1) — no clock-dependent output
 *   expected/physical-er.md committed expected ERD
 *   expected/data-dictionary.md
 *   unsupported/schema.ts   must be rejected with exit 2
 *   no-tables/schema.sql        must be rejected with exit 2 (no CREATE TABLE)
 *
 * Usage:
 *   node scripts/test-generate-docs.mjs [--root DIR] [--verbose] [--help]
 *
 * Exit codes: 0 = all pass, 1 = a test failed, 2 = usage/IO error.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const generator = path.join(root, 'scripts', 'generate-docs.mjs');
const fixtures = path.join(root, 'evals', 'fixtures', 'generate-docs');

class UsageError extends Error {}

function usage() {
  return `test-generate-docs.mjs — fixture tests for generate-docs.mjs

Usage:
  node scripts/test-generate-docs.mjs [--verbose] [--help]

Exit codes: 0 pass, 1 failure, 2 usage/IO error.`;
}

function parseArgs(argv) {
  const args = { verbose: false, help: false };
  for (const arg of argv) {
    if (arg === '--verbose') args.verbose = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return args;
}

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [generator, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : 2,
      stdout: err.stdout ? String(err.stdout) : '',
      stderr: err.stderr ? String(err.stderr) : '',
    };
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-gen-docs-'));
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`);
  };

  try {
    // 1. Deterministic generation against the committed expected files.
    const out = path.join(tmp, 'physical-er.md');
    const dict = path.join(tmp, 'data-dictionary.md');
    const fixture = path.join(fixtures, 'schema.sql');
    const generated = run([
      '--root', fixtures, '--source', fixture, '--out', out, '--dict', dict, '--ref', 'fixture-v1',
    ]);
    record('generation exits 0', generated.code === 0, generated.stderr.trim());

    const expectedErd = path.join(fixtures, 'expected', 'physical-er.md');
    const expectedDict = path.join(fixtures, 'expected', 'data-dictionary.md');
    // 生成器固定输出 LF；checkout 可能因 autocrlf 把 expected 变成 CRLF。
    // 比较前归一化换行，避免平台相关的假失败（内容仍逐字比较）。
    const normalize = (text) => text.replace(/\r\n/g, '\n');
    const erdMatches =
      fs.existsSync(out) &&
      fs.existsSync(expectedErd) &&
      normalize(fs.readFileSync(out, 'utf8')) === normalize(fs.readFileSync(expectedErd, 'utf8'));
    record('ERD matches expected bytes', erdMatches, `compare ${out} with ${expectedErd}`);

    const dictMatches =
      fs.existsSync(dict) &&
      fs.existsSync(expectedDict) &&
      normalize(fs.readFileSync(dict, 'utf8')) === normalize(fs.readFileSync(expectedDict, 'utf8'));
    record('dictionary matches expected bytes', dictMatches, `compare ${dict} with ${expectedDict}`);

    // 2. Two runs are byte-identical.
    const out2 = path.join(tmp, 'physical-er-2.md');
    const dict2 = path.join(tmp, 'data-dictionary-2.md');
    run(['--root', fixtures, '--source', fixture, '--out', out2, '--dict', dict2, '--ref', 'fixture-v1']);
    const identical =
      fs.readFileSync(out, 'utf8') === fs.readFileSync(out2, 'utf8') &&
      fs.readFileSync(dict, 'utf8') === fs.readFileSync(dict2, 'utf8');
    record('two runs are byte-identical', identical);

    // 3. --check passes against the same bytes and does not write.
    const before = fs.statSync(out).mtimeMs;
    const check = run([
      '--root', fixtures, '--source', fixture, '--out', out, '--dict', dict, '--ref', 'fixture-v1', '--check',
    ]);
    record('--check exits 0 when up to date', check.code === 0, check.stderr.trim());
    record('--check does not rewrite files', fs.statSync(out).mtimeMs === before);

    // 4. --check exits 1 on a diff.
    fs.writeFileSync(out, '# tampered\n');
    const stale = run([
      '--root', fixtures, '--source', fixture, '--out', out, '--dict', dict, '--ref', 'fixture-v1', '--check',
    ]);
    record('--check exits 1 on a diff', stale.code === 1, `exit ${stale.code}`);
    record('--check leaves the tampered file alone', fs.readFileSync(out, 'utf8') === '# tampered\n');

    // 5. Unsupported sources are rejected, not silently empty.
    const tsSchema = path.join(fixtures, 'unsupported', 'schema.ts');
    const rejected = run(['--root', path.dirname(tsSchema), '--source', tsSchema, '--out', out, '--dict', dict]);
    record('unsupported TypeScript source exits 2', rejected.code === 2, `exit ${rejected.code}`);
    record(
      'unsupported source says why',
      /TypeScript/i.test(rejected.stderr),
      rejected.stderr.trim(),
    );

    // 5b. Prisma schema is now supported and produces tables.
    const prisma = path.join(fixtures, 'prisma', 'schema.prisma');
    const prismaGen = run([
      '--root', fixtures, '--source', prisma, '--out', path.join(tmp, 'prisma-er.md'), '--dict', path.join(tmp, 'prisma-dict.md'),
    ]);
    record('Prisma source generates tables', prismaGen.code === 0, prismaGen.stderr.trim());
    record(
      'Prisma ERD contains model names',
      fs.existsSync(path.join(tmp, 'prisma-er.md')) &&
        /model User|model Post|User \{|Post \{/.test(fs.readFileSync(path.join(tmp, 'prisma-er.md'), 'utf8')),
    );

    // 5c. JSON Schema is now supported and produces tables.
    const jsonSchema = path.join(fixtures, 'json-schema', 'schema.json');
    const jsonGen = run([
      '--root', fixtures, '--source', jsonSchema, '--out', path.join(tmp, 'json-er.md'), '--dict', path.join(tmp, 'json-dict.md'),
    ]);
    record('JSON Schema source generates tables', jsonGen.code === 0, jsonGen.stderr.trim());

    // 5d. GraphQL SDL is a contract view, not a physical schema.
    const graphql = path.join(fixtures, 'graphql', 'schema.graphql');
    const graphqlEr = path.join(tmp, 'graphql-er.md');
    const graphqlGen = run([
      '--root', fixtures, '--source', graphql, '--out', graphqlEr, '--dict', path.join(tmp, 'graphql-dict.md'),
    ]);
    record('GraphQL source generates tables', graphqlGen.code === 0, graphqlGen.stderr.trim());
    const graphqlText = fs.existsSync(graphqlEr) ? fs.readFileSync(graphqlEr, 'utf8') : '';
    record('GraphQL ERD contains entities', /User \{/.test(graphqlText) && /Post \{/.test(graphqlText), graphqlText.slice(0, 200));
    record('GraphQL output is labelled contract view', /contract view from GraphQL\/proto SDL/.test(graphqlText));

    // 5e. protobuf SDL is a contract view, not a physical schema.
    const proto = path.join(fixtures, 'proto', 'schema.proto');
    const protoEr = path.join(tmp, 'proto-er.md');
    const protoGen = run([
      '--root', fixtures, '--source', proto, '--out', protoEr, '--dict', path.join(tmp, 'proto-dict.md'),
    ]);
    record('protobuf source generates tables', protoGen.code === 0, protoGen.stderr.trim());
    const protoText = fs.existsSync(protoEr) ? fs.readFileSync(protoEr, 'utf8') : '';
    record('protobuf ERD contains messages', /User \{/.test(protoText) && /Post \{/.test(protoText), protoText.slice(0, 200));
    record('protobuf id is marked PK', /int64 id PK/.test(protoText), protoText.slice(0, 200));
    record('protobuf output is labelled contract view', /contract view from GraphQL\/proto SDL/.test(protoText));

    // 6. A SQL file with no CREATE TABLE is an error, not an empty document.
    const emptySql = path.join(fixtures, 'no-tables', 'schema.sql');
    const empty = run(['--root', path.dirname(emptySql), '--source', emptySql, '--out', out, '--dict', dict]);
    record('SQL with no CREATE TABLE exits 2', empty.code === 2, `exit ${empty.code}`);

    // 7. --ref changes the header (proves it is an explicit input, not the clock).
    const refOut = path.join(tmp, 'ref.md');
    run(['--root', fixtures, '--source', fixture, '--out', refOut, '--dict', dict2, '--ref', 'abc123']);
    record(
      '--ref is written into the header',
      fs.readFileSync(refOut, 'utf8').includes('at abc123. Do not edit.'),
    );

    // 8. Missing source exits 2.
    const missing = run(['--root', fixtures, '--source', path.join(fixtures, 'nope.sql')]);
    record('missing --source exits 2', missing.code === 2, `exit ${missing.code}`);

    // 9. The mixed dictionary preserves the human semantic section across a
    //    regeneration (this is the property that makes it a "mixed" artifact).
    const mixedDict = path.join(tmp, 'mixed-dictionary.md');
    const fixturePath = path.join(fixtures, 'schema.sql');
    run(['--root', fixtures, '--source', fixturePath, '--out', path.join(tmp, 'mixed-erd.md'), '--dict', mixedDict, '--ref', 'fixture-v1']);
    const humanSection = '\n## 语义（人工维护）\n\nStatus: current\nLast verified: 2026-12-07\nOwner: @data-owner\n\n| 字段 | 业务含义 |\n| --- | --- |\n| customers.email | 登录邮箱，PII |\n';
    const created = fs.readFileSync(mixedDict, 'utf8');
    const humanStart = created.indexOf('## 语义');
    fs.writeFileSync(mixedDict, created.slice(0, humanStart) + humanSection.slice(1));
    run(['--root', fixtures, '--source', fixturePath, '--out', path.join(tmp, 'mixed-erd.md'), '--dict', mixedDict, '--ref', 'fixture-v1']);
    const regenerated = fs.readFileSync(mixedDict, 'utf8');
    record(
      'regeneration preserves the human semantic section',
      regenerated.includes('| customers.email | 登录邮箱，PII |'),
    );
    record(
      'regeneration still owns the structural block',
      regenerated.includes('| customers | email | VARCHAR(320) | no |  | UK |'),
    );
    record(
      'regeneration does not duplicate the semantic section',
      (regenerated.match(/## 语义/g) || []).length === 1,
    );

    // 11. The default --ref is a stable label, so --check stays green across
    //     commits. A commit SHA in the header is the anti-pattern this guards.
    const stableOut = path.join(tmp, 'stable-erd.md');
    const stableDict = path.join(tmp, 'stable-dict.md');
    const firstRun = run(['--root', fixtures, '--source', fixturePath, '--out', stableOut, '--dict', stableDict]);
    record('default ref produces output', firstRun.code === 0, firstRun.stderr.trim());
    record(
      'default ref is not a commit-like value',
      /at schema\. Do not edit\./.test(fs.readFileSync(stableOut, 'utf8')),
    );
    const secondCheck = run(['--root', fixtures, '--source', fixturePath, '--out', stableOut, '--dict', stableDict, '--check']);
    record('default ref keeps --check green on a rerun', secondCheck.code === 0, `exit ${secondCheck.code}`);
    const legacyDict = path.join(tmp, 'legacy-dictionary.md');
    fs.writeFileSync(legacyDict, '# Data dictionary\n\n| table | column |\n| --- | --- |\n| orders | id |\n');
    const legacy = run([
      '--root', fixtures, '--source', fixturePath, '--out', path.join(tmp, 'legacy-erd.md'), '--dict', legacyDict, '--ref', 'fixture-v1',
    ]);
    record('dictionary without markers exits 2', legacy.code === 2, `exit ${legacy.code}`);
    record(
      'markerless refusal names the fix',
      /BEGIN GENERATED/.test(legacy.stderr),
      legacy.stderr.trim(),
    );
    record(
      'markerless dictionary is left untouched',
      fs.readFileSync(legacyDict, 'utf8') === '# Data dictionary\n\n| table | column |\n| --- | --- |\n| orders | id |\n',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`test-generate-docs: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`test-generate-docs: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
