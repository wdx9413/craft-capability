import { execFileSync } from 'node:child_process';
import { contractGroups } from './business-contracts.ts';
import { compareContract } from './contracts.ts';
import { repositoryFiles } from './repository-files.ts';
import { detectLanguage, parseSourceStructure } from './structural-parser.ts';
import type { DiffImpactOptions } from './structural-index.ts';

const contractFile = /\.(?:proto|graphql|gql|sql|schema\.json)$|(?:openapi|swagger)\.json$/iu;
const testFile = /(?:Test\.java$|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$|(?:^|\/)(?:test[_-]|(?:tests?|__tests__)\/))/iu;
type Evidence = { path: string; line?: number; name: string; basis: string; related?: string };
const kinds = ['symbols', 'contracts', 'fields', 'events', 'tables', 'tests', 'upstream', 'downstream', 'unknown'] as const;
type Kind = typeof kinds[number];

export function businessImpact(root: string, target: string, { baseRef = 'HEAD', staged, maxItems = 50 }: DiffImpactOptions) {
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 500) throw Error('expected --max 1..500');
  const repo = repositoryFiles(root, '', undefined, true);
  const files = [...repo.files, ...repo.context_files.filter(f => contractFile.test(f.path))];
  const paths = (args: string[]) => execFileSync('git', args, { cwd: root, timeout: 3000, encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
  const diff = ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z'];
  const selected = new Set(target ? [target] : paths([...diff, ...(staged ? ['--cached'] : []), baseRef, '--']));
  if (!target && !staged) for (const path of paths(['ls-files', '--others', '--exclude-standard', '-z'])) selected.add(path);
  const dirty = new Set(staged ? paths(diff) : []);
  const evidence = new Map<Kind, Evidence[]>(kinds.map(kind => [kind, []]));
  let omitted = 0;
  const add = (kind: Kind, item: Evidence) => {
    const list = evidence.get(kind)!;
    if (list.length < maxItems) list.push(item);
    else omitted++;
  };
  const names = new Set<string>();
  const sources = files.filter(file => !dirty.has(file.path)).map((file, index) => {
    const language = detectLanguage(file.path);
    const parsed = language && parseSourceStructure(file.path, file.content, language);
    const whole = selected.has(file.path);
    const symbols = parsed?.symbols.filter(sym => whole || sym.name === target || sym.qualifiedName === target) ?? [];
    for (const sym of symbols) {
      names.add(sym.name);
      add('symbols', { path: file.path, line: sym.startLine, name: sym.name, basis: sym.kind });
    }
    const includes = (line: number) => whole || symbols.some(sym => line >= sym.docStartLine && line <= sym.endLine);
    return { index, path: file.path, source: file.content, changed: whole || symbols.length > 0, includes, parsed };
  });
  for (const file of sources) {
    for (const ref of file.parsed?.references ?? []) {
      const item = { path: file.path, line: ref.line, name: ref.symbolName, basis: 'call-name' };
      if (names.has(ref.symbolName)) add(testFile.test(file.path) ? 'tests' : 'upstream', item);
      if (file.includes(ref.line)) add('downstream', item);
    }
  }
  const { groups, partial } = contractGroups(sources.map(({ source, index, changed }) => ({ source, index, repo: 0, changed })), { memberAccess: true });
  const categories: Record<string, Kind> = { api: 'contracts', field: 'fields', member: 'fields', message: 'events', storage: 'tables' };
  for (const { kind, name, refs } of groups) {
    const category = categories[kind];
    if (!category || (name !== target && !refs.some(ref => sources[ref.index].includes(ref.line)))) continue;
    for (const ref of refs) {
      const path = sources[ref.index].path;
      add(testFile.test(path) ? 'tests' : category, { path, line: ref.line, name, basis: kind + '-literal' });
    }
    if (refs.length === 1) add('unknown', { path: sources[refs[0].index].path, name, basis: 'no-known-peer' });
  }
  const providers = [...selected].filter(path => contractFile.test(path) && !dirty.has(path) && (files.some(f => f.path === path) || !target));
  const providerBudget = Math.min(16, maxItems);
  let contractLimited = false;
  for (const path of providers.slice(0, providerBudget)) {
    const report = compareContract(root, path, baseRef, [root], maxItems, repo);
    add('contracts', { path, name: path, basis: report.status });
    if (!('changes' in report) || !report.changes) { add('unknown', { path, name: path, basis: 'contract-unresolved' }); continue; }
    const consumer = report.consumers[0];
    for (const change of report.changes) add('fields', { path, name: change.field, basis: change.issue });
    for (const peer of consumer.candidates) {
      for (const name of peer.fields) add(testFile.test(peer.path) ? 'tests' : 'downstream', { path: peer.path, name, basis: 'field-reference', related: path });
    }
    if (report.truncated || consumer.truncated || consumer.unresolvedNamedFields.length) {
      contractLimited = true;
      add('unknown', { path, name: path, basis: 'incomplete-contract' });
    }
  }
  const result = Object.fromEntries(kinds.map(kind => [kind, Array<Evidence>()])) as Record<Kind, Evidence[]>;
  let returned = 0;
  // Share one budget across categories, including peer sites and test evidence.
  for (let i = 0; i < maxItems; i++) {
    for (const kind of kinds) {
      const item = evidence.get(kind)![i];
      if (!item) continue;
      if (returned === maxItems) omitted++;
      else { result[kind].push(item); returned++; }
    }
  }
  const skipped = Math.max(0, providers.length - providerBudget) + repo.omitted + repo.context_files_omitted + dirty.size;
  return { target: target || null, base: baseRef, scope: target ? 'target' : staged ? 'staged' : 'changes', state: repo.state,
    status: returned ? 'partial' : 'unresolved', confidence: 'static-candidate', runtime: { status: 'not_observed' },
    unknown_consumers: ['dynamic-dispatch', 'outside-selected-files'], ...result,
    budget: { limit: maxItems, returned, omitted, skipped_files: skipped, literal_scan_limited: partial, contract_limited: contractLimited },
    truncated: partial || contractLimited || skipped > 0 || omitted > 0 };
}
