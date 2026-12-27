import { consumerBindings, namedBindings } from './consumer-bindings.ts';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { repositoryFiles } from './repository-files.ts';

type Field = { name: string; type: string; required: boolean };
function fields(file: string, text: string, load: (name: string) => string) {
  const result = new Map<string, Field>();
  const add = (owner: string, name: string, type: string, required: boolean) => {
    const id = owner + '.' + name;
    if (result.has(id)) throw new Error('Ambiguous field');
    result.set(id, { name, type, required });
  };
  if (file.endsWith('.json')) {
    const doc = JSON.parse(text);
    const schemas = doc.components?.schemas ?? doc.definitions ?? doc.$defs ?? { root: doc };
    const documents = new Map([[file, doc]]);
    let budget = 5000;
    const resolve = (schema: any, source = file, depth = 0): any => {
      if (--budget < 0 || depth > 24 || schema.oneOf || schema.anyOf) throw Error('Unsupported or cyclic schema');
      if (schema.$ref) {
        const [relative, pointer] = schema.$ref.split('#');
        if (!/^\/(?:[\w.-]+\/)*[\w.-]+$/u.test(pointer || '') || !/^[\w./-]*$/u.test(relative) ||
          relative.startsWith('/') || relative.split('/').includes('..')) throw Error('Unsafe reference');
        const target = relative ? posix.join(posix.dirname(source), relative) : source;
        if (!documents.has(target)) {
          if (documents.size >= 16) throw Error('Reference budget exceeded');
          documents.set(target, JSON.parse(load(target)));
        }
        let value = documents.get(target);
        for (const key of pointer.slice(1).split('/')) {
          if (!Object.hasOwn(value, key)) throw Error('Missing reference');
          value = value[key];
        }
        return resolve(value, target, depth + 1);
      }
      if (schema.allOf) {
        const properties = Object.create(null);
        const required = new Set<string>();
        for (const part of [...schema.allOf, { properties: schema.properties, required: schema.required }]) {
          const item = resolve(part, source, depth + 1);
          for (const name of item.required ?? []) required.add(name);
          for (const [name, value] of Object.entries(item.properties ?? {})) {
            if (name in properties) throw Error('Overlapping composition');
            properties[name] = value;
          }
        }
        return { properties, required: [...required] };
      }
      if (schema.type === 'array') return { ...schema, items: resolve(schema.items, source, depth + 1) };
      if (!schema.properties) return schema;
      return { ...schema,
        properties: Object.fromEntries(Object.entries(schema.properties)
          .map(([name, value]) => [name, resolve(value, source, depth + 1)])) };
    };
    const visit = (owner: string, schema: any) => {
      if (schema.required !== undefined && !Array.isArray(schema.required)) throw new Error('Invalid required list');
      for (const [name, field] of Object.entries<any>(schema.properties)) {
        const item = field.type === 'array' ? field.items : field;
        const type = item.type ?? (item.properties && 'object');
        if (typeof type !== 'string') throw new Error('Unresolved schema');
        const array = field.type === 'array';
        add(owner, name, array ? 'array/' + type : type, Boolean(schema.required?.includes(name)));
        if (item.properties) visit(owner + '.' + name + (array ? '[]' : ''), item);
      }
    };
    for (const [key, schema] of Object.entries(schemas)) visit(key, resolve(schema));
    if ((doc.definitions || doc.$defs) && doc.properties) visit('root', resolve(doc));
  } else {
    const source = text.replace(/\/\*[\s\S]*?\*\/|(?:\/\/|#|--).*$/gm, '');
    for (const [, owner, body] of source.matchAll(/\bmessage\s+(\w+)\s*\{([^{}]*)\}/g)) {
      for (const [, label, type, name, tag] of body.matchAll(/(?:(required|repeated|optional)\s+)?([\w.]+)\s+(\w+)\s*=\s*(\d+)/g)) {
        add(owner, name, [label === 'repeated', type, tag].join('/'), label === 'required');
      }
    }
    for (const [, owner, body] of source.matchAll(/\b(?:type|input)\s+(\w+)\s*\{([^{}]*)\}/g)) {
      for (const [, name, type, required] of body.matchAll(/(\w+)\s*:\s*(\w+|\[\w+!?\])(!?)/g)) add(owner, name, type, !!required);
    }
    for (const [, owner, body] of source.matchAll(/\bCREATE\s+TABLE\s+(\w+)\s*\(([^;]+)\)/gi)) {
      for (const row of body.split(',')) {
        const col = /^\s*(\w+)\s+(\w+)/.exec(row);
        if (col) add(owner, col[1], col[2].toLowerCase(), /not\s+null/i.test(row));
      }
    }
  }
  return result;
}

export function compareContract(root: string, file: string, base: string, peers: string[], limit = 50,
  repo = repositoryFiles(root, '', undefined, true)) {
  const unresolved = { status: 'unresolved', file };
  const current = [...repo.files, ...repo.context_files].find(f => f.path === file);
  if (base.startsWith('-') || !/\.(?:proto|graphql|gql|sql|json)$/.test(file) || !Number.isInteger(limit) || limit < 1 || limit > 500) return unresolved;
  try {
    // Missing from the bounded index alone is not proof of removal.
    if (!current) {
      const deleted = execFileSync('git', ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-renames',
        '--name-only', '--diff-filter=D', '-z', base, '--', file], {
        cwd: root, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (deleted !== file + '\0' || existsSync(join(root, file))) return unresolved;
    }
    const old = execFileSync('git', ['cat-file', 'blob', base + ':' + file], {
      cwd: root, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const indexed = new Map(repo.context_files.map(entry => [entry.path, entry.content]));
    const load = (name: string) => {
      const content = indexed.get(name);
      if (content === undefined || !name.endsWith('.schema.json')) throw Error('Unavailable schema');
      return content;
    };
    const before = fields(file, old, name => {
      load(name);
      return execFileSync('git', ['cat-file', 'blob', base + ':' + name], {
        cwd: root, timeout: 3000, encoding: 'utf8', maxBuffer: 524288, stdio: ['ignore', 'pipe', 'ignore'] });
    });
    const after = current ? fields(file, current.content, load) : new Map<string, Field>();
    if (!before.size || (current && !after.size && !file.endsWith('.json'))) return { ...unresolved, reason: 'no-supported-fields' };
    const changes: Array<{ field: string; name: string; issue: string }> = [];
    for (const [field, prior] of before) {
      const next = after.get(field);
      if (!next) changes.push({ field, name: prior.name, issue: 'removed' });
      else {
        if (next.type !== prior.type) changes.push({ field, name: prior.name, issue: 'type-or-tag' });
        if (next.required !== prior.required) changes.push({ field, name: prior.name, issue: 'required-changed' });
      }
    }
    for (const [field, next] of after) {
      if (next.required && !before.has(field)) changes.push({ field, name: next.name, issue: 'new-required' });
    }
    const nested = new Set(changes.map((change) => change.field)
      .filter((key) => /^(?!root\.)\w+(?:\.[\w-]+){2,}$/u.test(key)));
    const affected = new Set(changes.filter((change) => !nested.has(change.field))
      .map((change) => change.name));
    const removed = new Set(changes.filter((item) => item.issue === 'removed')
      .map((item) => item.field));
    const consumers = peers.map(peer => {
      const files = peer === root ? repo : repositoryFiles(peer);
      const { result: named, unresolved: missing }
        = namedBindings(files.files, nested, after, removed, limit);
      const matches = [];
      let truncated = missing.length > limit;
      for (const entry of files.files) {
        const names = new Set<string>();
        for (const token of entry.content.matchAll(/\w+/g)) if (affected.has(token[0])) names.add(token[0]);
        for (const [, , wire] of entry.content.matchAll(/(["'])(\w+(?:-\w+)+)(?:,omitempty)?\1/gu)) {
          if (affected.has(wire)) names.add(wire);
        }
        const resolved = named.get(entry.path) ?? [];
        for (const binding of resolved) names.add(binding.wire);
        if (names.size > limit) truncated = true;
        if (names.size) {
          const bindings: ReturnType<typeof consumerBindings> = matches.length < limit
            ? [...resolved, ...consumerBindings(entry, affected, after, removed, limit)] : [];
          if (bindings.length > limit) truncated = true;
          const affectedFields = [...names].slice(0, limit);
          matches.push({ path: entry.path, fields: affectedFields, bindings: bindings.slice(0, limit) });
        }
      }
      const tests = matches.filter(item => /(?:^|\/)(?:tests?\/|test[-_])|[.-](?:test|spec)\./iu.test(item.path));
      return {
        peer: files.root,
        tests: tests.slice(0, limit).map((item) => item.path),
        state: files.state,
        omitted: files.omitted,
        unresolvedNamedFields: missing.slice(0, limit),
        candidates: matches.slice(0, limit),
        truncated: truncated || matches.length > limit,
      };
    });
    return { status: 'partial',
      provider: file,
      deleted: !current,
      base,
      changes: changes.slice(0, limit),
      truncated: changes.length > limit,
      consumers,
      confidence: 'structural-subset-and-text-candidates' };
  } catch { return { ...unresolved, reason: 'unsupported-or-unavailable-contract' }; }
}
