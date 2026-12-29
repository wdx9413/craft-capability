import { admissible } from './document-sources.ts';
import { normalizeFact } from './context-cli-store.ts';

type Run = (argv: readonly string[], root: string) => { exitCode: number; output: string };
const subjects = new Set(['meeting','requirement','learning','session','project','module','domain','service','directory','file','issue','decision','note']);
const kinds = new Set(['knowledge','memory','experience','notes']);

function field(value: unknown, max = 500): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /^-/u.test(value.trim()) ||
      /[\x00-\x1f]/u.test(value) || !admissible(value)) throw Error('unsafe_or_missing_field');
  return value.trim();
}

// Only the host proposes distilled facts. No transcript, target repository or permission flags.
function prepare(row: unknown, task: string) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('invalid_item');
  const data = row as Record<string, unknown>;
  if (Object.keys(data).some(k => !['member','summary','source','boundary','verify','subject','counterexample','derivesFrom'].includes(k))) throw Error('unknown_field');
  const member = data.member === 'archive' ? 'notes' : field(data.member);
  const summary = field(data.summary, 180);
  const verify = field(data.verify);
  const source = field(data.source);
  const boundary = field(data.boundary);
  const counter = data.counterexample === undefined ? undefined : field(data.counterexample);
  const placeholder = /^(?:已?完成|测试通过|成功|无|待补充|待验证|通过|ok|done|passed|n\/a)[。.!！]?$/iu;
  const facts = [summary,verify,source,boundary,...(counter ? [counter] : [])];
  const keys = facts.map(normalizeFact);
  if (keys.some(k=>!k || placeholder.test(k)) || new Set(keys).size !== keys.length)
    throw Error('unsafe_or_missing_field');
  if (!kinds.has(member)) throw Error('unknown_member');
  const args = member === 'notes' ? ['note','--subject',field(data.subject ?? 'note')] :
    ['upsert','--member',member,'--kind',member === 'experience' ? 'procedure' : 'rule'];
  if (member === 'notes' ? !subjects.has(args[2]) : data.subject !== undefined) throw Error('invalid_subject');
  if (data.derivesFrom !== undefined) {
    const parent = field(data.derivesFrom, 128);
    if (!/^[\w][\w.-]*$/u.test(parent) || parent.includes('..')) throw Error('invalid_origin');
    args.push('--derives-from', parent);
  }
  // A known exception describes applicability. Only feedback reports an actual misleading use.
  const applicability = counter ? `${boundary}（不适用情形：${counter}）` : boundary;
  return [...args, '--task', task, '--scope', 'local', '--draft', '--json', '--summary', summary,
    '--conclusion', summary, '--source', task + ' · ' + source, '--boundary', applicability, '--verify', verify];
}

export function collect(input: string, apply: boolean, root: string, run: Run) {
  if (Buffer.byteLength(input) > 65536) throw Error('input_too_large');
  const data = JSON.parse(input);
  if (!data || Object.keys(data).sort().join() !== 'items,task' || !Array.isArray(data.items) ||
      !data.items.length || data.items.length > 12) throw Error('invalid_batch');
  const task = field(data.task, 100);
  if (!/^[\w][\w.-]*$/u.test(task)) throw Error('invalid_task');
  const commands: string[][] = data.items.map((item: unknown) => prepare(item, task));
  // Detect repeated conclusions before the first write, including cross-member copies.
  const conclusions = commands.map(args=>normalizeFact(args[args.indexOf('--summary')+1]));
  if (new Set(conclusions).size !== conclusions.length) throw Error('invalid_duplicate_conclusion');
  if (!apply) return { mode: 'plan', count: commands.length };
  const results = [];
  for (const args of commands) {
    const res = run(args, root);
    let reply;
    try { reply = JSON.parse(res.output); } catch { /* never echo rejected text */ }
    results.push({ status: reply?.status ?? 'failed', id: reply?.entry?.id,
      similar: reply?.similar?.map((item: { id: string }) => item.id) });
    if (res.exitCode) return { mode: 'stopped', results };
  }
  return { mode: 'draft', results };
}
