import { strict as assert } from 'node:assert';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CraftContextStore } from '../context-cli-store.ts';
import { handleContextHookPayload } from '../hook.ts';
import { selectContextProject } from '../project-selection.ts';
import { runCraftCtx } from '../cli.ts';
import { isolateRecovery, recoveryReceipt } from './recovery-fixture.ts';
import { rememberVerification } from '../verification-receipts.ts';

test('a host can bind a parent workspace to exactly one real child repository', t => {
  const top=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'workspace-ctx-')));
  isolateRecovery(t,top);
  t.after(()=>fs.rmSync(top,{recursive:true,force:true}));
  delete process.env.CRAFT_CTX_HOOK_ROOT;
  delete process.env.SC_TASK_ID;
  const workspace=path.join(top,'desk');
  const repos=['one','two'].map(name=>{
    const root=path.join(workspace,name);
    execFileSync('git',['init','-q',root]);
    const store=new CraftContextStore(root);
    const summary='kestrel '+name;
    const note=store.upsert({member:'knowledge',concept:'rule',scopeTier:'local',scopeTag:store.defaultRepoScope,
      summary,sections:{conclusion:summary,boundary:'local',verification:'manual'},verified:true,confirmedByUser:true,tags:[]});
    assert.ok(note.ok);
    return {root,store,id:note.entry!.id};
  });
  const [a,b]=repos;
  const prompt=(cwd:string | undefined, more={})=>handleContextHookPayload({cwd,prompt:'kestrel',session_id:'reading',...more},undefined,'codex');
  assert.deepEqual(prompt(workspace,{projectRoot:a.root}),{});
  for (const invalid of ['one',top,path.join(workspace,'absent'),path.join(top,'data')]) {
    process.env.CRAFT_CTX_HOOK_ROOT=invalid;
    assert.deepEqual(prompt(workspace),{});
  }
  const link=path.join(workspace,'link');
  fs.symlinkSync(a.root,link,'dir');
  process.env.CRAFT_CTX_HOOK_ROOT=link;
  assert.equal(selectContextProject(workspace, link), undefined);
  assert.deepEqual(prompt(workspace),{});
  process.env.CRAFT_CTX_HOOK_ROOT=a.root;
  assert.equal(selectContextProject(workspace, a.root), a.root);
  assert.equal(selectContextProject(b.root, a.root), undefined);
  assert.deepEqual(handleContextHookPayload({ cwd: b.root, prompt: 'kestrel' }, undefined, 'codex'), {});
  assert.deepEqual(prompt(undefined),{});
  assert.deepEqual(prompt(b.root),{});
  assert.deepEqual(prompt(undefined,{workspacePaths:[a.root,b.root]}),{});
  const shown=JSON.stringify(prompt(workspace,{readOnly:true}));
  assert.match(shown,/kestrel one/);
  assert.doesNotMatch(shown,/kestrel two/);
  assert.equal(a.store.pipeline().events.displays,0);
  process.env.CRAFT_CTX_PRIVATE_DIRS=a.root;
  prompt(workspace);
  assert.equal(a.store.pipeline().events.displays,0);
  delete process.env.CRAFT_CTX_PRIVATE_DIRS;
  assert.match(JSON.stringify(prompt(workspace)),/kestrel one/);
  assert.deepEqual(prompt(a.root),{});
  assert.equal(a.store.pipeline().events.displays,1);
  assert.equal(b.store.pipeline().events.displays,0);
  const adopted=runCraftCtx(['use','--root',a.root,'--session','reading','--host','codex','--action','check','--id',a.id],workspace);
  assert.equal(adopted.exitCode,0);
  assert.equal(a.store.pipeline().events.linkedUses,1);
  const other=path.join(top,'unrelated');
  fs.mkdirSync(other);
  assert.deepEqual(prompt(other),{});
  const plain=path.join(workspace,'plain');
  fs.mkdirSync(plain);
  process.env.CRAFT_CTX_HOOK_ROOT=plain;
  assert.deepEqual(prompt(workspace),{});
  process.env.CRAFT_CTX_HOOK_ROOT=a.root;
  execFileSync('git',['init','-q',workspace]);
  assert.deepEqual(prompt(workspace,{session_id:'different'}),{});
});

