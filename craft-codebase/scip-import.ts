/** SCIP protobuf JSON is data, never a command or a source of executable adapters. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { CraftStore, JsonObject } from "craft-common-store-local/store";
import { hasSymlinkPath, REPOSITORY_SELECTION_LIMITS } from "./repository-files.ts";
import { CodebaseIndexKernel } from "./codebase-index.ts";
import { digestValue } from "../shared/trust.mjs";

export const SCIP_IMPORT_LIMITS = Object.freeze({
  maxInputBytes: 32 * 1024 * 1024,
  maxDocuments: 5_000,
  maxSymbols: 100_000,
  maxEdges: 100_000,
} as const);

export interface ScipImportOptions {
  readonly repoRoot: string;
  readonly store: CraftStore;
  /** Optional explicit checkpoint id; defaults to the workspace's latest checkpoint. */
  readonly checkpointId?: string;
  /** Checkpoint recorded by the producer when generating this index. */
  readonly generationSnapshot?: string;
  readonly indexId?: string;
}

type ScipProvenance = {
  source: 'checkpoint' | 'text' | 'unverified';
  revision: string;
  generation_snapshot: string | null;
  matched_text: number;
  assumed_utf16: number;
  invalid_positions: number;
  position_encodings: Record<string, number>;
};

export interface ScipImportResult {
  readonly provenance: ScipProvenance;
  readonly documents: number;
  readonly symbols: number;
  readonly occurrences: number;
  readonly edges: number;
  readonly omitted: number;
  readonly truncated: boolean;
  readonly partial: boolean;
  readonly source_digest: string;
  readonly coverage: "partial";
  readonly index: JsonObject;
  readonly idempotent: boolean;
}

// SCIP has no reference bit: a zero-role occurrence is an ordinary reference.
const SCIP_ROLE_DEFINITION = 1;
const SCIP_ROLE_IMPORT = 2;
const SCIP_ROLE_FORWARD_DEFINITION = 64;

function symbolKey(symbol: string, path: string): string {
  return symbol.startsWith("local ") ? `${path}\0${symbol}` : symbol;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function text(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength || value.includes("\0")) throw new Error(`Invalid SCIP ${name}`);
  return value;
}
export function validateScipRelativePath(raw: unknown): string {
  const value = text(raw, "relative_path", 4096).replace(/\\/gu, "/");
  if (isAbsolute(value) || value.includes(":") || value.split("/").some(part => part === "" || part === "." || part === ".."))
    throw new Error("Invalid SCIP relative_path");
  return value;
}
function scipId(value: string): string {
  return `scip_${createHash("sha256").update(value, "utf8").digest("hex").slice(0, 24)}`;
}

function declared(name: string, ...values: unknown[]) {
  const present = values.filter(value => value !== undefined);
  if (new Set(present).size > 1) throw new Error(`Conflicting SCIP ${name}`);
  return present[0];
}

function positionEncoding(value: unknown) {
  const key = typeof value === 'string' ? value.toLowerCase().replace(/[-_]/gu, '').replace(/codeunitoffsetfromlinestart$/u, '') : value;
  switch (key) {
    case undefined: case 0: case 'unspecifiedpositionencoding': return null;
    case 1: case 'utf8': return 'utf8';
    case 2: case 'utf16': return 'utf16';
    case 3: case 'utf32': return 'utf32';
    default: throw new Error('Unsupported SCIP position encoding');
  }
}

// A revision identifies the Git baseline only. It cannot attest to dirty working files.
function sourceRevision(root: string, revision: unknown) {
  if (revision === undefined) return 'unknown';
  if (typeof revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision)) throw new Error('Invalid SCIP source revision');
  let head;
  try {
    head = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { throw new Error('SCIP source revision unavailable'); }
  if (head !== revision) throw new Error('SCIP source revision mismatch');
  return head;
}

