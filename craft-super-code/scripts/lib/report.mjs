import fs from 'node:fs';
import { requireInput, safePath } from './tool-cli.mjs';

export function readEvidence(root, file, limit) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  // eslint-disable-next-line no-bitwise -- combine Node file open flags atomically
  const fd = fs.openSync(safePath(root, file), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireInput(stat.isFile() && stat.size <= limit, 'Expected bounded evidence');
    const bytes = Buffer.alloc(stat.size + 1);
    const size = fs.readSync(fd, bytes);
    requireInput(size === stat.size, 'Incomplete evidence');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    fs.closeSync(fd);
  }
}

export function report(root, file) {
  requireInput(file, 'Expected report path');
  try {
    return JSON.parse(readEvidence(root, file, 1024 * 1024));
  } catch {
    requireInput(false, 'Expected a readable JSON file up to 1 MiB');
  }
}
