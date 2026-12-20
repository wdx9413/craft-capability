import fs from 'node:fs';
import { requireInput, safePath } from './tool-cli.mjs';

export function report(root, file) {
  requireInput(file, 'Expected report path');
  const name = safePath(root, file);
  try {
    const stat = fs.lstatSync(name);
    requireInput(stat.isFile() && stat.size <= 1024 * 1024, 'Expected small report');
    return JSON.parse(fs.readFileSync(name, 'utf8'));
  } catch {
    requireInput(false, 'Expected a readable JSON file up to 1 MiB');
  }
}