/** Map only complete Unicode scalar boundaries. All graph offsets are UTF-16. */
function documentRange(content: string, encoding: 'utf8' | 'utf16' | 'utf32') {
  const starts = [0];
  const offsets = new Int32Array(Buffer.byteLength(content) + 1).fill(-1);
  let units = 0, index = 0;
  for (const point of content) {
    if (point !== '\n' || content[index - 1] !== '\r') offsets[units] = index;
    index += point.length;
    units += encoding === 'utf8' ? Buffer.byteLength(point) : encoding === 'utf32' ? 1 : point.length;
    if (point === '\n') starts.push(units);
  }
  offsets[units] = index;
  const offset = (line: number, column: number) => {
    const pos = starts[line]! + column;
    return pos < (starts[line + 1] ?? units + 1) ? offsets[pos]! : -1;
  };
  return (range: unknown) => {
    if (!Array.isArray(range) || (range.length !== 3 && range.length !== 4) || !range.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const start = offset(range[0], range[1]);
    const end = offset(range.length === 4 ? range[2] : range[0], range.at(-1));
    return start < 0 || end < start ? null : { start_offset: start, end_offset: end };
  };
}

function readStdin(): string {
  const buffer = Buffer.allocUnsafe(SCIP_IMPORT_LIMITS.maxInputBytes + 1);
  let size = 0;
  for (;;) {
    const bytes = readSync(0, buffer, size, buffer.length - size, null);
    if (!bytes) return buffer.toString("utf8", 0, size);
    size += bytes;
    if (size > SCIP_IMPORT_LIMITS.maxInputBytes) throw new Error("SCIP input exceeds file budget");
  }
}

/** Read input text from a file path, `-` (stdin), or a JSON string/object. */
export function readScipInput(input: unknown): { parsed: unknown; digest: string } {
  let raw: string;
  if (typeof input === "object" && input !== null) {
    raw = JSON.stringify(input);
  } else if (typeof input === "string") {
    const trimmed = input.trimStart();
    if (input === "-") raw = readStdin();
    else if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      raw = input;
    } else {
      const st = statSync(input);
      if (!st.isFile()) throw new Error("SCIP input must be a file");
      if (st.size > SCIP_IMPORT_LIMITS.maxInputBytes) throw new Error("SCIP input exceeds file budget");
      raw = readFileSync(input, "utf8");
    }
  } else {
    throw new Error("SCIP input must be a JSON file path, '-' for stdin, or an object");
  }
  if (Buffer.byteLength(raw, "utf8") > SCIP_IMPORT_LIMITS.maxInputBytes) throw new Error("SCIP input exceeds file budget");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error("SCIP input is not valid JSON"); }
  if (!asRecord(parsed)) throw new Error("SCIP input must be a JSON object");
  return { parsed, digest: digestValue(raw) };
}

