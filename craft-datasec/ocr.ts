import { gunzipSync, inflateRawSync } from 'node:zlib';
import child from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Sanitizer, type Rule } from './rules.ts';

const programs = ['/usr/bin/tesseract', '/opt/homebrew/bin/tesseract', '/usr/local/bin/tesseract'];
const signature = Buffer.from('89504e470d0a1a0a', 'hex');

// Accept a single bounded raster. Remove ancillary chunks such as compressed profiles
// and text before giving the image decoder any bytes. Never pass a file name to OCR.
function readAttachment(file: string) {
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
    if (fs.readSync(fd, bytes) !== stat.size) throw Error('Incomplete read');
    return bytes.subarray(0, stat.size);
  } finally {
    fs.closeSync(fd);
  }
}

function raster(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(signature) || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('latin1', 12, 16) !== 'IHDR') throw Error('Invalid header');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > 8000000 || width > 8192 || height > 8192) {
    throw Error('Unsafe dimensions');
  }
  const chunks = [bytes.subarray(0, 33)];
  let remaining = 4096;
  for (let i = 33; i + 12 <= bytes.length;) {
    const type = bytes.toString('latin1', i + 4, i + 8);
    const end = i + 12 + bytes.readUInt32BE(i);
    if (type === 'acTL' || end > bytes.length || --remaining < 0) throw Error('Invalid chunk');
    if (['PLTE', 'IDAT', 'IEND'].includes(type)) chunks.push(bytes.subarray(i, end));
    if (type === 'IEND' && end === bytes.length) return Buffer.concat(chunks);
    i = end;
  }
  throw Error('Incomplete image');
}

function extractMedia(bytes: Buffer, frame: boolean) {
  const program = ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']
    .find(candidate => fs.existsSync(candidate));
  if (!program) throw Error('No decoder');
  let format: string;
  if (bytes.toString('latin1', 4, 8) === 'ftyp') format = 'mov';
  else if (bytes.readUInt32BE(0) === 0x1a45dfa3) format = 'matroska';
  else if (frame && bytes.readUInt16BE(0) === 0xffd8) format = 'mjpeg';
  else throw Error('Unsupported container');
  const output = frame
    ? ['-map', '0:v:0', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe']
    : ['-map', '0:s:0', '-c:s', 'srt', '-f', 'srt'];
  const result = child.spawnSync(program, ['-nostdin', '-v', 'error', '-max_alloc', '33554432',
    '-threads', '1', '-max_pixels', '8000000', '-protocol_whitelist', 'pipe', '-f', format,
    '-i', 'pipe:0', '-threads', '1', ...output, 'pipe:1'], {
    input: bytes,
    cwd: '/',
    env: { LC_ALL: 'C' },
    timeout: 5000,
    killSignal: 'SIGKILL',
    maxBuffer: frame ? 4194304 : 65536,
  });
  if (result.status !== 0 || result.error) throw Error('Media unavailable');
  return result.stdout;
}

function firstPage(source: Buffer) {
  const executable = ['/usr/bin/pdftoppm', '/opt/homebrew/bin/pdftoppm', '/usr/local/bin/pdftoppm']
    .find(candidate => fs.existsSync(candidate));
  if (!executable || source.toString('latin1', 0, 5) !== '%PDF-') throw Error('No PDF renderer');
  const result = child.spawnSync(executable, ['-singlefile', '-f', '1', '-l', '1', '-scale-to', '1600', '-png', '-'], {
    input: source,
    cwd: '/',
    env: { LC_ALL: 'C' },
    timeout: 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 4194304,
  });
  if (result.status !== 0 || result.error) throw Error('PDF unavailable');
  return result.stdout;
}

// Read only local ZIP records. Never resolve names on disk. Even a hit-free
// sample is incomplete: other entries, metadata and binary parts may be opaque.
function inspectArchive(input: Buffer, scan: Sanitizer, embedded = false) {
  let image: Buffer | undefined;
  let remaining = 4194304;
  let entries = 64;
  let texts = 0;
  function inspect(data: Buffer, depth: number) {
    if (--entries < 0 || depth > 3 || remaining <= 0) throw Error('Archive limit');
    if (depth) remaining -= data.length;
    if (data.readUInt16LE(0) === 0x8b1f) {
      inspect(gunzipSync(data, { maxOutputLength: remaining }), depth + 1);
      return;
    }
    if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
      let start = 0;
      while (data.readUInt32LE(start) === 0x04034b50) {
        const flags = data.readUInt16LE(start + 6);
        const method = data.readUInt16LE(start + 8);
        const size = data.readUInt32LE(start + 18);
        const rawSize = data.readUInt32LE(start + 22);
        const offset = start + 30 + data.readUInt16LE(start + 26) + data.readUInt16LE(start + 28);
        start = offset + size;
        if (![0, 2048].includes(flags) || ![0, 8].includes(method) || start > data.length ||
            rawSize > remaining || --entries < 0) throw Error('Unsupported entry');
        const packed = data.subarray(offset, start);
        const body = method ? inflateRawSync(packed, { maxOutputLength: remaining }) : packed;
        if (body.length !== rawSize) throw Error('Invalid size');
        if (body.length > 1) inspect(body, depth + 1);
      }
      if (data.readUInt32LE(start) !== 0x02014b50) throw Error('Missing directory');
      return;
    }
    if (embedded && depth && (data.subarray(0, 8).equals(signature) || data.readUInt16BE(0) === 0xffd8)) {
      image ??= data;
      return;
    }
    if (embedded || !depth || data.includes(0)) return;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    scan.text(text);
    texts++;
  }
  inspect(input, 0);
  if (embedded && image) return image;
  if (!texts) throw Error('No content');
  return input;
}

export function inspectAttachment(target: string, mode: string, file: string, rules: readonly Rule[]) {
  const report = (inspection: string, count = 0, categories: string[] = []) => ({
    exitCode: count ? 1 : 2,
    stdout: JSON.stringify({
      target,
      ...mode === '--ocr' ? { ocr: inspection } : { inspection, mode },
      count,
      categories,
      decision: 'block',
      enforced: false,
    }) + '\n',
  });
  try {
    const source = readAttachment(file);
    const scan = new Sanitizer(rules, () => '', () => false);
    if (mode === '--archive') inspectArchive(source, scan);
    else {
      let output: Buffer;
      if (mode === '--subtitles') output = extractMedia(source, false);
      else {
        const executable = programs.find((candidate) => fs.existsSync(candidate));
        if (!executable) return report('unavailable');
        let image: Buffer = source;
        if (mode === '--pdf') image = firstPage(source);
        if (mode === '--embedded') image = inspectArchive(source, scan, true);
        if (mode === '--frame' || image.readUInt16BE(0) === 0xffd8) image = extractMedia(image, true);
        const language = mode === '--ocr-zh' ? 'chi_sim' : 'eng';
        const result = child.spawnSync(executable, ['stdin', 'stdout', '-l', language, '--psm', '6'], {
          input: raster(image),
          cwd: '/',
          env: { OMP_THREAD_LIMIT: '1', LC_ALL: 'C' },
          timeout: 5000,
          killSignal: 'SIGKILL',
          maxBuffer: 65536,
        });
        if (result.status !== 0 || result.error) return report('unavailable');
        output = result.stdout;
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(output);
      if (!text.trim()) return report('unavailable');
      scan.text(text);
    }
    return report(scan.count ? 'detected' : 'no-match', scan.count, [...scan.names]);
  } catch {
    return report('unavailable');
  }
}
