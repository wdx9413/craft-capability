/**
 * Zero-dependency 4-language structural parser (Java, TS/JS, Python, Go) with
 * pluggable backend seam for optional Tree-sitter integration.
 *
 * Extracts declaration skeletons with exact `startLine-endLine`, full signature,
 * contiguous leading doc comments + annotations/decorators (`docStartLine`),
 * import edges, and call/type reference sites for millisecond SQLite WAL caching.
 */
import path from "node:path";

export type SupportedLanguage = "java" | "typescript" | "javascript" | "python" | "go";

export type SymbolCategory = "class" | "interface" | "record" | "struct" | "enum" | "type" | "method" | "function" | "constructor";

export type ImportKind = "es" | "reexport" | "require" | "dynamic" | "python" | "go" | "java";

export interface ParsedSymbol {
  readonly name: string;
  readonly kind: SymbolCategory;
  readonly startLine: number;
  readonly endLine: number;
  readonly docStartLine: number;
  readonly signature: string;
  readonly parentSymbol?: string;
  readonly qualifiedName?: string;
}

export interface ParsedReference {
  readonly symbolName: string;
  readonly line: number;
  readonly snippet: string;
}

export interface ParsedImport {
  readonly target: string;
  readonly kind: ImportKind;
  readonly line: number;
}

export interface ParsedFile {
  readonly language: SupportedLanguage;
  readonly symbols: readonly ParsedSymbol[];
  readonly references: readonly ParsedReference[];
  readonly imports: readonly ParsedImport[];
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

function findBraceBlockEnd(lines: readonly string[], startIdx: number, language: SupportedLanguage): number {
  let depth = 0;
  let seenOpen = false;
  let inBlockComment = false;
  let inBacktick = false;
  const templateExprBraces: number[] = [];

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    let quote: "\"" | "'" | null = null;
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c]!;
      const next = line[c + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          c += 1;
        }
        continue;
      }
      if (quote) {
        if (ch === "\\") {
          c += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (inBacktick) {
        if (language !== "go" && ch === "\\") {
          c += 1;
          continue;
        }
        if (language !== "go" && ch === "$" && next === "{") {
          inBacktick = false;
          templateExprBraces.push(0);
          c += 1;
          continue;
        }
        if (ch === "`") inBacktick = false;
        continue;
      }

      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        c += 1;
        continue;
      }
      if (ch === "\"" || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "`") {
        inBacktick = true;
        continue;
      }
      if (ch === "{") {
        if (templateExprBraces.length > 0) {
          templateExprBraces[templateExprBraces.length - 1]! += 1;
        } else {
          depth += 1;
          seenOpen = true;
        }
      } else if (ch === "}") {
        if (templateExprBraces.length > 0) {
          const top = templateExprBraces[templateExprBraces.length - 1]!;
          if (top > 0) {
            templateExprBraces[templateExprBraces.length - 1] = top - 1;
          } else {
            templateExprBraces.pop();
            inBacktick = true;
          }
        } else {
          depth -= 1;
          if (seenOpen && depth <= 0) return i + 1;
        }
      }
    }
    if (!seenOpen && !inBlockComment && !inBacktick && line.trim().endsWith(";")) return i + 1;
  }
  return startIdx + 1;
}

/** Update Python triple-quoted string state across a single line. */
function scanPythonTripleQuoteState(line: string, current: "\"\"\"" | "'''" | null): "\"\"\"" | "'''" | null {
  let state = current;
  let singleQuote: "\"" | "'" | null = null;
  for (let c = 0; c < line.length; c += 1) {
    const ch = line[c]!;
    if (state) {
      if (ch === "\\") {
        c += 1;
        continue;
      }
      if (line.startsWith(state, c)) {
        state = null;
        c += 2;
      }
      continue;
    }
    if (singleQuote) {
      if (ch === "\\") {
        c += 1;
        continue;
      }
      if (ch === singleQuote) singleQuote = null;
      continue;
    }
    if (ch === "#") break;
    if (line.startsWith("\"\"\"", c)) {
      state = "\"\"\"";
      c += 2;
    } else if (line.startsWith("'''", c)) {
      state = "'''";
      c += 2;
    } else if (ch === "\"" || ch === "'") {
      singleQuote = ch;
    }
  }
  return state;
}

