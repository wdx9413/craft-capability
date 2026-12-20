import { spawnSync } from 'node:child_process';
import { opaqueAttachments } from './hook.ts';
import { Sanitizer, type Json, type Rule } from './rules.ts';

export function inspectStructured(raw: string, scan: Sanitizer) {
  // Inspect the wire representation and decoded keys, including JSON embedded in strings.
  function decode(text: string, depth: number): Json {
    if (!/^\s*[[{"]/u.test(text)) return text;
    if (depth > 4) throw Error('Nested encoding limit');
    return JSON.parse(text, (_, value) => (typeof value === 'string' ? decode(value, depth + 1) : value));
  }
  const content = decode(raw, 0);
  if (opaqueAttachments({ content })) throw new Error('Opaque content');
  scan.value(content);
}

// Explicit local CLI only. Never invoke a command supplied by a host event.
export function protectCommand(argv: readonly string[], rules: readonly Rule[]) {
  let exitCode = 2;
  try {
    const scan = new Sanitizer(rules, () => '', () => false);
    scan.text(argv.join(' '));
    if (!argv.length || scan.count) throw new Error('Invalid command');
    const child = spawnSync(argv[0], argv.slice(1), {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (child.error || child.status === null) throw new Error('Incomplete command');
    exitCode = child.status;
    const decode = (bytes: Buffer) => {
      if (bytes.includes(0)) throw new Error('Binary output');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      scan.text(text);
      // Preserve ordinary prefixed logs. Inspect JSON lines embedded in mixed output.
      if (/^\s*(?:\{|\[\s*(?:[{"[]|$)|")/u.test(text)) inspectStructured(text, scan);
      else {
        if (opaqueAttachments({ content: text })) throw new Error('Opaque output');
        for (const line of text.split('\n')) {
          if (/^\s*\{/u.test(line)) inspectStructured(line, scan);
        }
      }
      return text;
    };
    const stdout = decode(child.stdout);
    const stderr = decode(child.stderr);
    // A credential field and its value may have been written to different streams.
    scan.text(stdout + stderr);
    scan.text(stderr + stdout);
    if (scan.count) throw new Error('Sensitive output');
    return { exitCode, stdout, stderr };
  } catch {
    return { exitCode, stderr: 'craft-datasec: command or output withheld. Inspect locally.\n' };
  }
}
