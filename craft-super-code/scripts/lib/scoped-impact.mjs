import { semanticImpact } from '../../../craft-codebase/semantic.mjs';
import { focusContext } from '../../../craft-slim/focus.mjs';
import { execFileSync } from 'node:child_process';
import { readEvidence } from './report.mjs';
import { findContracts } from '../../../craft-codebase/business.mjs';
import { lineage } from '../../../craft-codebase/lineage.mjs';
import fs from 'node:fs';
import { detectLanguage, defaultStructuralBackend, stripCCommentsPreservingLines } from '../../../craft-codebase/structural-parser.ts';
import { safePath } from './tool-cli.mjs';

const testFile = /(?:Test\.java$|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$|(?:^|\/)(?:test[_-]|(?:tests?|__tests__)\/))/iu;

// Keep automatic planning local to the approved files. Never load the user's modules.
export function proposeTests(root, scope, changed, options = {}) {
  if (process.env.SC_TEST_IMPACT === 'off') return { status: 'disabled' };
  const names = new Set();
  const sources = [];
  const consumers = [];
  const tests = [];
  const candidates = [];
  const indirect = [];
  let partial = scope.length > 100;
  let remaining = 2 * 1024 * 1024;
  for (const file of scope.slice(0, 100)) {
    const language = detectLanguage(file);
    if (!language) continue;
    try {
      const full = safePath(root, file);
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.size > Math.min(remaining, 262144)) {
        partial = true;
        continue;
      }
      remaining -= stat.size;
      const source = fs.readFileSync(full, 'utf8');
      sources.push({ index: scope.indexOf(file), source, changed: changed.includes(file) });
      const code = language === 'python' ? source : stripCCommentsPreservingLines(source);
      const masked = code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`\n]*`|#.*/gu, ' ');
      const parsed = defaultStructuralBackend.parse(file, masked, language);
      if (testFile.test(file)) tests.push({ file, parsed });
      else if (changed.includes(file)) {
        for (const symbol of parsed.symbols) names.add(symbol.name);
      } else consumers.push(parsed);
    } catch {
      partial = true;
    }
  }
  // A shared symbol name is only a hint, never proof of execution or a grant of scope.
  const references = (parsed, targets) => parsed.references.some(ref => targets.has(ref.symbolName));
  const callers = new Set();
  for (const parsed of consumers) {
    // Codebase emits declarations and references in source order.
    const lines = parsed.references.filter(ref => names.has(ref.symbolName)).map(ref => ref.line);
    let cursor = 0;
    for (const symbol of parsed.symbols) {
      while (lines[cursor] < symbol.startLine) cursor++;
      if (lines[cursor] <= symbol.endLine) callers.add(symbol.name);
    }
  }
  for (const { file, parsed } of tests) {
    if (references(parsed, names)) candidates.push(file);
    else if (references(parsed, callers)) indirect.push(file);
  }
  const fields = lineage(sources);
  const business = businessImpact([{ root, scope, changed }], options);
  return { advisory: true,
    business,
    fields,
    status: partial || fields.truncated ? 'partial' : 'scoped',
    candidates: [...candidates, ...indirect].sort(),
    indirect: indirect.sort() };
}

// Repositories are indexed in input order, never by wave or discovery order.
export function businessImpact(repos, options = {}) {
  if (process.env.SC_TEST_IMPACT === 'off') return { status: 'disabled' };
  const files = [];
  const history = [];
  let historyPartial = false;
  let partial = false;
  let remaining = 2 * 1024 * 1024;
  let attempts = 0;
  let scanned = 0;
  for (const [repo, slice] of repos.entries()) {
    if (!Array.isArray(slice?.scope)) {
      partial = true;
      continue;
    }
    const { root, scope, changed } = slice;
    for (const [index, file] of scope.entries()) {
      if (++scanned > 100) {
        partial = true;
        break;
      }
      try {
        const language = detectLanguage(file);
        if (!language && !/\.sql$/iu.test(file)) {
          partial = true;
          continue;
        }
        const source = readEvidence(root, file, Math.min(262144, remaining));
        remaining -= Buffer.byteLength(source);
        const edited = changed.includes(file);
        files.push({ repo, index, source, language, changed: edited, test: testFile.test(file) });
        if (!edited) continue;
      } catch {
        partial = true;
        continue;
      }
      if (++attempts > 8) {
        historyPartial = true;
        continue;
      }
      try {
        const commits = execFileSync('git', ['--literal-pathspecs', 'log', '--no-show-signature',
          '--format=%H', '-2', '--', file], {
          cwd: root,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
          encoding: 'utf8',
          timeout: 350,
          maxBuffer: 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        }).split('\n').filter((sha) => /^[a-f0-9]{40,64}$/u.test(sha));
        history.push({ repo, index, commits });
      } catch {
        historyPartial = true;
      }
    }
  }
  const evidence = findContracts(files.map(({ repo, index, source, changed, test }) =>
    ({ repo, index, source, changed, test })));
  const semantic = semanticImpact(files, options.seeds);
  semantic.partial ||= partial;
  const focus = options.focus === false ? undefined : focusContext(files, semantic, options, repos.length === 1 ? 'map' : 'joint');
  return { semantic,
    focus,
    advisory: true,
    confidence: 'candidate',
    partial: semantic.partial || evidence.partial || historyPartial,
    historyPartial,
    links: evidence.links,
    history };
}