/** Convert SCIP JSON into a digest-pinned `craft-static-analysis-v1` graph. */
export function convertScipJson(input: unknown, options: {
  repoRoot: string; sourceDigest?: string; allowedPaths?: ReadonlySet<string>;
  checkpoint?: { id: string; digests: ReadonlyMap<string, string> }; generationSnapshot?: string;
}): {
  analysis: JsonObject;
  provenance: ScipProvenance;
  counts: { documents: number; symbols: number; occurrences: number; edges: number; omitted: number; truncated: boolean };
} {
  const root = asRecord(input);
  if (!root) throw new Error("Invalid SCIP JSON");
  const documentList = root.documents ?? root.documentsList;
  if (!Array.isArray(documentList)) throw new Error("SCIP documents must be an array");
  const repoRoot = realpathSync(options.repoRoot);
  const metadata = asRecord(root.metadata) ?? {};
  const generation = declared('generation snapshot', options.generationSnapshot, metadata.generationSnapshot,
    metadata.generation_snapshot, root.generationSnapshot, root.generation_snapshot);
  if (generation !== undefined && (typeof generation !== 'string' || generation !== options.checkpoint?.id)) throw new Error('SCIP generation snapshot mismatch');
  const provenance: ScipProvenance = {
    source: 'unverified', generation_snapshot: generation ?? null,
    revision: sourceRevision(repoRoot, declared('source revision', metadata.sourceRevision, metadata.source_revision, root.sourceRevision, root.source_revision)),
    matched_text: 0, assumed_utf16: 0, invalid_positions: 0, position_encodings: {},
  };
  const defaultEncoding = positionEncoding(declared('position encoding', metadata.positionEncoding, metadata.position_encoding));
  const fileHashes = new Map<string, string>();
  const fileNodes: JsonObject[] = [];
  const symbols = new Map<string, JsonObject>();
  const edges: JsonObject[] = [];
  const seenEdges = new Set<string>();
  const relationships: { from: JsonObject; items: unknown[] }[] = [];
  let omitted = Math.max(0, documentList.length - SCIP_IMPORT_LIMITS.maxDocuments);
  let budgetLimited = omitted > 0;
  let occurrenceCount = 0, sourceBytes = 0;
  function addEdge(kind: string, from: JsonObject, to: JsonObject, span: JsonObject) {
    if (edges.length >= SCIP_IMPORT_LIMITS.maxEdges) { omitted++; budgetLimited = true; return; }
    const key = JSON.stringify([kind, from.id, to.id, span]);
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    edges.push({ kind, from_node_id: from.id, to_node_id: to.id, source_span: span });
  }

  for (const rawDoc of documentList.slice(0, SCIP_IMPORT_LIMITS.maxDocuments)) {
    const doc = asRecord(rawDoc);
    if (!doc) { omitted++; continue; }
    let path: string;
    try { path = validateScipRelativePath(doc.relativePath ?? doc.relative_path); }
    catch { omitted++; continue; }
    if ((options.allowedPaths && !options.allowedPaths.has(path)) || (options.checkpoint && !options.checkpoint.digests.has(path)))
      throw new Error("SCIP path is outside workspace checkpoint");
    const encoding = positionEncoding(declared('position encoding', doc.positionEncoding, doc.position_encoding)) ?? defaultEncoding;
    const prior = fileHashes.get(path);
    if (prior && doc.text !== undefined && (typeof doc.text !== 'string' || !doc.text.isWellFormed() || createHash('sha256').update(doc.text).digest('hex') !== prior))
      throw new Error(`SCIP text mismatch: ${path}`);
    if (prior || hasSymlinkPath(repoRoot, path)) { omitted++; continue; }
    const filePath = resolve(repoRoot, path);
    const stat = statSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile()) { omitted++; continue; }
    if (stat.size > REPOSITORY_SELECTION_LIMITS.maxFileBytes || sourceBytes + stat.size > REPOSITORY_SELECTION_LIMITS.maxTotalBytes) {
      omitted++; budgetLimited = true; continue;
    }
    sourceBytes += stat.size;
    const bytes = readFileSync(filePath);
    if (!isUtf8(bytes)) throw new Error(`SCIP source must be UTF-8: ${path}`);
    const content = bytes.toString('utf8');
    if (doc.text !== undefined && doc.text !== content) throw new Error(`SCIP text mismatch: ${path}`);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (options.checkpoint && options.checkpoint.digests.get(path) !== digest) throw new Error(`SCIP checkpoint digest mismatch: ${path}`);
    if (doc.text !== undefined) provenance.matched_text++;
    if (!encoding) provenance.assumed_utf16++;
    const unit = encoding ?? 'utf16';
    provenance.position_encodings[unit] = (provenance.position_encodings[unit] ?? 0) + 1;
    fileHashes.set(path, digest);
    const source = { path, language: path.split(".").pop()!.toLowerCase(), source_digest: digest };
    const emptySpan = { start_offset: 0, end_offset: 0 };
    const file = { id: scipId(`file\0${path}`), kind: "file", ...source, name: path, span: emptySpan };
    fileNodes.push(file);
    // A reference may precede its definition in a different document. Upgrade the
    // same node in place so earlier edges and relationships retain their endpoints.
    const symbolNode = (symbol: string) => {
      const key = symbolKey(symbol, path);
      let node = symbols.get(key);
      if (!node) {
        if (symbols.size >= SCIP_IMPORT_LIMITS.maxSymbols) { omitted++; budgetLimited = true; return; }
        const name = symbol.split(/\s+/u).at(-1)!;
        node = { id: scipId(`symbol\0${key}`), kind: "symbol", ...source, name, span: emptySpan };
        symbols.set(key, node);
      }
      return node;
    };
    if (Array.isArray(doc.symbols)) for (const raw of doc.symbols) {
      const sym = asRecord(raw);
      if (!sym) { omitted++; continue; }
      const node = symbolNode(text(sym.symbol, "symbol", 4096));
      if (!node) continue;
      Object.assign(node, source);
      const name = sym.displayName ?? sym.display_name;
      if (name) node.name = text(name, "display_name", 512);
      const signature = sym.signatureDocumentation ?? sym.signature_documentation ?? sym.signature;
      const signatureText = typeof signature === "string" ? signature : asRecord(signature)?.text;
      if (typeof signatureText === "string") node.signature_digest = digestValue(signatureText);
      if (Number.isSafeInteger(sym.kind)) node.symbol_kind = sym.kind;
      if (Array.isArray(sym.relationships)) relationships.push({ from: node, items: sym.relationships });
    }

    const rangeOf = documentRange(content, unit);
    if (Array.isArray(doc.occurrences)) for (const raw of doc.occurrences) {
      const occ = asRecord(raw);
      if (!occ || typeof occ.symbol !== "string" || !occ.symbol || occ.symbol.length > 4096 || occ.symbol.includes("\0")) { omitted++; continue; }
      occurrenceCount++;
      const range = rangeOf(occ.range);
      const roles = occ.symbolRoles ?? occ.symbol_roles ?? 0;
      if (!range) { provenance.invalid_positions++; omitted++; continue; }
      if (typeof roles !== "number" || !Number.isSafeInteger(roles) || roles < 0) { omitted++; continue; }
      const target = symbolNode(occ.symbol);
      if (!target) continue;
      if (roles & (SCIP_ROLE_DEFINITION | SCIP_ROLE_FORWARD_DEFINITION)) {
        Object.assign(target, source, { span: range });
      } else addEdge(roles & SCIP_ROLE_IMPORT ? "imports" : "references", file, target, range);
    }
  }
  for (const { from, items } of relationships) for (const raw of items) {
    const rel = asRecord(raw);
    const to = typeof rel?.symbol === "string" && symbols.get(symbolKey(rel.symbol, String(from.path)));
    if (!rel || !to) { omitted++; continue; }
    const kind = (rel.isImplementation ?? rel.is_implementation) === true ? "implements"
      : (rel.isDefinition ?? rel.is_definition) === true ? "definitions"
      : (rel.isTypeDefinition ?? rel.is_type_definition) === true ? "type_definition" : "references";
    addEdge(kind, from, to, from.span as JsonObject);
  }
  if (!fileNodes.length) {
    if (budgetLimited) throw new Error("SCIP documents exceed source budget");
    throw new Error("SCIP input contains no documents");
  }
  const source_digest = options.sourceDigest ?? digestValue(JSON.stringify(input));
  if (generation) provenance.source = 'checkpoint';
  else if (provenance.matched_text === fileNodes.length) provenance.source = 'text';
  const diagnostics = {
    source_format: "scip-json", source_digest, coverage: "partial", relations: "partial", provenance,
    budget_limited: budgetLimited, omitted_count: omitted, documents: fileNodes.length, occurrences: occurrenceCount,
    file_digests: Object.fromEntries(fileHashes), languages: [...new Set(fileNodes.map(node => String(node.language)))].sort(),
  };
  const analysis: JsonObject = {
    format: "craft-static-analysis-v1", analyzer: "scip-json-importer", analyzer_version: "scip-json-v2",
    source_digest, provenance, nodes: [...fileNodes, ...symbols.values()], edges, diagnostics,
  };
  return { analysis, provenance, counts: { documents: fileNodes.length, symbols: symbols.size, occurrences: occurrenceCount,
    edges: edges.length, omitted, truncated: omitted > 0 } };
}

