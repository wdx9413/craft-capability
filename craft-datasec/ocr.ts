import child from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Sanitizer, type Rule } from './rules.ts';

const programs = ['/usr/bin/tesseract', '/opt/homebrew/bin/tesseract', '/usr/local/bin/tesseract'];
const signature = Buffer.from('89504e470d0a1a0a', 'hex');

// Accept a single bounded raster. Remove ancillary chunks such as compressed profiles
// and text before giving the image decoder any bytes. Never pass a file name to OCR.
function raster(file: string) {
  const resolved = path.resolve(file);
  if (!resolved.startsWith(process.cwd() + path.sep) || fs.realpathSync(resolved) !== resolved) {
    throw Error('Unsafe path');
  }
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  // eslint-disable-next-line no-bitwise -- open without following links or blocking on pipes
  const fd = fs.openSync(resolved, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4194304) throw Error('Unsafe file');
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes) !== stat.size || !bytes.subarray(0, 8).equals(signature)
      || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') {
      throw Error('Invalid header');
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (!width || !height || width * height > 8000000 || width > 8192 || height > 8192) {
      throw Error('Unsafe dimensions');
    }
    const chunks = [bytes.subarray(0, 33)];
    let remaining = 4096;
    for (let i = 33; i + 12 <= stat.size;) {
      const type = bytes.toString('latin1', i + 4, i + 8);
      const end = i + 12 + bytes.readUInt32BE(i);
      if (type === 'acTL' || end > stat.size || --remaining < 0) throw Error('Invalid chunk');
      if (['PLTE', 'IDAT', 'IEND'].includes(type)) chunks.push(bytes.subarray(i, end));
      if (type === 'IEND' && end === stat.size) return Buffer.concat(chunks);
      i = end;
    }
    throw Error('Incomplete image');
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectImage(target: string, file: string, rules: readonly Rule[]) {
  const report = (ocr: string, count = 0, categories: string[] = []) => ({
    exitCode: count ? 1 : 2,
    stdout: `${JSON.stringify({ target, ocr, count, categories, decision: 'block', enforced: false })}\n`,
  });
  try {
    const executable = programs.find((candidate) => fs.existsSync(candidate));
    if (!executable) return report('unavailable');
    const result = child.spawnSync(executable, ['stdin', 'stdout', '-l', 'eng', '--psm', '6'], {
      input: raster(file),
      cwd: '/',
      env: { OMP_THREAD_LIMIT: '1', LC_ALL: 'C' },
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 65536,
    });
    if (result.status !== 0 || result.error) return report('unavailable');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
    if (!text.trim()) return report('unavailable');
    const scan = new Sanitizer(rules, () => '', () => false);
    scan.text(text);
    return report(scan.count ? 'detected' : 'no-match', scan.count, [...scan.names]);
  } catch {
    return report('unavailable');
  }
}
