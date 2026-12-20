import { lineage } from '../../../craft-codebase/lineage.mjs';
import fs from 'node:fs';
import { detectLanguage, defaultStructuralBackend, stripCCommentsPreservingLines } from '../../../craft-codebase/structural-parser.ts';
import { safePath } from './tool-cli.mjs';

const testFile = /(?:Test\.java$|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$|(?:^|\/)(?:test[_-]|(?:tests?|__tests__)\/))/iu;

// Keep automatic planning local to the approved files. Never load the user's modules.
export function proposeTests(root, scope, changed) {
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
  return { advisory: true, fields, status: partial || fields.truncated ? 'partial' : 'scoped', candidates: [...candidates, ...indirect].sort(), indirect: indirect.sort() };
}