function findPythonBlockEnd(lines: readonly string[], startIdx: number): number {
  const baseLine = lines[startIdx]!;
  const baseIndent = baseLine.length - baseLine.trimStart().length;
  let end = startIdx + 1;
  let tripleQuote: "\"\"\"" | "'''" | null = null;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (tripleQuote) {
      end = i + 1;
      tripleQuote = scanPythonTripleQuoteState(raw, tripleQuote);
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent <= baseIndent) break;
    end = i + 1;
    tripleQuote = scanPythonTripleQuoteState(raw, null);
  }
  return end;
}

function cleanSignature(line: string): string {
  return line.trim().replace(/\s*\{\s*$/u, "").replace(/\s*:\s*$/u, "").replace(/\s+/gu, " ");
}

/** Strip C-style line and block comments while preserving line counts and string literals. */
export function stripCCommentsPreservingLines(content: string): string {
  const out: string[] = [];
  let inBlock = false;
  let quote: "\"" | "'" | "`" | null = null;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (inBlock) {
      if (ch === "\n") {
        out.push("\n");
      } else if (ch === "*" && next === "/") {
        inBlock = false;
        out.push("  ");
        i += 1;
      } else {
        out.push(" ");
      }
      continue;
    }
    if (quote) {
      out.push(ch);
      if (ch === "\\" && i + 1 < content.length) {
        out.push(content[i + 1]!);
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < content.length && content[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      if (i < content.length) out.push("\n");
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      out.push("  ");
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      quote = ch;
    }
    out.push(ch);
  }
  return out.join("");
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

const TS_IMPORT_FROM_RE = /\bimport\s+(?:type\s+)?[^;'"`]+?\s+from\s+["']([^"'\n]+)["']/gu;
const TS_SIDE_EFFECT_IMPORT_RE = /(?:^|[;\n])\s*import\s+["']([^"'\n]+)["']/gu;
const TS_EXPORT_FROM_RE = /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^{};'"]*\})\s+from\s+["']([^"'\n]+)["']/gu;
const TS_REQUIRE_RE = /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/gu;
const TS_DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/gu;
const GO_IMPORT_SINGLE_RE = /^\s*import\s+(?:(?:[A-Za-z_]\w*|_|\.)\s+)?"([^"]+)"/u;
const GO_IMPORT_ENTRY_RE = /^\s*(?:(?:[A-Za-z_]\w*|_|\.)\s+)?"([^"]+)"/u;
const JAVA_IMPORT_RE = /^\s*import\s+(?:static\s+)?([A-Za-z_][\w.*]*)\s*;/u;

/** Extract normalized module imports for TS/JS, Python, Go, and Java. */
export function extractImports(content: string, language: SupportedLanguage): ParsedImport[] {
  const normalized = content.replace(/\r\n/gu, "\n");
  const imports: ParsedImport[] = [];
  const seen = new Set<string>();
  const add = (target: string, kind: ImportKind, line: number): void => {
    const cleaned = target.trim();
    if (!cleaned) return;
    const key = `${line}\0${kind}\0${cleaned}`;
    if (seen.has(key)) return;
    seen.add(key);
    imports.push({ target: cleaned, kind, line });
  };

  if (language === "typescript" || language === "javascript") {
    const stripped = stripCCommentsPreservingLines(normalized);
    const collect = (re: RegExp, kind: ImportKind): void => {
      re.lastIndex = 0;
      for (const m of stripped.matchAll(re)) {
        add(m[1]!, kind, lineNumberAt(stripped, m.index!));
      }
    };
    collect(TS_IMPORT_FROM_RE, "es");
    collect(TS_SIDE_EFFECT_IMPORT_RE, "es");
    collect(TS_EXPORT_FROM_RE, "reexport");
    collect(TS_REQUIRE_RE, "require");
    collect(TS_DYNAMIC_IMPORT_RE, "dynamic");
    return imports.sort((a, b) => a.line - b.line || a.target.localeCompare(b.target));
  }

  if (language === "python") {
    const lines = normalized.split("\n");
    let tripleQuote: "\"\"\"" | "'''" | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]!;
      if (tripleQuote) {
        tripleQuote = scanPythonTripleQuoteState(raw, tripleQuote);
        continue;
      }
      tripleQuote = scanPythonTripleQuoteState(raw, null);
      const code = raw.replace(/#.*$/u, "").trim();
      if (!code) continue;

      const impMatch = code.match(/^import\s+(.+)$/u);
      if (impMatch) {
        for (const part of impMatch[1]!.split(",")) {
          const mod = part.trim().split(/\s+as\s+/u)[0]!.trim();
          if (mod) add(mod, "python", i + 1);
        }
        continue;
      }

      const fromMatch = code.match(/^from\s+(\.+[A-Za-z_][\w.]*|\.+|[A-Za-z_][\w.]*)\s+import\s+(.+)$/u);
      if (fromMatch) {
        const mod = fromMatch[1]!;
        let namesSpec = fromMatch[2]!;
        const startLine = i + 1;
        if (namesSpec.includes("(") && !namesSpec.includes(")")) {
          while (i + 1 < lines.length) {
            i += 1;
            const nextCode = lines[i]!.replace(/#.*$/u, "").trim();
            namesSpec += ` ${nextCode}`;
            if (nextCode.includes(")")) break;
          }
        }
        if (/^\.+$/u.test(mod)) {
          const inner = namesSpec.replace(/[()]/gu, "");
          for (const part of inner.split(",")) {
            const sym = part.trim().split(/\s+as\s+/u)[0]!.trim();
            if (sym && sym !== "*") add(`${mod}${sym}`, "python", startLine);
          }
        } else {
          add(mod, "python", startLine);
        }
      }
    }
    return imports;
  }

  if (language === "go") {
    const lines = stripCCommentsPreservingLines(normalized).split("\n");
    let inImportGroup = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (inImportGroup) {
        if (/^\s*\)/u.test(line)) {
          inImportGroup = false;
          continue;
        }
        const entry = line.match(GO_IMPORT_ENTRY_RE);
        if (entry) add(entry[1]!, "go", i + 1);
        continue;
      }
      if (/^\s*import\s*\(/u.test(line)) {
        inImportGroup = true;
        continue;
      }
      const single = line.match(GO_IMPORT_SINGLE_RE);
      if (single) add(single[1]!, "go", i + 1);
    }
    return imports;
  }

  // Java
  const lines = stripCCommentsPreservingLines(normalized).split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i]!.match(JAVA_IMPORT_RE);
    if (m) add(m[1]!, "java", i + 1);
  }
  return imports;
}

