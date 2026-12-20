import { spawnSync } from 'node:child_process';
import { inspectStructured, opaqueAttachments } from './structured.ts';
export { inspectStructured };
import { Sanitizer, type Rule } from './rules.ts';

// Explicit local CLI only. Never invoke a command supplied by a host event.
export function protectCommand(argv: readonly string[], rules: readonly Rule[], protectMedia = false) {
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
      if (/^\s*(?:\{|\[\s*(?:[{"[]|$)|")/u.test(text)) inspectStructured(text, scan, protectMedia);
      else {
        if (protectMedia && opaqueAttachments({ content: text })) throw new Error('Opaque output');
        for (const line of text.split('\n')) {
          if (/^\s*\{/u.test(line)) inspectStructured(line, scan, protectMedia);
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
