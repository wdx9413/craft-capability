import fs from 'node:fs';
import path from 'node:path';
import { rolloverDir } from './continuity.mjs';
import { atomic, digest, directory } from './worktree-snapshot.mjs';

const modes = new Set(['auto','confirm','suggest','off']);
const policyDir = env => rolloverDir(env);
const chainFile = (env,session) => path.join(policyDir(env),'chains',digest(session)+'.json');

// Only the user's private configuration is consulted. Checked-out projects cannot opt themselves in.
export function rolloverPolicy(env, root, task) {
  try {
    const file = path.join(policyDir(env),'policy.json');
    const stat = fs.lstatSync(file,{throwIfNoEntry:false});
    if (stat && (!stat.isFile() || stat.size > 65536)) throw Error('Invalid rollover policy');
    const config = stat ? JSON.parse(fs.readFileSync(file,'utf8')) : {};
    const project = config.projects?.[fs.realpathSync(root)];
    const local = task ? project?.tasks?.[task] : undefined;
    const mode = env.SC_ROLLOVER_MODE ?? local?.mode ?? project?.mode ?? config.mode ?? 'auto';
    const max = local?.maxAutomaticHandoffs ?? project?.maxAutomaticHandoffs ?? config.maxAutomaticHandoffs ?? 3;
    if (!modes.has(mode) || !Number.isSafeInteger(max) || max < 0 || max > 10) throw Error('Invalid policy');
    return {mode,max};
  } catch { return {mode:'confirm',max:0}; }
}

export function automaticPlan(env, root, session, task, progress) {
  const policy = rolloverPolicy(env,root,task);
  if (policy.mode !== 'auto') return {mode:policy.mode, reason:'policy'};
  if (!session || !progress) return {mode:'confirm',reason:'missing_context'};
  const file = chainFile(env,session);
  const prior = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {};
  const scope = digest(JSON.stringify([fs.realpathSync(root),task || '']));
  const chain = prior.scope === scope ? prior : {};
  if ((chain.count ?? 0) >= policy.max) return {mode:'confirm',reason:'chain_limit'};
  if (chain.progress === progress) return {mode:'confirm',reason:'no_progress'};
  return {mode:'auto',scope,count:(chain.count ?? 0)+1,progress};
}

export function rememberChain(env, owner, chain) {
  const file = chainFile(env,owner);
  directory(policyDir(env),'chains');
  atomic(file,JSON.stringify(chain));
}

export function rolloverAdvice(mode) {
  const choices = '使用宿主原生选项「换个会话继续」「继续当前会话」「查看交接详情」。';
  if (mode === 'suggest') return '可回复「换个会话继续」。只建议，不生成快照或启动。';
  if (mode === 'confirm') return '调用 craft-rollover 准备快照，用户确认前不启动。' + choices;
  return '在安全停顿点用 craft-handoff rollover --automatic --host auto --data <包含goal、done、constraints、next的JSON> --json 交接同一任务。完成、独立需求、等待授权、写入或测试未结束时跳过。按宿主权限处理启动，不能自动启动时' +
    choices + '接管确认后显示「打开新会话」，原会话不再执行。';
}