function workspaceFixture(t: test.TestContext) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-ctx-')));
  isolateRecovery(t, top);
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  for (const key of ['CRAFT_CTX_HOOK_ROOT', 'SC_TASK_ID', 'SC_CONTINUITY', 'CRAFT_CTX_PRIVATE_DIRS', 'CRAFT_CTX_GLOBAL_DIR']) delete process.env[key];
  const desk = path.join(top, 'desk');
  const root = path.join(desk, 'project');
  const sub = path.join(root, 'src');
  execFileSync('git', ['init', '-qb', 'feat/test', root]);
  fs.mkdirSync(sub);
  const store = new CraftContextStore(root);
  const summary = 'kestrel agenda';
  const { entry } = store.upsert({ member: 'knowledge',
    concept: 'rule',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    summary,
    sections: { conclusion: summary, boundary: 'local', verification: 'manual' },
    verified: true,
    confirmedByUser: true,
    tags: [] });
  const id = entry!.id;
  const prompt = (cwd: string) => handleContextHookPayload({ cwd, prompt: 'kestrel', session_id: 'session' }, undefined, 'codex');
  const search = (cwd: string, ...args: string[]) => runCraftCtx(['search', 'kestrel', '--json', ...args], cwd);
  const use = (cwd: string, ...args: string[]) => runCraftCtx(['use', '--id', id, '--action', 'read', '--host', 'codex', '--session', 'session', ...args], cwd);
  return { desk, root, store, sub, id, prompt, search, use };
}

test('parent project selection follows recall into CLI search, adoption and stdin commands', (t) => {
  const { desk, root, store, id, prompt, search, use } = workspaceFixture(t);
  const sibling = path.join(desk, 'sibling');
  execFileSync('git', ['init', '-q', sibling]);
  process.env.CRAFT_CTX_HOOK_ROOT = root;
  assert.match(JSON.stringify(prompt(desk)), /kestrel agenda/);
  assert.equal(JSON.parse(search(desk).output).items[0]?.entry.id, id);
  assert.deepEqual(JSON.parse(search(desk, '--root', sibling).output).items, []);
  assert.equal(search(sibling).exitCode, 2);
  assert.equal(use(desk).exitCode, 0);
  assert.equal(store.pipeline().events.linkedUses, 1);
  const stdin = (args: string[], data: unknown) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../cli.ts'), ...args],
    { cwd: desk, encoding: 'utf8', input: JSON.stringify(data) });
  const batch = { task: 'example', items: [{ member: 'notes', summary: '梳理借阅流程', boundary: '本馆', source: '练习', verify: '回看步骤' }] };
  const check = stdin(['recall-check'], [{ query: 'kestrel', expected: id }]);
  assert.equal(check.status, 0, check.stderr + check.stdout);
  const draft = stdin(['collect', '--apply'], batch);
  assert.equal(draft.status, 0, draft.stderr + draft.stdout);
  assert.equal(store.pipeline().states.draft, 1);
  const explicit = stdin(['collect', '--root', sibling, '--apply'], batch);
  assert.equal(explicit.status, 0, explicit.stderr + explicit.stdout);
  assert.equal(new CraftContextStore(sibling).pipeline().states.draft, 1);
  assert.equal(stdin(['recall-check', '--root', sibling], [{ query: 'kestrel', expected: null }]).status, 0);
  assert.equal(stdin(['collect', '--root', '--apply'], batch).status, 2);
  assert.equal(stdin(['recall-check', '--apply'], []).status, 2);
  process.env.CRAFT_CTX_PRIVATE_DIRS = root;
  assert.equal(use(desk).exitCode, 2);
  assert.equal(stdin(['collect', '--apply'], batch).status, 2);
  assert.equal(search(desk).exitCode, 0);
});

