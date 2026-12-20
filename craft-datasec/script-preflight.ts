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

function printsEnvironment(command: string) {
  return /(?:^|[|;&\n])\s*(?:printenv|env|export\s+-p|Get-ChildItem\s+Env:)\s*(?:$|[|;&\n>])/iu.test(command) ||
    /(?:^|[|;&\n])\s*(?:echo|printf)\s+["']?\$\{?(?:[A-Z0-9_]+_)?(?:SECRET|TOKEN|PASSWORD|API_KEY)\b/iu.test(command) ||
    /(?:console\.(?:log|error)\(\s*process\.env|print\(\s*os\.environ)\s*\)/u.test(command);
}

export function preflight(name: string, args: Json, cwd: string | undefined,
  rules: readonly Rule[], strict: boolean) {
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
      if (scan.count || (strict && printsEnvironment(source))) return 'sensitive';
    } catch { return 'unknown'; }
  }
}

// Some hosts omit failed tool results. Look only at literal scripts in the
// host workspace, never resolve a tool-supplied working directory as authority.
export function nativeShellRisk(name: string, args: Json, cwd: string | undefined,
  rules: readonly Rule[], env: NodeJS.ProcessEnv) {
  const mode = env.CRAFT_DATASEC_SCRIPT_PREFLIGHT;
  if (mode === 'off' || !/^(?:exec_command|shell_command|run_command|shell)$/iu.test(name)) return;
  const input = args as Record<string, Json>;
  const raw = input.cmd ?? input.CommandLine ?? input.command;
  const command = Array.isArray(raw) && raw.length === 3 && /^-(?:lc|c)$/u.test(String(raw[1])) ? raw[2] : raw;
  const directory = input.workdir ?? input.Cwd ?? cwd;
  if (typeof command !== 'string') return;
  const strict = env.CRAFT_DATASEC_PROFILE === 'strict';
  if (strict && printsEnvironment(command)) {
    return 'craft-datasec：命令可能输出环境凭据，请在本地检查。';
  }
  const status = preflight('Bash', { command }, directory === cwd ? cwd : undefined, rules, strict);
  if (status === 'sensitive') return 'craft-datasec：脚本可能输出敏感内容，请在本地检查。';
  if (status === 'unknown' && mode === 'strict') return 'craft-datasec：严格模式无法安全预检脚本。';
}
