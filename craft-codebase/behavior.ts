import type { DatabaseSync } from 'node:sqlite';
import { behaviorIndex, parameterHops } from './behavior-index.ts';
import { repositoryFiles } from './repository-files.ts';

const configs = new Set(['toml', 'yaml', 'yml']);
const supported = new Set(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'java', ...configs]);
const testPath = /(?:Test\.java$|\.(?:test|spec)\.[tj]sx?$|(?:^|\/)test_.*\.py$|_test\.(?:py|go)$|(?:^|\/)(?:tests?|__tests__)\/)/iu;
const identifiers = /[\w$]+(?:\.[\w$]+)*/gu;
const declaration = /\b(?:function|def|func)\s+([\w$]+)|^\s*(?:(?:public|private|protected|static|final|async)\s+)*[\w<>]+\s+([\w$]+)\s*\([^)]*\)\s*\{/u;
const stateChange = /([\w$.]+)\s*(={1,3})\s*(['"]?[\w$.:-]+['"]?)/u;
const assignment = /([\w$.]+)\s*:?=(?!=|>)(.*)/u;
const rules = [
  ['guard', /\b(?:if|elif|switch|case|while)\b/u],
  ['exception', /\b(?:throw|raise|panic)\b/u],
  ['storage', /\b(?:save|insert|persist|update|write)\s*\(/iu],
  ['message', /\b(?:send|publish|emit|enqueue)\s*\(/iu],
  ['return', /\breturn\b/u],
  ['dynamic', /\b(?:getattr|invoke|Reflect|MethodByName)\b/u],
] as const;

const domainRules = [
  ['permission', /permission|authorize|hasRole|canAccess|accessDenied/iu],
  ['approval', /approv|reject|audit|review/iu],
  ['idempotency', /idempoten|dedup|putIfAbsent|setnx/iu],
  ['recovery', /retry|rollback|compensat|backoff/iu],
  ['consistency', /transaction|commit|compareAndSet|for update/iu],
  ['feature', /featureFlag|toggle|enabled|rollout|experiment/iu],
  ['calculation', /(?:amount|price|quantity|count|total|fee).*[+*/%-]/iu],
  ...rules.slice(2, 4), rules[5],
] as const;

export interface Event {
  fields?: string[];
  rules?: string[];
  path: string;
  line: number;
  kind: string;
  originLine: number;
  guardLine?: number;
}

// Bounded line-level candidates. Only follow local assignments in source order.
// Origin and guard lines are navigation hints, never proof of reachability.
export function behavior(db: DatabaseSync, root: string, mode: string, target: string, limit = 50) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw Error('Invalid traversal limit');
  if (!/^[\w$-]{1,128}(?:\.[\w$-]{1,128}){0,7}$/u.test(target)) throw Error('Expected a field or symbol');
  const domain = mode === 'domain';
  const trackStates = domain || mode === 'state';
  const repo = repositoryFiles(root);
  const { byName, report } = behaviorIndex(db, repo.files, target, limit);
  const calls: Array<{ path: string; line: number; name: string; position: number }> = [];
  const unsupported = new Set<string>();
  const tests = new Set<string>();
  const events: Event[] = [];
  const nodes = new Map<string, number>();
  const transitions: Array<{ path: string; line: number; from?: number; to: number }> = [];
  let truncated = false;
  for (const file of repo.files) {
    if (!file.content.includes(target)) continue;
    if (!supported.has(file.language)) {
      unsupported.add(file.language);
      continue;
    }
    const aliases = new Map<string, number>();
    let from: number | undefined;
    let guardLine: number | undefined;
    let inFunction = false;
    let line = 0;
    for (const raw of file.content.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
      line++;
      if (raw[0].length > 4096) {
        truncated = true;
        aliases.clear();
        continue;
      }
      const source = raw[0].trim();
      if (/^(?:\/\/|#|\/\*|\*)/u.test(source)) continue;
      const code = domain ? source.replace(/"[^"]*"|'[^']*'|\x60[^\x60]*\x60|\/\/.*|#.*/gu, ' ') : source;
      const entry = declaration.exec(code);
      if (entry) {
        aliases.clear();
        guardLine = undefined;
        from = undefined;
        inFunction = mode === 'flow' && (entry[1] || entry[2]) === target;
      }
      const assign = assignment.exec(source);
      const tokens = code.match(identifiers) ?? [];
      const direct = tokens.some((token) => token === target || token.endsWith(`.${target}`)) ||
        (mode === 'config-impact' && source.split(/[:=]/u, 1)[0].trim() === target);
      const rhs = assign ? assign[2].match(identifiers) ?? [] : tokens;
      const origin = rhs.map((token) => aliases.get(token)).find((value) => value !== undefined);
      if (assign) aliases.delete(assign[1]);
      const rule = rules.find(([, regex]) => regex.test(code))?.[0];
      if (!direct && !origin && !(inFunction && rule)) continue;
      if (events.length >= limit) {
        truncated = true;
        break;
      }
      const originLine = direct ? line : origin ?? line;
      if (assign && mode === 'dataflow' && (origin || rhs.some((token) => token === target || token.endsWith(`.${target}`)))) {
        aliases.set(assign[1], originLine);
      }
      if (mode === 'dataflow') {
        for (const match of source.matchAll(/([\w$]+)\s*\(([^()]*)\)/gu)) {
          for (const [position, arg] of match[2].split(',').entries()) {
            const name = arg.trim();
            if (name !== target && !name.endsWith(`.${target}`) && !aliases.has(name)) continue;
            if (calls.length <= limit) {
              calls.push({ path: file.path, line, name: match[1], position });
            }
          }
        }
      }
      if (rule === 'guard') guardLine = line;
      let kind: string = rule ?? 'reference';
      if (entry) kind = 'entry';
      else if (configs.has(file.language)) kind = 'configuration';
      else if (assign && !rule) kind = trackStates ? 'transition' : 'transform';
      if (trackStates) {
        const change = stateChange.exec(source);
        if (change && (change[1] === target || change[1].endsWith(`.${target}`))) {
          const key = `${change[1]}:${change[3]}`;
          const value = nodes.get(key) ?? nodes.size + 1;
          nodes.set(key, value);
          if (change[2] === '=') transitions.push({ path: file.path, line, from, to: value });
          else from = value;
        }
      }
      if (testPath.test(file.path)) tests.add(file.path);
      const event: Event = { path: file.path, line, kind, originLine, guardLine };
      if (domain) {
        event.fields = [...new Set(tokens.filter(token =>
          token === target || token.endsWith('.' + target)))];
        event.rules = domainRules.filter(([, pattern]) => pattern.test(code)).map(([name]) => name);
      }
      events.push(event);
    }
  }
  const edges = parameterHops(repo.files, byName, calls, limit);
  return { transitions,
    graph: { ...report, ...edges, truncated: report.truncated || edges.truncated },
    status: events.length ? 'partial' : 'unresolved',
    confidence: 'lexical-candidate',
    events,
    tests: [...tests],
    unsupported: [...unsupported],
    truncated,
    state: repo.state,
    omitted: repo.omitted };
}