test('hook recall selects the project only once when no live task has the session key', (t) => {
  const { root, sub, store } = workspaceFixture(t);
  const dir = path.join(root, '.git', 'craft');
  fs.mkdirSync(dir, { recursive: true });
  const register = (tasks: unknown[]) => fs.writeFileSync(path.join(dir, 'worktrees.json'), JSON.stringify({ version: 1, tasks }));
  const lease = { key: createHash('sha256').update('session').digest('hex').slice(0, 24), host: 'codex', until: new Date(Date.now() + 60000).toISOString() };
  const task = { taskId: 'task-abc', branch: 'feat/test', worktreePath: root, lease };
  const foreign = { ...task, taskId: 'task-def', lease: { ...lease, key: '0'.repeat(24) } };
  const unbound = { task: undefined, capture: false };
  const before = store.readLocalEvents();
  const spawn = t.mock.method(childProcess, 'spawnSync');
  const exec = t.mock.method(childProcess, 'execFileSync');
  syncBuiltinESMExports();
  try {
    const misses = [[], [foreign], [{ ...task, archivedAt: '2026-01-01' }], [{ ...task, lease: undefined }]];
    const counts = misses.map(tasks => {
      register(tasks);
      assert.deepEqual(store.hookBinding('session', 'codex'), unbound);
      spawn.mock.resetCalls();
      exec.mock.resetCalls();
      assert.deepEqual(handleContextHookPayload({ cwd: root, prompt: 'unrelated', session_id: 'session' }, undefined, 'codex'), {});
      const git = [...spawn.mock.calls, ...exec.mock.calls].filter(call => call.arguments[0] === 'git');
      assert.ok(exec.mock.calls.some(({ arguments: [file, args] }) => file === 'git' && args?.includes('--show-toplevel')));
      return { total: git.length, selections: git.filter(call => call.arguments[1]?.includes('--absolute-git-dir')).length };
    });
    t.diagnostic(`Git calls per miss (empty, foreign, archived, unleased) ${counts.map(c => c.total).join(', ')}`);
    assert.deepEqual(counts.map(c => c.selections), [1, 1, 1, 1]);
  } finally {
    spawn.mock.restore();
    exec.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(store.readLocalEvents(), before);
  for (const tasks of [
    [task, foreign],
    [{ ...task, worktreePath: sub }, foreign],
    [{ ...task, lease: { ...lease, until: '2000-01-01' } }],
    [{ ...task, branch: 'feat/other' }],
  ]) {
    register(tasks);
    assert.deepEqual(store.hookBinding('session', 'codex'), unbound);
  }
  register([task]);
  assert.deepEqual(store.hookBinding('session', 'claude'), unbound);
  assert.deepEqual(store.hookBinding('session', 'codex'), { task: task.taskId, capture: true });
});

test('a subdirectory uses its verified worktree lease and preserves private boundaries', (t) => {
  const { desk, root, sub, store, prompt, use, search } = workspaceFixture(t);
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
  const wt = path.join(desk, 'linked');
  execFileSync('git', ['worktree', 'add', '-qb', 'feat/linked', wt, 'HEAD'], { cwd: root });
  const dir = path.join(root, '.git', 'craft');
  fs.mkdirSync(dir, { recursive: true });
  const lease = { key: createHash('sha256').update('session').digest('hex').slice(0, 24), host: 'codex', until: new Date(Date.now() + 60000).toISOString() };
  const tasks = [{ taskId: 'task-abc', branch: 'feat/test', worktreePath: root, lease }, { taskId: 'task-def', branch: 'feat/linked', worktreePath: wt, lease }];
  fs.writeFileSync(path.join(dir, 'worktrees.json'), JSON.stringify({ version: 1, tasks }));
  assert.equal(new CraftContextStore(sub).sessionTask('session', 'codex'), 'task-abc');
  assert.equal(selectContextProject(sub, root), root);
  assert.match(JSON.stringify(prompt(sub)), /kestrel agenda/);
  assert.equal(store.readLocalEvents().find((e) => e.type === 'display')?.taskId, 'task-abc');
  assert.equal(use(sub, '--task', 'task-abc').exitCode, 0);
  assert.equal(store.pipeline().events.linkedUses, 1);
  process.env.CRAFT_CTX_HOOK_ROOT = root;
  assert.equal(search(sub).exitCode, 0);
  assert.deepEqual(prompt(wt), {});
  process.env.CRAFT_CTX_PRIVATE_DIRS = sub;
  assert.equal(use(sub).exitCode, 2);
  assert.equal(use(sub, '--root', root).exitCode, 2);
  delete process.env.CRAFT_CTX_PRIVATE_DIRS;
  process.env.CRAFT_CTX_HOOK_ROOT = wt;
  assert.equal(selectContextProject(wt, wt), wt);
  assert.equal(selectContextProject(wt, root), undefined);
  assert.deepEqual(prompt(desk), {});
  assert.match(JSON.stringify(prompt(wt)), /kestrel agenda/);
  const linked = new CraftContextStore(wt);
  assert.equal(linked.readLocalEvents().find((e) => e.type === 'display')?.taskId, 'task-def');
  fs.mkdirSync(path.join(wt, 'src'));
  assert.equal(search(path.join(wt, 'src')).exitCode, 0);
  assert.equal(store.pipeline().events.displays, 1);
  const clone = path.join(desk, 'copy');
  fs.mkdirSync(clone);
  fs.copyFileSync(path.join(wt, '.git'), path.join(clone, '.git'));
  process.env.CRAFT_CTX_HOOK_ROOT = clone;
  assert.equal(selectContextProject(clone, clone), undefined);
  assert.equal(search(clone).exitCode, 2);
});

for (const location of ['parent', 'subdirectory']) {
  test('Stop from the ' + location + ' can settle an unobserved gate only for its current owner', (t) => {
    const { desk, root, sub, store, id } = workspaceFixture(t);
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
    process.env.CRAFT_CTX_HOOK_ROOT = root;
    process.env.SC_SESSION_ID = 'session';
    const cwd = location === 'parent' ? desk : sub;
    const dir = path.join(root, '.git', 'craft');
    fs.mkdirSync(dir, { recursive: true });
    const lease = { key: createHash('sha256').update('session').digest('hex').slice(0, 24), host: 'codex', until: new Date(Date.now() + 60000).toISOString() };
    const registry = (gateId?: string) => fs.writeFileSync(path.join(dir, 'worktrees.json'), JSON.stringify({ version: 1,
      tasks: [{ taskId: 'task-abc', branch: 'feat/test', worktreePath: root, lease, gateId }] }));
    registry();
    const taskId = 'repair';
    const tmp = store.runtimeTmpDir();
    const folder = path.join(tmp, 'tasks', taskId);
    fs.mkdirSync(folder, { recursive: true });
    const state = { taskId, branch: 'feat/test', planHash: 'abc123', planVersion: 1 };
    fs.writeFileSync(path.join(tmp, 'task-gate.json'), JSON.stringify(state));
    fs.writeFileSync(path.join(folder, 'state.json'), JSON.stringify(state));
    const use = store.use({ taskId, id, actionId: 'inspect' });
    assert.ok(use.useId);
    rememberVerification(folder, { ...recoveryReceipt(taskId, 'node --test demo.js'),
      ...state,
      ctxUseId: use.useId,
      recovery: undefined,
      recoveredFromFailure: false });
    const stop = (session = 'session') => handleContextHookPayload({ cwd, session_id: session, hook_event_name: 'Stop' }, undefined, 'codex');
    assert.equal(store.sessionTask('session', 'codex'), undefined);
    stop('other');
    process.env.CRAFT_CTX_PRIVATE_DIRS = cwd;
    stop();
    delete process.env.CRAFT_CTX_PRIVATE_DIRS;
    registry('different');
    stop();
    registry();
    process.env.SC_TASK_ID = 'foreign';
    stop();
    delete process.env.SC_TASK_ID;
    process.env.SC_SESSION_ID = 'foreign';
    stop();
    process.env.SC_SESSION_ID = 'session';
    assert.equal(store.pipeline().events.verified, 0);
    assert.deepEqual(stop(), {});
    stop();
    assert.equal(store.pipeline().events.verifiedPass, 1);
    assert.equal(store.pipeline().events.feedback, 1);
    assert.equal(store.sessionTask('session', 'codex'), undefined);
  });
}

test('Git environment, nested repositories and copied worktree pointers cannot redirect selection', (t) => {
  const { desk, root, sub, prompt, search } = workspaceFixture(t);
  process.env.CRAFT_CTX_HOOK_ROOT = root;
  assert.match(JSON.stringify(prompt(sub)), /kestrel agenda/);
  execFileSync('git', ['init', '-q', sub]);
  assert.deepEqual(prompt(sub), {});
  assert.equal(search(sub).exitCode, 2);
  delete process.env.CRAFT_CTX_HOOK_ROOT;
  assert.deepEqual(JSON.parse(search(sub).output).items, []);
  const fake = path.join(desk, 'fake');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, '.git'), 'gitdir: ' + path.join(root, '.git') + '\n');
  process.env.CRAFT_CTX_HOOK_ROOT = fake;
  assert.deepEqual(prompt(fake), {});
  assert.equal(search(fake).exitCode, 2);
  delete process.env.CRAFT_CTX_HOOK_ROOT;
  fs.writeFileSync(path.join(fake, '.git'), 'invalid Git metadata\n');
  assert.equal(search(fake).exitCode, 2);
  execFileSync('git', ['config', 'core.worktree', root], { cwd: sub });
  assert.equal(search(sub).exitCode, 2);
  if (process.platform !== 'win32') {
    const ambiguous = path.join(desk, 'with\nlinebreak');
    execFileSync('git', ['init', '-q', ambiguous]);
    assert.equal(search(ambiguous).exitCode, 2);
  }
  process.env.CRAFT_CTX_HOOK_ROOT = root;
  process.env.GIT_DIR = path.join(sub, '.git');
  process.env.GIT_WORK_TREE = sub;
  assert.deepEqual(prompt(root), {});
  assert.equal(search(root).exitCode, 2);
});