const JAVA_TYPE_RE = /^\s*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed)\s+)*(class|interface|record|enum)\s+([A-Za-z_][\w$]*)/u;
const JAVA_METHOD_WITH_RETURN_RE = /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default)\s+)*(?:<[^>]+>\s+)?([A-Za-z_][\w$<>,.?[\]]*(?:\s*\[\s*\])*)\s+([A-Za-z_][\w$]*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\s*(?:\{|;)\s*$/u;
const JAVA_CTOR_RE = /^\s*(?:(?:public|protected|private)\s+)*([A-Za-z_][\w$]*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\s*\{\s*$/u;
const JAVA_CONTROL = new Set(["if", "for", "while", "switch", "catch", "try", "else", "return", "new", "throw", "synchronized", "assert", "package", "import", "case", "yield"]);

const TS_DECL_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/u;
const TS_ARROW_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/u;
const TS_METHOD_RE = /^\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]+>)?\s*\([^)]*\)\s*(?::[^{;]+)?\s*\{/u;
const TS_CONTROL = new Set(["if", "for", "while", "switch", "catch", "function", "constructor", "return", "super", "else", "try"]);

const PY_CLASS_RE = /^\s*class\s+([A-Za-z_]\w*)/u;
const PY_DEF_RE = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/u;

const GO_TYPE_RE = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]+\]\s*)?(?:=\s*)?(struct|interface|\S+)/u;
const GO_GROUP_TYPE_RE = /^\s*([A-Za-z_]\w*)\s*(?:\[[^\]]+\]\s*)?(?:=\s*)?(struct|interface|\S+)/u;
const GO_FUNC_RE = /^\s*func\s+(?:\(([^)]+)\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/u;

const CALL_TOKEN_RE = /\b([A-Za-z_$][\w$]*)\s*\(/gu;
const SKIP_CALLS = new Set([
  "if", "for", "while", "switch", "catch", "return", "throw", "new", "typeof", "super", "this",
  "function", "class", "def", "func", "import", "from", "require", "print", "println", "len", "make", "append",
]);

/** Join up to `maxLookahead` lines when an opening `(` has not closed on the declaration start line. */
function joinMultiLineHeader(codeLines: readonly string[], startIndex: number, maxLookahead = 8): string {
  const first = codeLines[startIndex]!;
  if (!first.includes("(")) return first;
  let depth = 0;
  for (const ch of first) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
  }
  if (depth <= 0) return first;
  let combined = first.trimEnd();
  const end = Math.min(codeLines.length - 1, startIndex + maxLookahead);
  for (let j = startIndex + 1; j <= end; j += 1) {
    const next = codeLines[j]!.trim();
    if (!next) continue;
    combined += ` ${next}`;
    for (const ch of next) {
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
    }
    if (depth <= 0 && (next.includes("{") || next.endsWith(";") || next.includes("=>") || next.endsWith(")"))) {
      break;
    }
  }
  return combined;
}

function enclosingParent(containers: readonly { name: string; endLine: number }[], lineNo: number): string | undefined {
  for (let k = containers.length - 1; k >= 0; k -= 1) {
    if (lineNo <= containers[k]!.endLine) return containers[k]!.name;
  }
  return undefined;
}

function extractGoReceiverType(receiver: string | undefined): string | undefined {
  if (!receiver) return undefined;
  const parts = receiver.trim().split(/\s+/u);
  const rawType = parts[parts.length - 1] ?? "";
  const cleaned = rawType.replace(/^\*/u, "").replace(/\[.*$/u, "").trim();
  return /^[A-Za-z_]\w*$/u.test(cleaned) ? cleaned : undefined;
}

function extractReferences(
  codeLines: readonly string[],
  rawLines: readonly string[],
  declNamesByLine: ReadonlyMap<number, ReadonlySet<string>>,
  skipLines: ReadonlySet<number>,
): ParsedReference[] {
  const refs: ParsedReference[] = [];
  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    if (skipLines.has(lineNo)) continue;
    const declaredHere = declNamesByLine.get(lineNo);
    const code = codeLines[i]!;
    const trimmedCode = code.trim();
    if (!trimmedCode || trimmedCode.startsWith("//") || trimmedCode.startsWith("#") || trimmedCode.startsWith("*") || trimmedCode.startsWith("/*")) continue;
    const trimmedRaw = (rawLines[i] ?? code).trim();
    const seenOnLine = new Set<string>();
    for (const match of code.matchAll(CALL_TOKEN_RE)) {
      const name = match[1]!;
      if (SKIP_CALLS.has(name) || name.length < 2 || seenOnLine.has(name) || declaredHere?.has(name)) continue;
      seenOnLine.add(name);
      refs.push({ symbolName: name, line: lineNo, snippet: trimmedRaw.slice(0, 120) });
    }
  }
  return refs;
}

/** Built-in zero-dependency structural parser for Java, TS/JS, Python, and Go. */
export function parseSourceStructure(filePath: string, content: string, language?: SupportedLanguage): ParsedFile {
  const lang = language ?? detectLanguage(filePath);
  if (!lang) throw new Error(`unsupported language for ${filePath}`);
  const normalized = content.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  const codeLines = lang === "python" ? lines : stripCCommentsPreservingLines(normalized).split("\n");
  const symbols: ParsedSymbol[] = [];
  const declNamesByLine = new Map<number, Set<string>>();
  const skipRefLines = new Set<number>();
  const containers: Array<{ name: string; endLine: number }> = [];
  const recordDecl = (lineNo: number, name: string): void => {
    const set = declNamesByLine.get(lineNo) ?? new Set<string>();
    set.add(name);
    declNamesByLine.set(lineNo, set);
  };
  const pushSymbol = (sym: Omit<ParsedSymbol, "parentSymbol" | "qualifiedName">, explicitParent?: string): void => {
    const parent = explicitParent ?? (sym.kind === "method" || sym.kind === "constructor" ? enclosingParent(containers, sym.startLine) : undefined);
    symbols.push({
      ...sym,
      ...(parent ? { parentSymbol: parent, qualifiedName: `${parent}.${sym.name}` } : { qualifiedName: sym.name }),
    });
    if (["class", "interface", "record", "struct", "enum"].includes(sym.kind)) {
      containers.push({ name: sym.name, endLine: sym.endLine });
    }
    recordDecl(sym.startLine, sym.name);
  };

  let pyTripleQuote: "\"\"\"" | "'''" | null = null;
  let inGoTypeGroup = false;
  let javaMethodEndLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = codeLines[i]!;
    const lineNo = i + 1;
    if (lang === "python") {
      if (pyTripleQuote) {
        skipRefLines.add(lineNo);
        pyTripleQuote = scanPythonTripleQuoteState(line, pyTripleQuote);
        continue;
      }
      const nextTriple = scanPythonTripleQuoteState(line, null);
      if (nextTriple) {
        skipRefLines.add(lineNo);
        pyTripleQuote = nextTriple;
        continue;
      }
      if (/^\s*(?:"""[\s\S]*"""|'''[\s\S]*''')\s*$/u.test(line)) {
        skipRefLines.add(lineNo);
        continue;
      }
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (lang === "java") {
      const typeMatch = line.match(JAVA_TYPE_RE);
      if (typeMatch) {
        const kind = typeMatch[1] as SymbolCategory;
        const name = typeMatch[2]!;
        pushSymbol({ name, kind, startLine: lineNo, endLine: findBraceBlockEnd(lines, i, lang), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        continue;
      }
      // Do not match method declarations while inside a method/constructor body.
      if (lineNo <= javaMethodEndLine) continue;
      const parent = enclosingParent(containers, lineNo);
      const header = joinMultiLineHeader(codeLines, i);
      if (!header.includes("=") && !trimmed.startsWith("@")) {
        const retMatch = header.match(JAVA_METHOD_WITH_RETURN_RE);
        if (retMatch && !JAVA_CONTROL.has(retMatch[1]!) && !JAVA_CONTROL.has(retMatch[2]!)) {
          const name = retMatch[2]!;
          const endLine = header.trimEnd().endsWith(";") ? lineNo : findBraceBlockEnd(lines, i, lang);
          if (endLine > lineNo) javaMethodEndLine = endLine;
          pushSymbol({ name, kind: "method", startLine: lineNo, endLine, docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(header) });
          continue;
        }
        const ctorMatch = parent ? header.match(JAVA_CTOR_RE) : null;
        if (ctorMatch && ctorMatch[1] === parent && !JAVA_CONTROL.has(ctorMatch[1]!)) {
          const name = ctorMatch[1]!;
          const endLine = findBraceBlockEnd(lines, i, lang);
          if (endLine > lineNo) javaMethodEndLine = endLine;
          pushSymbol({ name, kind: "constructor", startLine: lineNo, endLine, docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(header) });
        }
      }
      continue;
    }

    if (lang === "typescript" || lang === "javascript") {
      const declMatch = line.match(TS_DECL_RE);
      if (declMatch) {
        const kind = declMatch[1] as SymbolCategory;
        const name = declMatch[2]!;
        pushSymbol({ name, kind, startLine: lineNo, endLine: findBraceBlockEnd(lines, i, lang), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        continue;
      }
      const header = joinMultiLineHeader(codeLines, i);
      const arrowMatch = header.match(TS_ARROW_RE);
      if (arrowMatch) {
        const name = arrowMatch[1]!;
        pushSymbol({ name, kind: "function", startLine: lineNo, endLine: findBraceBlockEnd(lines, i, lang), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(header) });
        continue;
      }
      const methodMatch = header.match(TS_METHOD_RE);
      if (methodMatch && !TS_CONTROL.has(methodMatch[1]!)) {
        const name = methodMatch[1]!;
        pushSymbol({ name, kind: "method", startLine: lineNo, endLine: findBraceBlockEnd(lines, i, lang), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(header) });
      }
      continue;
    }

    if (lang === "python") {
      const clsMatch = line.match(PY_CLASS_RE);
      if (clsMatch) {
        const name = clsMatch[1]!;
        pushSymbol({ name, kind: "class", startLine: lineNo, endLine: findPythonBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        continue;
      }
      const defMatch = line.match(PY_DEF_RE);
      if (defMatch) {
        const name = defMatch[1]!;
        const isMethod = (line.length - line.trimStart().length) > 0;
        pushSymbol({ name, kind: isMethod ? "method" : "function", startLine: lineNo, endLine: findPythonBlockEnd(lines, i), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
      }
      continue;
    }

    if (lang === "go") {
      if (/^\s*type\s*\(\s*$/u.test(line)) {
        inGoTypeGroup = true;
        continue;
      }
      if (inGoTypeGroup) {
        if (/^\s*\)\s*$/u.test(line) && !enclosingParent(containers, lineNo)) {
          inGoTypeGroup = false;
          continue;
        }
        if (enclosingParent(containers, lineNo)) continue;
        const groupMatch = line.match(GO_GROUP_TYPE_RE);
        if (groupMatch) {
          const name = groupMatch[1]!;
          const rawKind = groupMatch[2]!;
          const kind: SymbolCategory = rawKind === "struct" || rawKind === "interface" ? rawKind : "type";
          const endLine = rawKind === "struct" || rawKind === "interface" ? findBraceBlockEnd(lines, i, lang) : lineNo;
          pushSymbol({ name, kind, startLine: lineNo, endLine, docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
          continue;
        }
      }
      const typeMatch = line.match(GO_TYPE_RE);
      if (typeMatch) {
        const name = typeMatch[1]!;
        const rawKind = typeMatch[2]!;
        const kind: SymbolCategory = rawKind === "struct" || rawKind === "interface" ? rawKind : "type";
        const endLine = rawKind === "struct" || rawKind === "interface" ? findBraceBlockEnd(lines, i, lang) : lineNo;
        pushSymbol({ name, kind, startLine: lineNo, endLine, docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(line) });
        continue;
      }
      const header = joinMultiLineHeader(codeLines, i);
      const funcMatch = header.match(GO_FUNC_RE);
      if (funcMatch) {
        const receiverType = extractGoReceiverType(funcMatch[1]);
        const name = funcMatch[2]!;
        const isMethod = Boolean(funcMatch[1]);
        pushSymbol(
          { name, kind: isMethod ? "method" : "function", startLine: lineNo, endLine: findBraceBlockEnd(lines, i, lang), docStartLine: expandLeadingContext(lines, lineNo, lang), signature: cleanSignature(header) },
          receiverType,
        );
      }
    }
  }

  return {
    language: lang,
    symbols,
    references: extractReferences(codeLines, lines, declNamesByLine, skipRefLines),
    imports: extractImports(normalized, lang),
  };
}

export const defaultStructuralBackend: StructuralParserBackend = {
  name: "craft-structural-v1",
  parse: (filePath, content, language) => parseSourceStructure(filePath, content, language),
};
