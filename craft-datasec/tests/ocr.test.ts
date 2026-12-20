import test from 'node:test';
import assert from 'node:assert/strict';
import child from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runDataSecCli } from '../cli.ts';

test('explicit image inspection blocks on hits, uncertainty and unsupported inputs without exporting text', (t) => {
  const dir = fs.mkdtempSync('ocr-test-');
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const png = path.join(dir, 'private.png');
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const run = (file = png, target = 'attachment', code = 2) => {
    const result = runDataSecCli(['flow', target, '--ocr', file], '', { CRAFT_DATASEC_RULES: 'password' });
    assert.equal(result.exitCode, code);
    assert.doesNotMatch(JSON.stringify(result), /private|fixtureMarker/u);
    const report = JSON.parse(result.stdout!);
    assert.equal(report.decision, 'block');
    assert.equal(report.enforced, false);
    return report;
  };
  const installed = t.mock.method(fs, 'existsSync', (file: string) => file === '/usr/bin/tesseract');
  let status: number | null = 0;
  let stdout = Buffer.from('password=fixtureMarker');
  const processCall = t.mock.method(child, 'spawnSync', (file: string, args: string[], options: child.SpawnSyncOptions) => {
    assert.equal(file, '/usr/bin/tesseract');
    assert.deepEqual(args, ['stdin', 'stdout', '-l', 'eng', '--psm', '6']);
    assert.equal(options.cwd, '/');
    assert.deepEqual(options.input, pixel);
    assert.equal(options.timeout, 5000);
    assert.equal(options.maxBuffer, 65536);
    assert.equal(options.env!.PATH, undefined);
    return { status, stdout, stderr: Buffer.from('fixtureMarker') };
  });
  fs.writeFileSync(png, pixel);
  for (const target of ['attachment', 'report', 'success', 'memory']) {
    const report = run(png, target, 1);
    assert.deepEqual(report.categories, ['password']);
    assert.equal(report.count, 1);
    assert.equal(report.target, target);
  }
  stdout = Buffer.from('fixtureMarker');
  assert.equal(run().ocr, 'no-match');
  status = null;
  assert.equal(run().ocr, 'unavailable');
  status = 1;
  assert.equal(run().ocr, 'unavailable');
  status = 0;
  stdout = Buffer.alloc(0);
  run();
  stdout = Buffer.from([255]);
  run();
  const before = processCall.mock.callCount();
  const link = path.join(dir, 'link.png');
  fs.symlinkSync('private.png', link);
  run(link);
  fs.unlinkSync(link);
  fs.linkSync(png, link);
  run(link);
  fs.unlinkSync(link);
  run('../private.png');
  run(dir);
  const huge = Buffer.from(pixel);
  huge.writeUInt32BE(8000001, 16);
  const animated = Buffer.from(pixel);
  animated.write('acTL', 37);
  const invalid = [Buffer.alloc(4194305), Buffer.alloc(32), huge, animated, pixel.subarray(0, -1)];
  for (const bytes of invalid) {
    fs.writeFileSync(png, bytes);
    run();
  }
  fs.writeFileSync(png, pixel);
  installed.mock.mockImplementation(() => false);
  run();
  assert.equal(processCall.mock.callCount(), before);
  assert.deepEqual(fs.readdirSync(dir), ['private.png']);
});