/** Never resolve a checkpoint or query by id alone across repository roots. */
export function checkpointWorkspace(store: CraftStore, repoRoot: string, checkpointId?: string): JsonObject {
  const root = realpathSync.native(repoRoot);
  const [workspace] = store.list("workspace", 1, item => (item.root_path === root || item.root_path === resolve(repoRoot)) && Boolean(item.latest_checkpoint_id)
    && (checkpointId === undefined || checkpointId === item.latest_checkpoint_id));
  if (!workspace) throw new Error("An existing workspace checkpoint is required (run repository onboarding first)");
  return workspace;
}

/** Import SCIP JSON into the Codebase index and return bounded counts. */
export function importScipJson(input: unknown, options: ScipImportOptions): ScipImportResult {
  const { store, repoRoot } = options;
  const workspace = checkpointWorkspace(store, repoRoot, options.checkpointId);
  const checkpoint = store.get("workspace_checkpoint", String(workspace.latest_checkpoint_id));
  const digests = new Map((checkpoint.entries as JsonObject[]).map(entry => [String(entry.path), String(entry.digest)]));
  const { parsed, digest } = readScipInput(input);
  const { analysis, counts, provenance } = convertScipJson(parsed, { repoRoot, sourceDigest: digest,
    checkpoint: { id: String(workspace.latest_checkpoint_id), digests }, generationSnapshot: options.generationSnapshot });
  const kernel = new CodebaseIndexKernel(store);
  const built = kernel.importAnalysis({ workspace_id: workspace.id, checkpoint_id: workspace.latest_checkpoint_id, index_id: options.indexId, analysis });
  return { ...counts, provenance, partial: true, source_digest: digest, coverage: "partial", index: built.index as JsonObject, idempotent: Boolean(built.idempotent) };
}