test('automatic and manual retrieval keep the current folder inside the verified project', (t) => {
  const { desk, root, sub, store } = workspaceFixture(t);
  const summary = 'folder reminder';
  const { entry } = store.upsert({ member: 'notes',
    concept: 'rule',
    subjectType: 'directory',
    targetPath: 'src',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    summary,
    sections: { conclusion: summary, boundary: 'local', verification: 'manual' },
    verified: true,
    confirmedByUser: true,
    tags: [] });
  process.env.CRAFT_CTX_HOOK_ROOT = root;
  const query = 'unrelated';
  assert.equal(JSON.parse(runCraftCtx(['search', query, '--json'], sub).output).items[0]?.entry.id, entry!.id);
  assert.deepEqual(JSON.parse(runCraftCtx(['search', query, '--json'], desk).output).items, []);
  const payload = { lastUserInput: query, conversationId: 'ag', workspacePaths: [sub], hookEventName: 'PreInvocation', invocationNum: 0 };
  assert.match(JSON.stringify(handleContextHookPayload(payload, undefined, 'antigravity')), /folder reminder/);
  assert.match(JSON.stringify(handleContextHookPayload({ cwd: sub, prompt: query, sessionId: 'cc' }, undefined, 'claude')), /folder reminder/);
  assert.equal(store.pipeline().events.displays, 2);
});

