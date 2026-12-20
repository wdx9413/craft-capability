import fs from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Sanitizer, type Json, type Rule } from './rules.ts';

const byteLimit = 256 * 1024;
const interpreter = /^(?:(?:[^\s]*[/\\])?(?:bash|sh|zsh|dash|ksh|python(?:\d+(?:\.\d+)?)?|node|ruby|perl|php|pwsh|powershell)(?:\.exe)?|source|\.)\s+/iu;
const shell = /(?:^|[/\\])(?:ba|z|da|k)?sh\s+$/iu;
const shellOptions = /^(?:(?:--|-[euxEv]+)\s+)*/u;
const options = /^(?:(?:--|-u|-File|-NoProfile|-NonInteractive|--no-warnings)\s+)*/iu;
const wrapper = /^(?:(?:env|exec|command|[a-zA-Z_]\w*=[^\s]+)\s+)*/u;
const direct = /^(?:\.\.?[/\\]|\/.*\.(?:[cm]?js|sh|py|ps1|rb|pl|php)$)/iu;
const argument = /^(?:"([^"]+)"|'([^']+)'|([^\s"']+))/u;

// Only literal paths inside the given working directory are in scope. Never resolve
// commands on PATH, execute a shell, source the script, or retain its contents.
function scriptText(cwd: string, target: string) {
  if (!isAbsolute(cwd) || target.split(sep).includes('..') || /[$`*?<>]/u.test(target)) {
    throw Error('Unresolved script');
  }
  const root = fs.realpathSync(cwd);
  const rel = relative(cwd, resolve(cwd, target));
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) throw Error('External script');
  let part = root;
  for (const component of rel.split(sep)) {
    part = join(part, component);
    if (fs.lstatSync(part).isSymbolicLink()) throw Error('Linked script');
  }
  const original = fs.lstatSync(part);
  if (!original.isFile()) throw Error('Not a file');
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(part, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > byteLimit) throw Error('Unsupported script');
    if (stat.ino !== original.ino || stat.dev !== original.dev) throw Error('Changed script');
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes) !== stat.size || bytes.includes(0)) throw Error('Incomplete script');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    fs.closeSync(fd);
  }
}

export function preflight(name: string, args: Json, cwd: string | undefined,
  rules: readonly Rule[]) {
  if (!/^(Bash|PowerShell)$/iu.test(name)) return;
  const { command } = args as { command?: unknown };
  if (typeof command !== 'string') return;
  let changedDirectory = false;
  let inspected = 0;
  for (const segment of command.split(/[;&|\n]/u)) {
    const text = segment.trim().replace(wrapper, '');
    if (/^(?:cd|pushd|popd|Set-Location)\b/iu.test(text)) changedDirectory = true;
    const prefix = interpreter.exec(text);
    let rest = text;
    if (prefix) {
      const flags = shell.test(prefix[0]) ? shellOptions : options;
      rest = text.slice(prefix[0].length).replace(flags, '');
    }
    const match = argument.exec(rest);
    if (!match) continue;
    const target = match[1] ?? match[2] ?? match[3];
    if (prefix ? target.startsWith('-') : !direct.test(target)) continue;
    if (!cwd || changedDirectory || ++inspected > 8) return 'unknown';
    try {
      const source = scriptText(cwd, target);
      const scan = new Sanitizer(rules, () => '');
      scan.text(source);
      if (scan.count) return 'sensitive';
    } catch { return 'unknown'; }
  }
}
