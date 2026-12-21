import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { writeTaskState } from './lib/task-state.mjs';
import { decideWriteGuard } from '../hooks/write-guard.mjs';
import { matchesBaselineMap, readBaseline } from './lib/source-baseline.mjs';

const first = { id: 'a', acceptance: ['查询'], scopeFiles: ['app.js'] };
const second = { id: 'b', acceptance: ['保存'], scopeFiles: ['app.js', 'save.js'] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (value) => fs.writeFileSync(path.join(root, 'source.json'), value);
  return { root, write };
}

test('compare both directions without duplicating shared paths or exposing source data', (t) => {
  const { root, write } = fixture(t);
  const read = (file = 'source.json', cases = ['查询'], files = ['app.js']) =>
    readBaseline(root, file, cases, files);
  for (const data of ['x', '{}', '[]', '[null]', 'x'.repeat(262145)]) {
    write(data);
    assert.throws(() => read());
  }
  for (const item of [{ id: '' }, { id: 0 }, { id: ' a' }, { acceptance: [] }, { acceptance: false },
    { scopeFiles: ['../app.js'] }, { scopeFiles: ['app.js', 'app.js'] }]) {
    write(JSON.stringify([{ ...first, ...item }]));
    assert.throws(() => read());
  }
  write(JSON.stringify([first, first]));
  assert.throws(() => read(), /标识/u);
  write(JSON.stringify([first]));
  for (const file of ['.', '../outside.json', path.join(root, 'source.json'), 'other.json']) {
    assert.throws(() => read(file));
  }
  fs.symlinkSync('source.json', path.join(root, 'link.json'));
  assert.throws(() => read('link.json'));
  assert.throws(() => read('source.json', ['查询', '保存']), /场景/u);
  assert.throws(() => read('source.json', ['查询'], ['app.js', 'save.js']), /范围/u);
  write(JSON.stringify([first, second]));
  assert.throws(() => read(), /场景/u);
  assert.throws(() => read('source.json', ['保存', '查询']), /范围/u);
  const baseline = read('source.json', ['保存', '查询'], ['save.js', 'app.js']);
  assert.equal(baseline.count, 2);
  assert.doesNotMatch(JSON.stringify(baseline), /保存/u);
});

