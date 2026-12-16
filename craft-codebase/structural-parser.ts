/**
 * Zero-dependency 4-language structural parser (Java, TS/JS, Python, Go) with
 * pluggable backend seam for optional Tree-sitter integration.
 *
 * Extracts declaration skeletons with exact `startLine-endLine`, full signature,
 * contiguous leading doc comments + annotations/decorators (`docStartLine`),
 * and call/type reference sites for millisecond SQLite WAL caching.
 */
import path from "node:path";

export type SupportedLanguage = "java" | "typescript" | "javascript" | "python" | "go";

export type SymbolCategory = "class" | "interface" | "record" | "struct" | "enum" | "type" | "method" | "function" | "constructor";

export interface ParsedSymbol {
  readonly name: string;
  readonly kind: SymbolCategory;
  readonly startLine: number;
  readonly endLine: number;
  readonly docStartLine: number;
  readonly signature: string;
}

export interface ParsedReference {
  readonly symbolName: string;
  readonly line: number;
  readonly snippet: string;
}

export interface ParsedFile {
  readonly language: SupportedLanguage;
  readonly symbols: readonly ParsedSymbol[];
  readonly references: readonly ParsedReference[];
}

export interface StructuralParserBackend {
  readonly name: string;
  parse(filePath: string, content: string, language: SupportedLanguage): ParsedFile;
}

export function detectLanguage(filePath: string): SupportedLanguage | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".java") return "java";
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") return "typescript";
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") return "javascript";
  if (ext === ".py") return "python";
  if (ext === ".go") return "go";
  return null;
}

/** Walk upward from `startLine` (1-based) to include contiguous annotations/decorators & doc comments. */
export function expandLeadingContext(lines: readonly string[], startLine: number, language: SupportedLanguage): number {
  let idx = Math.max(0, startLine - 1);
  let inBlockComment = false;
  while (idx > 0) {
    const prev = lines[idx - 1]!.trim();
    if (inBlockComment) {
      idx -= 1;
      if (prev.startsWith("/*")) inBlockComment = false;
      continue;
    }
    if (prev === "") break;
    if (language === "python") {
      if (prev.startsWith("@") || prev.startsWith("#")) { idx -= 1; continue; }
      break;
    }
    if (prev.startsWith("@") || prev.startsWith("//") || prev.startsWith("*")) {
      idx -= 1;
      continue;
    }
    if (prev.endsWith("*/")) {
      idx -= 1;
      if (!prev.startsWith("/*")) inBlockComment = true;
      continue;
    }
    if (prev.startsWith("/*")) {
      idx -= 1;
      continue;
    }
    break;
  }
  return idx + 1;
}

function findBraceBlockEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    let quote: string | null = null;
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c]!;
      const next = line[c + 1];
      if (quote) {
        if (ch === "\\" && c + 1 < line.length) { c += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "\"" || ch === "'" || ch === "`") { quote = ch; continue; }
      if (ch === "{") { depth += 1; seenOpen = true; }
      else if (ch === "}") {
        depth -= 1;
        if (seenOpen && depth <= 0) return i + 1;
      }
    }
    if (!seenOpen && line.trim().endsWith(";")) return i + 1;
  }
  return startIdx + 1;
}

function findPythonBlockEnd(lines: readonly string[], startIdx: number): number {
  const baseLine = lines[startIdx]!;
  const baseIndent = baseLine.length - baseLine.trimStart().length;
  let end = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent <= baseIndent) break;
    end = i + 1;
  }
  return end;
}

