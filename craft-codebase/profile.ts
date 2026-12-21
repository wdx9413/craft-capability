import { knowledgeEntries } from 'craft-common-base/context-assets';
import { posix } from 'node:path';
import { execFileSync } from 'node:child_process';
import { repositoryFiles } from './repository-files.ts';

export function inspectProject(root: string, command: string, target: string, limit = 50) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('expected --max 1..500');
  if (command === 'history') {
    if (!target || target.startsWith('/') || target.split('/').includes('..')) throw new Error('expected relative file');
    return execFileSync('git', ['--literal-pathspecs', 'log', '-n', String(limit), '--format=%H %as', '--', target],
      { cwd: root, encoding: 'utf8', timeout: 3000 }).trim().split('\n').filter(Boolean);
  }
  const repo = repositoryFiles(root, '', undefined, true);
  const languages = new Map<string, number>();
  const modules = new Map<string, number>();
  const contracts: string[] = [];
  const entries: string[] = [];
  const matches: Array<{ file: string; line: number; kind: string }> = [];
  if (command === 'field' && !/^[a-zA-Z_$][\w$]{0,127}$/.test(target)) throw new Error('expected field identifier');
  const pattern = command !== 'field' ? /(?:)/ : new RegExp(`(?<![\\w$])${target.replaceAll('$', '\\$')}(?![\\w$])`);
  const manifests = repo.context_files.map((file) => {
    if (!/(^|\/)package\.json$/.test(file.path)) return { path: file.path };
    try {
      const pkg = JSON.parse(file.content);
      return { path: file.path, scripts: Object.keys(pkg.scripts ?? {}), dependencies: Object.keys(pkg.dependencies ?? {}) };
    } catch { return { path: file.path, unresolved: true }; }
  });
  for (const file of [...repo.files, ...repo.context_files.map((f) => ({ ...f, language: 'manifest' }))]) {
    languages.set(file.language, (languages.get(file.language) ?? 0) + 1);
    const module = file.path.includes('/') ? file.path.split('/')[0] : '.';
    modules.set(module, (modules.get(module) ?? 0) + 1);
    if (/\.(proto|graphql|gql|sql|schema\.json)$|(?:openapi|swagger)\./i.test(file.path)) contracts.push(file.path);
    if (/(?:^|\/)(?:main|index|app|server|cli|__main__)\./i.test(file.path)) entries.push(file.path);
    if (command !== 'field' || matches.length > limit) continue;
    let line = 0;
    for (const text of file.content.split('\n')) {
      line++;
      const match = pattern.exec(text);
      if (!match) continue;
      const tail = text.slice(match.index + target.length);
      let kind = 'reference';
      if (/^\s*=(?!=|>)/.test(tail)) kind = 'possible-write';
      else if (/^\s*\??:/.test(tail)) kind = 'possible-definition';
      matches.push({ file: file.path, line, kind });
      if (matches.length > limit) break;
    }
  }
  const candidates = command === 'field' ? matches : contracts;
  const coverage = { state: repo.state,
    scanned: repo.files.length + manifests.length,
    omitted: repo.omitted + repo.context_files_omitted,
    reasons: repo.omitted_by_reason,
    confidence: 'text-candidates',
    truncated: candidates.length > limit };
  if (command === 'field' || command === 'contracts') return { ...coverage, candidates: candidates.slice(0, limit) };
  return { ...coverage,
    knowledge: knowledgeEntries(root, target ? [target] : [...modules.keys()].slice(0,limit)),
    manifests,
    languages: Object.fromEntries(languages),
    modules: Object.fromEntries(modules),
    entries: entries.slice(0, limit),
    contracts: contracts.slice(0, limit),
    truncated: coverage.truncated || entries.length > limit };
}

// A caller supplies both sides of a forbidden directory dependency.
export function boundary(root: string, from: string, to: string, limit = 50) {
  if (![from, to].every(dir => dir && /^[\w.-]+(?:\/[\w.-]+)*$/u.test(dir) &&
    !dir.split('/').some(segment => segment === '.' || segment === '..')) ||
    !Number.isInteger(limit) || limit < 1 || limit > 500) throw Error('Expected two repo-relative directories and --max 1..500');
  const repo = repositoryFiles(root);
  const candidates = [];
  let scanned = 0;
  let unresolved = 0;
  for (const file of repo.files) {
    if (!file.path.startsWith(from + '/')) continue;
    if (!/^[cm]?[jt]sx?$/u.test(file.language)) {
      unresolved++;
      continue;
    }
    scanned++;
    const imports = /(?:\bfrom\s+|\b(?:import|require)\s*\(?\s*)['"](\.{1,2}\/[^'"\r\n]+)['"]/gu;
    for (const match of file.content.matchAll(imports)) {
      const target = posix.join(posix.dirname(file.path), match[1]);
      if (!target.startsWith(to + '/')) continue;
      if (candidates.length <= limit) candidates.push({ file: file.path, target });
    }
  }
  return {
    from,
    to,
    scanned,
    unresolved,
    omitted: repo.omitted,
    state: repo.state,
    confidence: 'relative-import-candidates',
    truncated: candidates.length > limit,
    candidates: candidates.slice(0, limit),
  };
}
