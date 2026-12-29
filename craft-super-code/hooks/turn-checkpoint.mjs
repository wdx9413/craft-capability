// Local advisory only. Keep the fast PostToolUse path independent of task discovery.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');
const limit = 50;

export function turnCheckpoint(input, session, env) {
  const tool = input.tool_use_id || input.call_id;
  if (env.SC_TURN_CHECKPOINT === 'off' || typeof input.turn_id !== 'string' || !input.turn_id ||
      typeof tool !== 'string' || !tool) return {};
  try {
    const dir = path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'craft', 'turn-checkpoints');
    const file = path.join(dir, digest(JSON.stringify([session,input.turn_id])));
    const marker = file + '.shown';
    if (fs.existsSync(marker)) return {};
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Append one fixed-size digest per completion. A late event cannot reset
    // another turn. Only the exclusive marker winner may emit a reminder.
    const flags = fs.constants;
    const fd = fs.openSync(file, flags.O_CREAT | flags.O_APPEND | flags.O_RDWR | flags.O_NOFOLLOW, 0o600);
    try {
      if (fs.fstatSync(fd).size >= 65536) return {};
      fs.writeSync(fd, digest(tool) + '\n');
      const buf = Buffer.alloc(Math.min(65536, fs.fstatSync(fd).size));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (new Set(buf.toString('utf8', 0, n).trim().split('\n')).size < limit) return {};
    } finally { fs.closeSync(fd); }
    fs.writeFileSync(marker, '', {flag:'wx',mode:0o600});
    return {hookSpecificOutput: {
      hookEventName:'PostToolUse',
      additionalContext:'本轮已记录 50 次常规工具调用。先核对剩余验收项与新增证据，复用未变化的规则和结果，合并重复查询。缺少必要验证时继续。'
    }};
  } catch { /* advisory only */ }
  return {};
}
