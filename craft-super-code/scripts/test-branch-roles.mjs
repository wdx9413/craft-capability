import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runWorktreeCli } from './craft-worktree.mjs';
import { hookTask } from './lib/continuity.mjs';
import { resolveBranchDecision, cleanupMergedWorktree } from './lib/git-topology.mjs';

test('repository roles govern promotion, reuse, history and destructive operations', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q', '-b', 'stable');
  git('-c', 'user.name=test', '-c', 'user.email=test', 'commit', '-qm', 'base', '--allow-empty');
  const topology = () => JSON.parse(runWorktreeCli(['topology', '--root', dir, '--json']).output);
  assert.equal(topology().mainBranch, null);
  assert.equal(resolveBranchDecision(dir).action, 'choose');
  git('branch', 'main');
  git('update-ref', 'refs/remotes/origin/stable', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/stable');
  assert.equal(topology().mainBranch, 'stable');
  fs.mkdirSync(path.join(dir, '.craft'));
  const config = (yaml) => fs.writeFileSync(path.join(dir, '.craft/config.yaml'), yaml);
  config(`git:
  branchRoles:
    trunk:
      branch: stable
      purpose: 发布基线
      evidence: team-guide
    test:
      branch: integration
    staging:
      branch: deploy/candidate
    sandbox:
      branch: demo
`);
  fs.writeFileSync(path.join(dir, 'craft-branches.yaml'), `git:
  cleanupOnMainMerge: auto
  workflows:
    docs:
      prefix: unknown
      base: other
      promote: [docs-site]
    feature:
      prefix: disabled
  branchRoles:
    test:
      branch: shared
    canary:
      branch: pilot
`);
  const cfg = topology();
  assert.equal(cfg.branchRoles.canary.source, 'craft-branches.yaml');
  assert.equal(cfg.cleanupOnMainMerge, 'ask');
  assert.equal(cfg.workflows.docs.base, 'stable');
  assert.deepEqual(cfg.workflows.docs.promote, ['docs-site']);
  const linked = path.join(dir, 'linked');
  git('worktree', 'add', '-q', '-b', 'linked', linked);
  const childCfg = JSON.parse(runWorktreeCli(['topology', '--root', linked, '--json']).output);
  assert.equal(childCfg.branchRoles.staging.source, 'primary/.craft/config.yaml');
  assert.ok(childCfg.protectedBranches.includes('pilot'));
  assert.ok(childCfg.protectedBranches.includes('docs-site'));
  assert.ok(cfg.protectedBranches.includes('shared'));
  assert.equal(cfg.branchRoles.trunk.purpose, '发布基线');
  assert.equal(cfg.branchRoles.trunk.evidence, 'team-guide');
  assert.equal(cfg.branchRoles.staging.source, '.craft/config.yaml');
  assert.deepEqual(cfg.workflows.feature.promote, ['integration', 'deploy/candidate', 'stable']);
  assert.ok(cfg.protectedBranches.includes('demo'));
  git('checkout', '-qb', 'deploy/candidate');
  assert.equal(resolveBranchDecision(dir).action, 'create_worktree');
  assert.equal(hookTask(dir, {}, 'open', {}), undefined);
  assert.equal(hookTask(dir, {}, 'open', {}, ['deploy/candidate']), undefined);
  assert.equal(cleanupMergedWorktree(dir, 'demo').action, 'refused');
  const guard = (command) => {
    const result = execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../hooks/bash-guard.mjs')], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, CRAFT_TRACE: 'off' },
      input: JSON.stringify({ cwd: path.join(dir, '.craft'),
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command } }),
    });
    return JSON.parse(result).hookSpecificOutput?.permissionDecision;
  };
  assert.equal(guard('git -C'), undefined);
  assert.equal(guard('git -c a=b push -f origin stable'), 'deny');
  assert.equal(guard('git --no-pager reset --hard'), 'deny');
  assert.equal(guard('git reset --hard'), 'deny');
  assert.equal(guard('git push -f origin HEAD:refs/heads/demo'), 'deny');
  assert.equal(guard('git push --force-with-lease=stable origin stable'), 'deny');
  assert.equal(guard('git push -f'), 'deny');
  assert.equal(guard('git push -f origin HEAD'), 'deny');
  assert.equal(guard('git push origin +HEAD'), 'deny');
  assert.equal(guard('git -C .. push -f origin demo'), 'deny');
  assert.equal(guard('git -C.. reset --hard'), 'deny');
  assert.equal(guard('git push -f origin main'), 'deny');
  fs.writeFileSync(path.join(dir, '.craft/config.local.yaml'), 'git:\n  mainBranch: alternate\n');
  assert.equal(topology().mainBranch, 'alternate');
  assert.ok(topology().protectedBranches.includes('stable'));
  config('git:\n  workflows:\n    feature:\n      promote: [old-target]\n    docs:\n      base: stable\n');
  fs.writeFileSync(path.join(dir, '.craft/config.local.yaml'),
    'git:\n  workflows:\n    feature:\n      promote: [new-target]\n');
  assert.ok(topology().protectedBranches.includes('old-target'));
  assert.deepEqual(topology().workflows.feature.promote, ['new-target']);
  config('git:\n  branchRoles:\n    staging:\n      branch: ../invalid\n');
  assert.match(runWorktreeCli(['topology', '--root', dir]).output, /Invalid git/u);
  assert.equal(guard('git push -f origin demo'), 'deny');
  config('git:\n  branchRoles: invalid\n');
  assert.equal(runWorktreeCli(['topology', '--root', dir]).exitCode, 1);
  config('git:\n  branchRoles: [trunk]\n');
  assert.equal(runWorktreeCli(['topology', '--root', dir]).exitCode, 1);
  config('git:\n  branchRoles:\n    test:\n      branch: int\n      purpose: [invalid]\n');
  assert.equal(runWorktreeCli(['topology', '--root', dir]).exitCode, 1);
  fs.writeFileSync(path.join(dir, 'craft-branches.yaml'), 'git:\n  workflows:\n    -bad: 1\n');
  assert.equal(runWorktreeCli(['topology', '--root', dir]).exitCode, 1);
  fs.unlinkSync(path.join(dir, 'craft-branches.yaml'));
  config('bad yaml');
  assert.equal(runWorktreeCli(['topology', '--root', dir]).exitCode, 1);
  const many = Array.from({ length: 33 }, (_, i) => `    role${i}: bad`);
  config(['git:', '  branchRoles:', ...many].join('\n'));
  assert.equal(runWorktreeCli(['topology', '--root', dir]).exitCode, 1);
});
