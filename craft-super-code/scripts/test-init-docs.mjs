#!/usr/bin/env node
/**
 * test-init-docs.mjs — fixture tests for scripts/init-docs.mjs.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'init-docs.mjs');

class UsageError extends Error {}

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout };
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : 2, stdout: String(err.stdout || '') };
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('test-init-docs.mjs — fixture tests for init-docs.mjs');
    return;
  }
  for (const arg of args) if (arg !== '--verbose') throw new UsageError(`unknown argument: ${arg}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-init-docs-'));
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail || ''}`}`);
  };

  try {
    const fresh = path.join(tmp, 'fresh');
    fs.mkdirSync(fresh, { recursive: true });
    const first = run(['--root', fresh]);
    record('fresh run exits 0', first.code === 0, String(first.code));
    for (const dir of ['docs/domain', 'docs/data', 'docs/architecture', 'docs/adr', 'docs/runbooks']) {
      record(`creates ${dir}`, fs.existsSync(path.join(fresh, dir)));
    }
    record('creates CONTEXT.md', fs.existsSync(path.join(fresh, 'CONTEXT.md')));
    record('creates CONSTRAINTS.md', fs.existsSync(path.join(fresh, 'CONSTRAINTS.md')));
    record('creates docs/README.md', fs.existsSync(path.join(fresh, 'docs', 'README.md')));
    record(
      'does not pre-create generated files',
      !fs.existsSync(path.join(fresh, 'docs', 'data', 'physical-er.md')) &&
        !fs.existsSync(path.join(fresh, 'docs', 'data', 'data-dictionary.md')),
    );
    record(
      'does not pre-create synthesis files',
      !fs.existsSync(path.join(fresh, 'docs', 'domain', 'aggregates.md')) &&
        !fs.existsSync(path.join(fresh, 'docs', 'data', 'logical-er.md')),
    );

    // Idempotent: second run skips existing files and does not overwrite.
    fs.writeFileSync(path.join(fresh, 'CONTEXT.md'), '# 我自己的术语表\n');
    const second = run(['--root', fresh]);
    record('second run exits 0', second.code === 0);
    record(
      'second run preserves CONTEXT.md',
      fs.readFileSync(path.join(fresh, 'CONTEXT.md'), 'utf8') === '# 我自己的术语表\n',
    );

    // policy paths win
    const custom = path.join(tmp, 'custom');
    fs.mkdirSync(path.join(custom, '.super-code'), { recursive: true });
    fs.writeFileSync(
      path.join(custom, '.super-code', 'policy.json'),
      JSON.stringify({ docs: { glossary: 'docs/CONTEXT.md', domain: 'docs/ddd/domain', data: 'docs/ddd/data', architecture: 'docs/arch', adr: 'docs/decisions' } }),
    );
    run(['--root', custom]);
    record('policy glossary path honoured', fs.existsSync(path.join(custom, 'docs', 'CONTEXT.md')));
    record('policy domain path honoured', fs.existsSync(path.join(custom, 'docs', 'ddd', 'domain')));
    record('policy adr path honoured', fs.existsSync(path.join(custom, 'docs', 'decisions')));

    // dry-run writes nothing
    const dry = path.join(tmp, 'dry');
    fs.mkdirSync(dry, { recursive: true });
    const dryRun = run(['--root', dry, '--dry-run']);
    record('dry-run exits 0', dryRun.code === 0);
    record('dry-run writes nothing', !fs.existsSync(path.join(dry, 'docs')) && !fs.existsSync(path.join(dry, 'CONTEXT.md')));

    // missing root is an error
    const missing = run(['--root', path.join(tmp, 'nope')]);
    record('missing root exits 2', missing.code === 2, String(missing.code));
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
    console.error(`test-init-docs: ${err.message}`);
    process.exit(2);
  }
  console.error(`test-init-docs: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
