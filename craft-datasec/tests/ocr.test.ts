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
    const result = runDataSecCli(['flow', target, '--ocr', file], '', {});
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
