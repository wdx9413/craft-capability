import { createRequire } from 'node:module';

const position = ({ repo, index }, node) => {
  const source = node.getSourceFile();
  return { repo, index, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 };
};

// Each repository gets its own Program, including its own global declarations.
// Do not extend createCompilerHost. Its default methods can fall back to ts.sys.
function resolve(ts, files, edges, consume) {
  let partial = false;
  const options = { noLib: true,
    noEmit: true,
    allowJs: true,
    types: [],
    moduleResolution: ts.ModuleResolutionKind.Node10,
    target: ts.ScriptTarget.Latest };
  const host = {
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name)?.source,
    getSourceFile(name, target) {
      const text = host.readFile(name);
      if (text !== undefined) return ts.createSourceFile(name, text, target, true);
      partial = true;
    },
    resolveModuleNames: (names, source) => names.map((name) => {
      const found = name.startsWith('.') &&
        ts.resolveModuleName(name, source, options, host).resolvedModule;
      if (found) return found;
      partial = true;
      return undefined;
    }),
    getDefaultLibFileName: () => '',
    getNewLine: () => '\n',
    writeFile() {},
  };
  const program = ts.createProgram([...files.keys()], options, host);
  const checker = program.getTypeChecker();
  if (program.getSyntacticDiagnostics().length) partial = true;
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      if (!consume() || edges.length >= 256) {
        partial = true;
        return true;
      }
      let symbol = checker.getSymbolAtLocation(node);
      // eslint-disable-next-line no-bitwise -- TypeScript SymbolFlags is a bit mask
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      for (const decl of symbol?.declarations ?? []) {
        if (decl.name === node) continue;
        const from = files.get(decl.getSourceFile().fileName);
        const to = files.get(node.getSourceFile().fileName);
        edges.push({ from: position(from, decl), to: position(to, node) });
        break;
      }
    }
    return ts.forEachChild(node, visit);
  };
  program.getSourceFiles().some(visit);
  return partial;
}

export function compilerImpact(files, typescript) {
  if (typescript === undefined && process.env.CRAFT_TYPESCRIPT !== 'on') {
    return { status: 'off', edges: [] };
  }
  const result = { status: 'scoped', edges: [], partial: false };
  const repos = new Map();
  let remaining = 131072;
  let count = 0;
  for (const entry of files) {
    if (!['typescript', 'javascript'].includes(entry.language)) continue;
    const { file, source, repo } = entry;
    const bytes = Buffer.byteLength(source);
    if (!file || /(^\/|\\|^\w:|(?:^|\/)\.{1,2}(?:\/|$))/u.test(file) ||
        source.length > 32768 || ++count > 32 || bytes > remaining) {
      result.partial = true;
      continue;
    }
    remaining -= bytes;
    if (!repos.has(repo)) repos.set(repo, new Map());
    repos.get(repo).set(`/${file}`, entry);
  }
  try {
    if (repos.size) {
      const ts = typescript ??
        createRequire(import.meta.url)('../node_modules/typescript/lib/typescript.js');
      let left = 1024;
      const consume = () => --left >= 0;
      for (const entries of repos.values()) {
        if (resolve(ts, entries, result.edges, consume)) result.partial = true;
      }
    }
    return result;
  } catch {
    return { status: 'unavailable', edges: [], partial: true };
  }
}
