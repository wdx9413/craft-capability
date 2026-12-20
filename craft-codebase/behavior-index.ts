import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RepositoryFile } from './repository-files.ts';
import { detectLanguage, parseSourceStructure } from './structural-parser.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const links = [
  ['implements', /\b(?:implements|extends)\s+([\w$]+)/u],
  ['injection', /\b(?:Autowired|Inject|Resource)\s+(?:(?:private|protected|public|final)\s+)*([\w$]+)/u],
  ['relation', /\b(?:ForeignKey|ManyToOne|OneToMany|belongsTo|hasMany)\s*\(\s*([\w$]+)/u],
  ['dynamic', /\b(?:getattr|invoke|Reflect|MethodByName|Class\.forName)\b/u],
] as const;

export interface Link { line: number; target: string; kind: string }
export interface Definition {
  name: string;
  start: number;
  end: number;
  route: boolean;
  fingerprint: string;
  parameters: string[];
}

function extract(file: RepositoryFile) {
  const lines = file.content.split('\n');
  const parsed = parseSourceStructure(file.path, file.content);
  const definitions: Definition[] = [];
  const relations: Link[] = [];
  let truncated = false;
  for (const symbol of parsed.symbols) {
    if (definitions.length >= 256) {
      truncated = true;
      break;
    }
    const { name, startLine: start, endLine: end, docStartLine } = symbol;
    const header = lines.slice(docStartLine - 1, start).join(' ');
    const route = /@(?:\w+\.)?(?:route|get|post|RequestMapping|GetMapping|PostMapping)\s*\(/iu.test(header);
    const raw = lines[start - 1].split(`${name}(`)[1]?.split(')')[0];
    const parameters = raw ? raw.split(',').slice(0, 32).map((p) => {
      const names = p.trim().split(/[:=]/u)[0].trim().split(/\s+/u);
      const field = parsed.language === 'java' ? names[names.length - 1] : names[0];
      return /^[a-zA-Z_$][\w$]{0,127}$/u.test(field) ? field : '';
    }) : [];
    // Never persist signatures, string literals, source snippets or route paths.
    const fingerprint = hash(lines.slice(start - 1, end).join('\n').replace(/\s+/gu, ' '));
    definitions.push({ name, start, end, route, fingerprint, parameters });
  }
  for (let i = 0; i < lines.length; i++) {
    if (relations.length >= 256) {
      truncated = true;
      break;
    }
    const line = lines[i].trim();
    const text = /^@(Autowired|Inject|Resource)$/u.test(line) ? `${line} ${lines[i + 1]}` : line;
    for (const [kind, pattern] of links) {
      const match = pattern.exec(text);
      if (match) relations.push({ line: i + 1, target: match[1] ?? '', kind });
    }
  }
  return { definitions, relations, truncated };
}

type Unit = ReturnType<typeof extract>;
type SymbolSite = Definition & { path: string };

export function behaviorIndex(db: DatabaseSync, files: RepositoryFile[],
  target: string, limit: number) {
  if (process.env.CRAFT_CB_GRAPH === 'off') {
    const report = { disabled: true, truncated: false };
    return { byName: new Map<string, SymbolSite[]>(), report };
  }
  db.exec('CREATE TABLE IF NOT EXISTS behavior_units (path TEXT PRIMARY KEY, digest TEXT, body TEXT, checksum TEXT)');
  const load = db.prepare('SELECT body,checksum FROM behavior_units WHERE path=? AND digest=?');
  const put = db.prepare('INSERT OR REPLACE INTO behavior_units(path,digest,body,checksum) VALUES(?,?,?,?)');
  const byName = new Map<string, SymbolSite[]>();
  const related: Array<Link & { path: string }> = [];
  const paths = new Set(files.map((f) => f.path));
  let parsed = 0;
  let reused = 0;
  let truncated = false;
  let count = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { path } of db.prepare('SELECT path FROM behavior_units').all()) {
      if (!paths.has(String(path))) db.prepare('DELETE FROM behavior_units WHERE path=?').run(path);
    }
    for (const file of files) {
      if (!detectLanguage(file.path)) continue;
      if (count >= 16000 || file.content.length > 262144 || file.content.split('\n').some((line) => line.length > 4096)) {
        truncated = true;
        continue;
      }
      const row = load.get(file.path, file.digest);
      let unit: Unit;
      if (typeof row?.body === 'string' && hash(row.body) === row.checksum) {
        unit = JSON.parse(row.body);
        reused++;
      } else {
        unit = extract(file);
        const body = JSON.stringify(unit);
        put.run(file.path, file.digest, body, hash(body));
        parsed++;
      }
      truncated ||= unit.truncated;
      for (const symbol of unit.definitions) {
        const sites = byName.get(symbol.name) ?? [];
        sites.push({ ...symbol, path: file.path });
        byName.set(symbol.name, sites);
        count++;
      }
      for (const link of unit.relations) {
        if (link.target === target || (!link.target && file.content.includes(target))) {
          if (related.length <= limit) related.push({ ...link, path: file.path });
        }
      }
    }
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
  const symbols = byName.get(target) ?? [];
  const groups = new Map<string, string[]>();
  for (const site of symbols) {
    const locations = groups.get(site.fingerprint) ?? [];
    if (locations.length < limit + 1) locations.push(`${site.path}:${site.start}`);
    groups.set(site.fingerprint, locations);
  }
  const duplicates = [...groups.values()].filter((sites) => sites.length > 1).slice(0, limit);
  return { byName,
    report: { parsed,
      reused,
      truncated: truncated || related.length > limit || symbols.length > limit,
      links: related.slice(0, limit),
      duplicates,
      symbols: symbols.slice(0, limit) } };
}

export function parameterHops(files: RepositoryFile[], byName: Map<string, SymbolSite[]>,
  calls: Array<{ path: string; line: number; name: string; position: number }>, limit: number) {
  const unresolved = new Set<string>();
  const hops = [];
  const lines = new Map<string, string[]>();
  let truncated = calls.length > limit;
  for (const call of calls.slice(0, limit)) {
    const sites = byName.get(call.name)?.filter((site) =>
      detectLanguage(site.path) === detectLanguage(call.path));
    if (sites?.length !== 1 || !sites[0].parameters[call.position]) {
      unresolved.add(call.name);
      continue;
    }
    const site = sites[0];
    const parameter = site.parameters[call.position];
    const source = lines.get(site.path) ?? files.find((f) => f.path === site.path)!.content.split('\n');
    lines.set(site.path, source);
    const sinks = [];
    for (let i = site.start; i < Math.min(site.end, site.start + 512); i++) {
      const match = /\b(save|insert|persist|update|write|send|publish|emit|enqueue)\s*\(([^)]*)\)/iu.exec(source[i]);
      if (!match || !match[2].split(/[^\w$]+/u).includes(parameter)) continue;
      const kind = /^(send|publish|emit|enqueue)$/iu.test(match[1]) ? 'message' : 'storage';
      sinks.push({ line: i + 1, kind });
      if (sinks.length === 10) {
        truncated = true;
        break;
      }
    }
    truncated ||= site.end > site.start + 512;
    const edge = { from: call.path, line: call.line, to: site.path, entry: site.start };
    hops.push({ ...edge, parameter, sinks });
  }
  return { hops, unresolved: [...unresolved], truncated };
}