test('CRAFT_WORKBENCH_TASK_ID stays decoupled from SC_TASK_ID across codex, claude, and antigravity hooks', (t) => {
  const { root, store } = workspaceFixture(t);
  const prevWorkbench = process.env.CRAFT_WORKBENCH_TASK_ID;
  const prevTask = process.env.SC_TASK_ID;
  const prevSession = process.env.SC_SESSION_ID;
  t.after(() => {
    if (prevWorkbench === undefined) delete process.env.CRAFT_WORKBENCH_TASK_ID; else process.env.CRAFT_WORKBENCH_TASK_ID = prevWorkbench;
    if (prevTask === undefined) delete process.env.SC_TASK_ID; else process.env.SC_TASK_ID = prevTask;
    if (prevSession === undefined) delete process.env.SC_SESSION_ID; else process.env.SC_SESSION_ID = prevSession;
  });
  delete process.env.SC_TASK_ID;
  delete process.env.SC_SESSION_ID;
  process.env.CRAFT_WORKBENCH_TASK_ID = 'wb-work-uuid-1234';
  // Without SC_TASK_ID pollution, Workbench-launched sessions bind cleanly across all three hosts.
  for (const host of ['codex', 'claude', 'antigravity'] as const) {
    assert.deepEqual(store.hookBinding(`sess-${host}`, host), { task: undefined, capture: true });
  }
  // A foreign SC_TASK_ID without a matching SC_SESSION_ID is still rejected.
  process.env.SC_TASK_ID = 'wb-work-uuid-1234';
  for (const host of ['codex', 'claude', 'antigravity'] as const) {
    assert.deepEqual(store.hookBinding(`sess-${host}`, host), { task: undefined, capture: false });
  }
  assert.equal(store.repoRoot, root);
});
