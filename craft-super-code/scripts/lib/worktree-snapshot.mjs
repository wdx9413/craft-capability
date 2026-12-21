import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const digest = (data) => createHash('sha256').update(data).digest('hex');
export function git(root, ...args) {
  return execFileSync('git', ['--literal-pathspecs', '-C', root, ...args], {
    encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }).replace(/\n$/u, '');
}

export function directory(parent, name, create = true) {
  const dir = path.join(parent, name);
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('Unsafe storage directory');
  return dir;
}

export function atomic(file, data) {
  const temp = `${file}.${randomUUID()}`;
  fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true });
  fs.renameSync(temp, file);
}

const forbidden = /(^|\/)(?:\.git|\.craft|\.scratch|\.super-code|\.env|\.ssh|\.aws|\.npmrc|\.netrc|\.pnpm-store|node_modules|dist|vendor|coverage|build|target|id_rsa|id_ed25519|credentials|secrets?)(?:[./_-]|$)|\.(?:pem|key|pfx|p12|jks|sqlite|db|log|lock)$|(?:pnpm-lock|package-lock)\./iu;
const allowed = /\.(?:[cm]?[jt]sx?|py|go|java|kt|rs|c|cpp|h|rb|php|swift|vue|css|scss|html|sql|sh|md|txt|json|yaml|yml|toml)$/iu;
export const sensitive = (text) => /-----BEGIN .*PRIVATE KEY|(?:password|secret|api[_-]?key|token|authorization)["']?\s*[:=]\s*["']?[^\s]{4,}|Bearer\s+\S+|(?:gh[pousr]_|sk-|AKIA)[A-Za-z0-9_-]{12,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b/iu.test(text);

function target(root, name) {
  if (!name || name.startsWith('.tmp/craft/') || /[\\\u0000-\u001f\ufffd]/u.test(name) || forbidden.test(name)
      || path.isAbsolute(name) || name.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  let full = root;
  for (const part of name.split('/')) {
    full = path.join(full, part);
    if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  }
  return full;
}

function checkedRead(dir, hash) {
  if (!/^[a-f0-9]{64}$/u.test(hash)) throw Error('Invalid snapshot digest');
  const file = path.join(dir, hash);
  if (!fs.lstatSync(file).isFile()) throw Error('Invalid snapshot file');
  const data = fs.readFileSync(file);
  if (digest(data) !== hash) throw Error('Corrupt snapshot');
  return data;
}

export function capture(root, store, task) {
  const head = git(root, 'rev-parse', 'HEAD');
  const split = (raw) => raw.split('\0').filter(Boolean);
  const changed = () => `${git(root, 'diff', '--name-only', '--no-renames', '-z', 'HEAD', '--')}\0${
    git(root, 'diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--')}\0${
    git(root, 'ls-files', '--others', '--exclude-standard', '-z')}`;
  const initial = changed();
  const names = [...new Set(split(initial))];
  const objects = directory(store, 'objects');
  const rows = [];
  let bytes = 0;
  const pending = new Map();
  const save = (data) => {
    const key = digest(data);
    pending.set(key, data);
    return key;
  };
  const ok = (data) => data.length <= 1024 * 1024 && !data.includes(0) && !sensitive(data.toString()) && Buffer.from(data.toString()).equals(data);
  if (names.length > 250 || git(root, 'ls-files', '-u')) throw Error('Checkpoint blocked by bulk changes or unmerged index');
  const index = names.length ? git(root, 'ls-files', '--stage', '-z', '--', ...names) : '';
  const byName = new Map(split(index).map((line) => [line.slice(line.indexOf('\t') + 1), line.split(' ')]));
  for (const name of names) {
    const file = target(root, name);
    if (!file || !allowed.test(name)) continue;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.size > 1024 * 1024 || stat.nlink > 1)) continue;
    const [mode, oid] = byName.get(name) ?? [];
    if (mode && !['100644', '100755'].includes(mode)) continue;
    const work = stat ? fs.readFileSync(file) : null;
    if (work && !ok(work)) continue;
    if (oid && Number(git(root, 'cat-file', '-s', oid)) > 1024 * 1024) continue;
    const staged = oid ? execFileSync('git', ['-C', root, 'cat-file', 'blob', oid], { timeout: 2000 }) : null;
    if (staged && !ok(staged)) continue;
    bytes += (work?.length ?? 0) + (staged?.length ?? 0);
    if (bytes > 12 * 1024 * 1024) throw Error('Checkpoint exceeds 12 MiB');
    rows.push({ name, mode, index: staged && save(staged), work: work && save(work), executable: Boolean(stat?.mode & 0o111) });
  }
  if (head !== git(root, 'rev-parse', 'HEAD') || initial !== changed() ||
      (names.length && index !== git(root, 'ls-files', '--stage', '-z', '--', ...names))) throw Error('Workspace changed during checkpoint');
  for (const row of rows) {
    const file = target(root, row.name);
    if (!file || (row.work ? digest(fs.readFileSync(file)) !== row.work : fs.existsSync(file))) throw Error('Workspace changed during checkpoint');
  }
  const skipped = names.length - rows.length;
  const id = save(Buffer.from(JSON.stringify({ taskId: task.taskId, head, rows, skipped })));
  for (const [key, data] of pending) {
    const file = path.join(objects, key);
    if (fs.existsSync(file)) checkedRead(objects, key);
    else atomic(file, data);
  }
  // Pin the base commit without putting private working files in Git objects.
  git(root, 'update-ref', `refs/craft/checkpoints/${id}`, head);
  return { id, head, skipped, files: rows.length, at: new Date().toISOString() };
}

export function recover(root, store, task, options) {
  const point = options.snapshot ? task.points?.find((p) => p.id === options.snapshot) : task.snapshot;
  if (!point) throw Error('No checkpoint for task');
  const dir = directory(store, 'objects', false);
  const read = (hash) => checkedRead(dir, hash);
  const data = JSON.parse(read(point.id));
  if (data.taskId !== task.taskId || data.head !== point.head || !/^[0-9a-f]{40,64}$/u.test(data.head)) throw Error('Wrong checkpoint identity');
  const dest = options.path && path.resolve(options.path);
  const preview = { ...point, path: dest, paths: data.rows.map((row) => row.name), applied: false };
  if (!options.apply) return preview;
  if (!dest || fs.lstatSync(dest, { throwIfNoEntry: false })) throw Error('A new, non-existing --path is required');
  const parent = fs.realpathSync(path.dirname(dest));
  if ([fs.realpathSync(root), path.dirname(store)].some((base) => parent === base || parent.startsWith(base + path.sep))) throw Error('Choose a sibling directory');
  for (const row of data.rows) {
    if (!target(dest, row.name)) throw Error('Unsafe snapshot path');
    if (row.index) read(row.index);
    if (row.work) read(row.work);
  }
  git(root, 'worktree', 'add', '--quiet', '--detach', dest, data.head);
  for (const row of data.rows) {
    const file = target(dest, row.name);
    if (!file) throw Error('Unsafe checkout path');
    if (row.index) {
      const oid = execFileSync('git', ['-C', dest, 'hash-object', '-w', '--stdin'], { input: read(row.index), encoding: 'utf8' }).trim();
      git(dest, 'update-index', '--add', '--cacheinfo', row.mode, oid, row.name);
    } else git(dest, 'update-index', '--force-remove', '--', row.name);
    if (row.work) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      atomic(file, read(row.work));
      if (row.executable) fs.chmodSync(file, 0o700);
    } else fs.rmSync(file, { force: true });
  }
  return { ...preview, applied: true };
}