function cleanSignature(line: string): string {
  return line.trim().replace(/\s*\{\s*$/u, "").replace(/\s*:\s*$/u, "").replace(/\s+/gu, " ");
}

const JAVA_TYPE_RE = /^\s*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed)\s+)*(class|interface|record|enum)\s+([A-Za-z_][\w$]*)/u;
const JAVA_METHOD_RE = /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default)\s+)+(?:<[^>]+>\s+)?(?:[\w$<>,.?[\]\s]+?\s+)?([A-Za-z_][\w$]*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\s*(?:\{|;)?\s*$/u;
const JAVA_CONTROL = new Set(["if", "for", "while", "switch", "catch", "try", "else", "return", "new", "throw", "synchronized"]);

const TS_DECL_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/u;
const TS_ARROW_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/u;
const TS_METHOD_RE = /^\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]+>)?\s*\([^)]*\)\s*(?::[^{;]+)?\s*\{/u;
const TS_CONTROL = new Set(["if", "for", "while", "switch", "catch", "function", "constructor", "return", "super"]);

const PY_CLASS_RE = /^\s*class\s+([A-Za-z_]\w*)/u;
const PY_DEF_RE = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/u;

const GO_TYPE_RE = /^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/u;
const GO_FUNC_RE = /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/u;

const CALL_TOKEN_RE = /\b([A-Za-z_$][\w$]*)\s*\(/gu;
const SKIP_CALLS = new Set([
  "if", "for", "while", "switch", "catch", "return", "throw", "new", "typeof", "super", "this",
  "function", "class", "def", "func", "import", "from", "require", "print", "println", "len", "make", "append",
]);

function extractReferences(lines: readonly string[], declNamesByLine: ReadonlyMap<number, ReadonlySet<string>>): ParsedReference[] {
  const refs: ParsedReference[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const declaredHere = declNamesByLine.get(lineNo);
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    const seenOnLine = new Set<string>();
    for (const match of raw.matchAll(CALL_TOKEN_RE)) {
      const name = match[1]!;
      if (SKIP_CALLS.has(name) || name.length < 2 || seenOnLine.has(name) || declaredHere?.has(name)) continue;
      seenOnLine.add(name);
      refs.push({ symbolName: name, line: lineNo, snippet: trimmed.slice(0, 120) });
    }
  }
  return refs;
}

/** Built-in zero-dependency structural parser for Java, TS/JS, Python, and Go. */
export function parseSourceStructure(filePath: string, content: string, language?: SupportedLanguage): ParsedFile {
  const lang = language ?? detectLanguage(filePath);
  if (!lang) throw new Error(`unsupported language for ${filePath}`);
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  const symbols: ParsedSymbol[] = [];
  const declNamesByLine = new Map<number, Set<string>>();
  const recordDecl = (lineNo: number, name: string): void => {
    const set = declNamesByLine.get(lineNo) ?? new Set<string>();
    set.add(name);
    declNamesByLine.set(lineNo, set);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    const lineNo = i + 1;

    if (lang === "java") {
      const typeMatch = line.match(JAVA_TYPE_RE);
      if (typeMatch) {
        const kind = typeMatch[1] as SymbolCategory;
        const name = typeMatch[2]!;
        symbols.push({ name, kind, startLine: lineNo, endLine: findBraceBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
        continue;
      }
      const methodMatch = line.match(JAVA_METHOD_RE);
      if (methodMatch && !JAVA_CONTROL.has(methodMatch[1]!)) {
        const name = methodMatch[1]!;
        const kind: SymbolCategory = /^[A-Z]/u.test(name) ? "constructor" : "method";
        symbols.push({ name, kind, startLine: lineNo, endLine: findBraceBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
      }
      continue;
    }

    if (lang === "typescript" || lang === "javascript") {
      const declMatch = line.match(TS_DECL_RE);
      if (declMatch) {
        const kind = declMatch[1] as SymbolCategory;
        const name = declMatch[2]!;
        symbols.push({ name, kind, startLine: lineNo, endLine: findBraceBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
        continue;
      }
      const arrowMatch = line.match(TS_ARROW_RE);
      if (arrowMatch) {
        const name = arrowMatch[1]!;
        symbols.push({ name, kind: "function", startLine: lineNo, endLine: findBraceBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
        continue;
      }
      const methodMatch = line.match(TS_METHOD_RE);
      if (methodMatch && !TS_CONTROL.has(methodMatch[1]!)) {
        const name = methodMatch[1]!;
        symbols.push({ name, kind: "method", startLine: lineNo, endLine: findBraceBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
      }
      continue;
    }

    if (lang === "python") {
      const clsMatch = line.match(PY_CLASS_RE);
      if (clsMatch) {
        const name = clsMatch[1]!;
        symbols.push({ name, kind: "class", startLine: lineNo, endLine: findPythonBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
        continue;
      }
      const defMatch = line.match(PY_DEF_RE);
      if (defMatch) {
        const name = defMatch[1]!;
        const isMethod = (line.length - line.trimStart().length) > 0;
        symbols.push({ name, kind: isMethod ? "method" : "function", startLine: lineNo, endLine: findPythonBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
      }
      continue;
    }

    if (lang === "go") {
      const typeMatch = line.match(GO_TYPE_RE);
      if (typeMatch) {
        const name = typeMatch[1]!;
        const kind = typeMatch[2] as SymbolCategory;
        symbols.push({ name, kind, startLine: lineNo, endLine: findBraceBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
        continue;
      }
      const funcMatch = line.match(GO_FUNC_RE);
      if (funcMatch) {
        const name = funcMatch[1]!;
        const isMethod = /^\s*func\s*\(/u.test(line);
        symbols.push({ name, kind: isMethod ? "method" : "function", startLine: lineNo, endLine: findBraceBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        recordDecl(lineNo, name);
      }
    }
  }

  return { language: lang, symbols, references: extractReferences(lines, declNamesByLine) };
}

export const defaultStructuralBackend: StructuralParserBackend = {
  name: "craft-structural-v1",
  parse: (filePath, content, language) => parseSourceStructure(filePath, content, language),
};