test('approved source is inherited and a change blocks both planning and delivery', (t) => {
  const { root, write } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'feature');
  write(JSON.stringify([first]));
  fs.copyFileSync(path.join(root, 'source.json'), path.join(root, 'copy.json'));
  fs.writeFileSync(path.join(root, '.gitignore'), 'source.json');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=fixture', 'commit', '-qm', 'init');
  const cli = (name, args, code = 0) => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, `${name}.mjs`),
      ...args, '--task-id', 'source', '--json'], { cwd: root, encoding: 'utf8', env: { ...process.env, SC_SESSION_ID: 'dev' } });
    assert.equal(result.status, code, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const plan = (args, code) => cli('classify',
    ['--gate', 'plan', '--mode', 'auto', '--files', 'app.js', ...args], code);
  const flag = '--requirements-file';
  const initial = plan([flag, 'source.json', '--acceptance', '查询']);
  assert.equal(initial.requirementsBaseline.count, 1);
  assert.equal(plan([]).planHash, initial.planHash);
  assert.equal(plan([flag, 'copy.json'], 1).action, 'WAIT_PLAN');
  assert.equal(plan([]).requirementsBaseline.file, 'source.json');
  assert.equal(cli('craft-delivery', ['advance']).action, 'requirements');
  const guard = () => decideWriteGuard({ cwd: root,
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: path.join(root, 'app.js') } }, { env: { SC_TASK_ID: 'source' } });
  assert.match(guard().hookSpecificOutput.permissionDecisionReason, /请先完成/u);
  write(JSON.stringify([first], null, 2));
  assert.match(guard().hookSpecificOutput.permissionDecisionReason, /原始需求清单/u);
  assert.equal(cli('craft-delivery', ['advance']).action, 'revise_scope');
  assert.equal(plan([], 1).action, 'WAIT_PLAN');
  const newHash = plan(['--approve-plan']).planHash;
  assert.notEqual(newHash, initial.planHash);
  assert.equal(cli('craft-delivery', ['advance']).action, 'requirements');
  fs.unlinkSync(path.join(root, 'source.json'));
  assert.equal(cli('craft-delivery', ['advance']).action, 'revise_scope');
  assert.equal(plan([], 1).action, 'BLOCKED');
  assert.equal(cli('classify', ['--gate', 'acceptance', '--mode', 'auto', '--files',
    'app.js', '--verify-exit', '0', flag, 'copy.json'], 1).action, 'BLOCKED');
  assert.equal(plan([flag, 'copy.json', '--approve-plan']).requirementsBaseline.file, 'copy.json');
  const scope = ['app.js', 'save.js', 'test-query.js', 'test-save.js'];
  write(JSON.stringify([
    { ...first, scopeFiles: ['app.js', 'test-query.js'] },
    { ...second, scopeFiles: ['save.js', 'test-save.js'] },
  ]));
  const args = [flag, 'source.json', '--acceptance', '查询,保存', '--files', scope.join(',')];
  plan([...args, '--approve-plan']);
  const next = () => cli('craft-delivery', ['advance']);
  const outcomes = [{ id: 'all',
    goal: '查询和保存',
    scenarios: ['查询', '保存'],
    files: scope,
    needs: [],
    check: '从入口查询并回读' }];
  for (const name of ['requirements', 'design', 'outcomes']) {
    const { stage } = next();
    assert.equal(stage.stage, name);
    const data = { stage: name,
      binding: stage.binding,
      result: 'pass',
      evidence: stage.criteria.map((title) => `${title} 查询和保存个人订单并校验权限`) };
    if (name === 'outcomes') data.outcomes = outcomes;
    cli('craft-delivery', ['stage', '--actor', 'dev', '--data', JSON.stringify(data)]);
  }
  for (const file of scope) fs.writeFileSync(path.join(root, file), 'export const ok = true;');
  const links = ['查询', '保存'].map((item, index) => ({ item,
    files: [scope[1 - index]],
    tests: [scope[2 + index]],
    entry: '接口',
    expected: '结果正确' }));
  const map = () => cli('craft-delivery', ['map', '--actor', 'dev', '--data', JSON.stringify(links)]);
  map();
  assert.equal(next().action, 'map');
  [links[0].files, links[1].files] = [links[1].files, links[0].files];
  map();
  assert.equal(next().action, 'verify');
});

test('direct state updates retain the source in the plan hash', (t) => {
  const { root, write } = fixture(t);
  write(JSON.stringify([first]));
  const requirementsBaseline = readBaseline(root, 'source.json', ['查询'], ['app.js']);
  const plan = { taskId: 'fixture', acceptanceItems: ['查询'], scopeFiles: ['app.js'] };
  const initial = writeTaskState(root, { ...plan, requirementsBaseline });
  assert.equal(writeTaskState(root, plan).planHash, initial.planHash);
});

test('per-case scopes allow shared files but reject exchanged tests', () => {
  const rows = [{ ...first, scopeFiles: ['app.js', 'test-read.js'] },
    { ...second, scopeFiles: ['app.js', 'test-write.js'] }];
  const mapping = [{ item: '查询', files: ['app.js'], tests: ['test-read.js'] },
    { item: '保存', files: ['app.js'], tests: ['test-write.js'] }];
  assert.equal(matchesBaselineMap(rows, mapping), true);
  mapping[0].tests = ['test-write.js'];
  assert.equal(matchesBaselineMap(rows, mapping), false);
  rows.push({ ...first, id: 'shared', scopeFiles: ['test-write.js'] });
  assert.equal(matchesBaselineMap(rows, mapping), true);
});