test('media and archive checks never approve uninspected bytes or echo decoded text', t => {
  const dir = fs.mkdtempSync('media-test-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private.mp4');
  const text = ['password', 'markerLocal'].join('=');
  const check = (mode: string, expected: string, content: Buffer) => {
    fs.writeFileSync(file, content);
    const result = runDataSecCli(['flow', 'external', mode, file], '', { CRAFT_DATASEC_RULES: 'password' });
    assert.equal(result.exitCode, expected === 'detected' ? 1 : 2);
    assert.doesNotMatch(JSON.stringify(result), /markerLocal|private/u);
    const report = JSON.parse(result.stdout!);
    assert.equal(report.inspection, expected);
    assert.equal(report.decision, 'block');
    assert.equal(report.enforced, false);
  };
  const media = Buffer.from('000000186674797069736f6d', 'hex');
  const frame = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const installed = t.mock.method(fs, 'existsSync', () => true);
  let status = 0;
  let subtitle = text;
  let expectedLanguage = 'eng';
  const decoder = t.mock.method(child, 'spawnSync', (exe: string, args: string[], opts: child.SpawnSyncOptions) => {
    if (exe.endsWith('tesseract')) {
      assert.equal(args[3], expectedLanguage);
      return { status, stdout: Buffer.from(text) };
    }
    if (exe.endsWith('pdftoppm')) {
      assert.equal(args.at(-1), '-');
      assert.ok(args.includes('-singlefile'));
      assert.equal(args.includes(file), false);
      return { status, stdout: frame };
    }
    assert.equal(exe, '/usr/bin/ffmpeg');
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'pipe');
    assert.equal(args.includes(file), false);
    assert.equal(opts.cwd, '/');
    assert.equal(opts.env!.PATH, undefined);
    assert.equal(opts.timeout, 5000);
    return { status, stdout: args.includes('png') ? frame : Buffer.from(subtitle) };
  });
  check('--pdf', 'detected', Buffer.from('%PDF-1.5'));
  check('--pdf', 'unavailable', media);
  expectedLanguage = 'chi_sim';
  check('--ocr-zh', 'detected', frame);
  check('--ocr-zh', 'detected', Buffer.from('ffd8ffe0', 'hex'));
  expectedLanguage = 'eng';
  check('--subtitles', 'detected', media);
  check('--frame', 'detected', media);
  subtitle = 'public caption';
  check('--subtitles', 'no-match', Buffer.from('1a45dfa3', 'hex'));
  subtitle = '';
  check('--subtitles', 'unavailable', media);
  status = 1;
  check('--pdf', 'unavailable', Buffer.from('%PDF-1'));
  check('--subtitles', 'unavailable', media);
  const calls = decoder.mock.callCount();
  check('--frame', 'unavailable', Buffer.from('unsupported'));
  installed.mock.mockImplementation(() => false);
  check('--frame', 'unavailable', media);
  check('--pdf', 'unavailable', Buffer.from('%PDF-1'));
  check('--subtitles', 'unavailable', media);
  const shortRead = t.mock.method(fs, 'readSync', () => 0);
  check('--subtitles', 'unavailable', media);
  shortRead.mock.restore();
  assert.equal(decoder.mock.callCount(), calls);
});

test('nested archives bound expansion and never extract entries onto disk', async t => {
  const { gzipSync, deflateRawSync } = await import('node:zlib');
  const dir = fs.mkdtempSync('archive-test-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'attachment');
  const check = (data: Buffer, expected = 'unavailable') => {
    fs.writeFileSync(file, data);
    const result = runDataSecCli(['flow', 'memory', '--archive', file], '', { CRAFT_DATASEC_RULES: 'password' });
    assert.equal(JSON.parse(result.stdout!).inspection, expected);
    assert.equal(JSON.parse(result.stdout!).decision, 'block');
    assert.doesNotMatch(JSON.stringify(result), /localMarker/u);
  };
  const secret = Buffer.from(['password', 'localMarker'].join('='));
  const zip = (data: Buffer, method = 0) => {
    const header = Buffer.alloc(30);
    const bytes = method ? deflateRawSync(data) : data;
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(data.length, 22);
    return Buffer.concat([header, bytes, Buffer.from('504b0102', 'hex')]);
  };
  check(zip(gzipSync(secret), 8), 'detected');
  const embedded = (data: Buffer) => {
    fs.writeFileSync(file, data);
    return runDataSecCli(['flow', 'attachment', '--embedded', file], '', { CRAFT_DATASEC_RULES: 'password' });
  };
  assert.equal(embedded(zip(secret)).exitCode, 2);
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const installed = t.mock.method(fs, 'existsSync', () => true);
  const ocr = t.mock.method(child, 'spawnSync', () => ({ status: 0, stdout: secret }));
  assert.equal(embedded(zip(image, 8)).exitCode, 1);
  assert.equal(ocr.mock.callCount(), 1);
  ocr.mock.restore();
  installed.mock.restore();
  check(gzipSync(zip(secret)), 'detected');
  check(gzipSync(Buffer.from('public')), 'no-match');
  check(secret);
  check(gzipSync(Buffer.alloc(4194305)));
  check(gzipSync(Buffer.alloc(20)));
  check(zip(Buffer.alloc(0)));
  check(gzipSync(gzipSync(gzipSync(gzipSync(secret)))));
  for (const offset of [6, 8, 18, 22]) {
    const broken = zip(secret);
    broken.writeUInt16LE(65535, offset);
    check(broken);
  }
  const partial = zip(secret);
  partial[partial.length - 4] = 0;
  check(partial);
  assert.deepEqual(fs.readdirSync(dir), ['attachment']);
});
