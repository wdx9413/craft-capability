import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeTaskState } from './lib/task-state.mjs';
import { businessImpact, proposeTests } from './lib/scoped-impact.mjs';

test('local and joint mapping resolve only approved paths, not raw text or acceptance', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'business-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const event = "emit('privateMarker');";
  const fixture = (name, file, body) => {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    const git = (...args) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'work');
    fs.writeFileSync(path.join(cwd, file), body);
    fs.writeFileSync(path.join(cwd, 'unapproved.js'), event);
    git('add', '.');
    git('-c', 'user.name=fixture', '-c', 'user.email=test-local', 'commit', '-qm', 'privateMarker');
    return cwd;
  };
  const src = 'service.ts';
  const spec = 'orders.test.ts';
  const a = fixture('a', src, '// old');
  const b = fixture('b', spec, [
    'subscribe("privateMarker");', 'fetch("/status");', 'const q = "select * from orders";',
    "if (status === 'PAID') {}", 'status: string;',
  ].join('\n'));
  const approve = (cwd, scopeFiles, approvePlan) => writeTaskState(cwd, {
    taskId: 'sample', scopeFiles, mode: 'manual', acceptanceItems: ['joint'],
  }, { approvePlan });
  approve(a, [src], true);
  approve(b, [spec], false);
  fs.writeFileSync(path.join(a, src), [
    event, '@GetMapping("/status")', 'const q = "update orders set";',
    "if (status == 'PAID') {}", 'status: string;',
  ].join('\n'));
  const plan = { repositories: ['b', 'a'].map((name) => ({ name, task: 'sample', needs: [] })),
    contract: { repository: 'b', item: 'joint' } };
  const joint = (mode) => {
    const cmd = path.join(import.meta.dirname, 'craft-delivery.mjs');
    const child = spawnSync(process.execPath, [cmd, 'joint', '--json', '--data', JSON.stringify(plan)], {
      cwd: root, env: { ...process.env, SC_TEST_IMPACT: mode }, encoding: 'utf8',
    });
    assert.equal(child.status, 3, child.stderr);
    assert.ok(!child.stdout.includes('privateMarker'));
    return JSON.parse(child.stdout);
  };
  const pending = joint('on').business;
  assert.ok(pending.partial);
  assert.equal(pending.links.length, 0);
  approve(b, [spec], true);
  const report = joint('on');
  const { links, history } = report.business;
  const kinds = links.map((link) => link.kind).sort();
  assert.deepEqual(kinds, ['api', 'field', 'message', 'rule', 'storage']);
  assert.ok(links.every(({ refs }) => refs.length === 2 && refs[0].test && refs[1].changed));
  assert.match(history[0].commits[0], /^[a-f0-9]{40,64}$/u);
  assert.equal(history[0].repo, 1);
  const off = joint('off');
  assert.equal(off.binding, report.binding);
  assert.equal(off.business.status, 'disabled');
  const local = proposeTests(a, [src, 'unapproved.js'], [src]).business;
  assert.equal(local.links[0].kind, 'message');
  assert.equal(local.partial, false);
  assert.equal(proposeTests(a, ['missing.ts'], []).status, 'partial');
});

test('unsupported, absent, oversized and truncated sources surface incomplete evidence', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'limits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const scan = (scope) => businessImpact([{ root, scope, changed: scope }]);
  const file = 'service.ts';
  const write = (body) => fs.writeFileSync(path.join(root, file), body);
  assert.ok(scan(['absent.sql', 'unsupported.png']).partial);
  write('x'.repeat(262145));
  assert.ok(scan([file]).partial);
  write('// comment\n'.repeat(2049));
  assert.ok(scan([file]).partial);
  write("emit('x')\n".repeat(33));
  assert.ok(scan([file]).partial);
  write(Array.from({ length: 513 }, (_, n) => `emit('x${n}')`).join('\n'));
  assert.ok(scan([file]).partial);
  assert.ok(scan(Array(102).fill(file)).partial);
});
