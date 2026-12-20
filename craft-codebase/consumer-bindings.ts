import type { RepositoryFile } from './repository-files.ts';

const primitives = new Map([
  ['string', 'string'], ['number', 'number'], ['boolean', 'boolean'],
  ['float64', 'number'], ['bool', 'boolean'], ['String', 'string'], ['str', 'string'],
  ['Boolean', 'boolean'], ['float', 'number'], ['Double', 'number'], ['double', 'number'],
  ['Integer', 'integer'], ['int', 'integer'],
]);

function typeRisk(memberType: string, key: string,
  after: Map<string, { type: string }>, removed: Set<string>) {
  if (removed.has(key)) return 'removed';
  const expected = primitives.get(memberType);
  const provider = after.get(key);
  if (!expected || !provider) return 'unknown';
  const compatible = expected === provider.type || (expected === 'number' && provider.type === 'integer');
  return compatible ? 'shape-match' : 'type-mismatch';
}

interface Source { path: string; digest: string; line: number }
interface Member {
  member: string;
  wire: string;
  memberType: string;
  optional: boolean;
  line: number;
}
export type Binding = Member & { risk: string; field?: string; sources?: Source[] };

// Resolve only uniquely declared, simple object types. No import or runtime dispatch inference.
export function namedBindings(files: RepositoryFile[], fields: Set<string>,
  after: Map<string, { type: string }>,
  removed: Set<string>, limit: number) {
  const result = new Map<string, Binding[]>();
  const unresolved: string[] = [];
  if (!fields.size) return { result, unresolved };
  const types = new Map<string, Map<string, Member & Source> | null>();
  for (const file of files) {
    if (!/^[cm]?tsx?$/u.test(file.language)) continue;
    const declarations = /^(?:export\s+)?(?:interface\s+(\w+)|type\s+(\w+)\s*=)\s*\{([^{}]*)\}/gmu;
    let line = 1;
    let offset = 0;
    for (const match of file.content.matchAll(declarations)) {
      const name = match[1] || match[2];
      if (types.has(name)) {
        types.set(name, null);
        continue;
      }
      const members = new Map<string, Member & Source>();
      types.set(name, members);
      const start = match.index + match[0].indexOf('{') + 1;
      line += file.content.slice(offset, start).split('\n').length - 1;
      offset = start;
      for (const [index, row] of match[3].split('\n').entries()) {
        for (const part of row.split(/[;,]/u)) {
          const member = /^\s*(["']?)([\w-]+)\1(\??)\s*:\s*(\w+)\s*$/u.exec(part);
          if (!member) continue;
          const wire = member[2];
          members.set(wire, {
            member: wire,
            wire,
            memberType: member[4],
            optional: Boolean(member[3]),
            path: file.path,
            digest: file.digest,
            line: line + index,
          });
        }
      }
    }
  }
  for (const field of fields) {
    const [root, ...keys] = field.split('.');
    let owner = root;
    let leaf: (Member & Source) | undefined;
    const sources: Source[] = [];
    for (const key of keys) {
      leaf = types.get(owner)?.get(key);
      if (!leaf) break;
      owner = leaf.memberType;
      sources.push({ path: leaf.path, digest: leaf.digest, line: leaf.line });
    }
    if (!leaf) {
      unresolved.push(field);
      continue;
    }
    const bindings = result.get(leaf.path) ?? [];
    if (bindings.length <= limit) {
      const risk = typeRisk(leaf.memberType, field, after, removed);
      bindings.push({ ...leaf, field, sources, risk });
    }
    result.set(leaf.path, bindings);
  }
  return { result, unresolved };
}

export function consumerBindings(entry: RepositoryFile, affected: Set<string>,
  after: Map<string, { type: string }>, removed: Set<string>, limit: number) {
  const bindings: Binding[] = [];
  const go = entry.language === 'go';
  const java = entry.language === 'java';
  const python = entry.language === 'py';
  if (!go && !java && !python && !/^[cm]?tsx?$/u.test(entry.language)) return bindings;
  let alias = '';
  let line = 0;
  for (const raw of entry.content.split('\n')) {
    line++;
    let match;
    if (java) {
      const property = /^\s*@JsonProperty\("([\w-]+)"\)\s*$/u.exec(raw);
      if (property) {
        alias = property[1];
        continue;
      }
      const field = /^\s*(?:private|public|protected)\s+(\w+)\s+(\w+);\s*$/u.exec(raw);
      if (field) match = ['', field[2], '', field[1], alias];
      alias = '';
    } else if (python) {
      const field = /^\s*(\w+)\s*:\s*(\w+)(\s*\|\s*None)?(?:\s*=\s*Field\(alias=["']([\w-]+)["']\))?\s*$/u.exec(raw);
      if (field) match = ['', field[1], field[3], field[2], field[4]];
    } else if (go) {
      match = /^\s*(\w+)\s+(\w+)\s+`json:"([\w-]+)(,omitempty)?"`/u.exec(raw);
    } else {
      const property = raw.replace(/^\s*(["'])([\w-]+)\1(?=\??\s*:)/u, '$2');
      match = /^\s*([\w-]+)(\??)\s*:\s*(\w+)\s*[,;]?\s*$/u.exec(property);
    }
    if (!match) continue;
    const wire = go ? match[3] : match[4] || match[1];
    if (!affected.has(wire)) continue;
    const memberType = go ? match[2] : match[3];
    const risk = typeRisk(memberType, `root.${wire}`, after, removed);
    const optional = Boolean(go ? match[4] : match[2]);
    bindings.push({ line, member: match[1], wire, memberType, optional, risk });
    if (bindings.length > limit) break;
  }
  return bindings;
}
