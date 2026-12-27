import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

function read(root, relative) {
  const file = path.join(root, relative);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024 || fs.realpathSync(file) !== file) {
    throw Error('Unsafe build input');
  }
  return fs.readFileSync(file);
}

function sourceCommit(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: 5000 }).trim();
  if (git('status', '--porcelain', '--untracked-files=all')) throw Error('Source changed');
  return git('rev-parse', 'HEAD');
}

function inventory(folder) {
  const hash = createHash('sha256');
  if (fs.realpathSync(folder) !== folder) throw Error('Linked build');
  const entries = fs.readdirSync(folder, { recursive: true, withFileTypes: true });
  if (entries.length > 1024) throw Error('Oversized package');
  const paths = entries.filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort();
  for (const rel of paths) hash.update(rel.split(path.sep).join('/')).update('\0').update(read(folder, rel));
  return [paths.length, hash.digest('hex')];
}

// Called by an independent clean build. Transfer the result separately from the marketplace.
export function buildPin(source, packages) {
  const commit = sourceCommit(source);
  const common = sourceCommit(path.resolve(source, '../craft-common'));
  const records = [...packages].sort().map((name) => {
    if (!/^craft-(?:context|codebase|super-code|usage|slim|datasec)$/u.test(name)) throw Error('Unexpected package');
    return [name, ...inventory(path.join(source, 'dist/plugins', name))];
  });
  const pin = createHash('sha256').update(JSON.stringify([commit, common, records])).digest('hex');
  return { pin, commit, common, records };
}

// Never run a script from the target checkout. The caller supplies the independent build pin.
export function marketplaceBuild(directory, expected, changed) {
  const root = fs.realpathSync(directory);
  const release = JSON.parse(read(root, 'release.json'));
  const source = path.resolve(root, '../craft-capability');
  const { pin, commit, common, records } = buildPin(source, Object.keys(release.cli_plugins));
  if (pin !== expected || release.marketplace !== 'craft-marketplace' || release.source_state !== 'committed' ||
      release.source_commit !== commit) throw Error('Unexpected release');
  for (const [name, sha] of [['craft-capability', commit], ['craft-common', common]]) {
    const inputs = release.build_inputs.filter((item) => item.name === name);
    if (inputs.length !== 1 || inputs[0].state !== 'committed' || inputs[0].commit !== sha) throw Error('Mismatched source');
  }
  const verified = new Set();
  for (const [name, count, digest] of records) {
    const manifest = release.cli_plugins[name];
    if (manifest.files !== count || manifest.payload_digest !== digest) throw Error('Build digest mismatch');
    verified.add(name);
  }
  const files = [];
  for (const file of changed.keys()) {
    const match = /^plugins\/(craft-(?:context|codebase|super-code|usage|slim|datasec))\/bin\/[\w-]+\.mjs$/u.exec(file);
    // The handoff entry is bundled separately from bin by build-cli-plugins.
    const name = file === 'plugins/craft-super-code/scripts/handoff.mjs' ? 'craft-super-code' : match?.[1];
    if (!name) continue;
    if (!verified.has(name)) throw Error('Package missing from build');
    if (!read(root, file).equals(read(source, 'dist/' + file))) throw Error('Changed generated file');
    files.push(file);
  }
  return { pin, commit, common, files };
}
