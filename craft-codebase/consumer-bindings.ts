import type { RepositoryFile } from './repository-files.ts';

const primitives = new Map([
  ['string', 'string'], ['number', 'number'], ['boolean', 'boolean'],
  ['float64', 'number'], ['bool', 'boolean'], ['String', 'string'], ['str', 'string'],
  ['Boolean', 'boolean'], ['float', 'number'], ['Double', 'number'], ['double', 'number'],
  ['Integer', 'integer'], ['int', 'integer'],
]);

// Only compare flat JSON schema fields. Nested names and non-JSON wire types
// stay unknown until a specific schema owner can be proven.
export function consumerBindings(entry: RepositoryFile, affected: Set<string>,
  after: Map<string, { type: string }>, removed: Set<string>, limit: number) {
  const bindings: Array<{
    line: number; member: string; wire: string; memberType: string; optional: boolean; risk: string;
  }> = [];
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
    const expected = primitives.get(memberType);
    const key = `root.${wire}`;
    const provider = after.get(key);
    let risk = 'unknown';
    if (removed.has(key)) risk = 'removed';
    else if (expected && provider) {
      const compatible = expected === provider.type || (expected === 'number' && provider.type === 'integer');
      risk = compatible ? 'shape-match' : 'type-mismatch';
    }
    const optional = Boolean(go ? match[4] : match[2]);
    bindings.push({ line, member: match[1], wire, memberType, optional, risk });
    if (bindings.length > limit) break;
  }
  return bindings;
}
