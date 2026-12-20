import assert from 'node:assert/strict';
import test from 'node:test';
import { runDataSecCli } from '../cli.ts';
import { opaqueAttachments } from '../hook.ts';

test('media envelopes are withheld before prompts, calls and results on all hosts', () => {
  const content = [{ type: 'image', source: { type: 'base64', data: 'syntheticMarker' } }];
  for (const host of ['claude', 'codex', 'antigravity']) {
    const prompt = host === 'antigravity' ? 'PreInvocation' : 'UserPromptSubmit';
    const run = (event: string, fields: object) => {
      const payload = { hook_event_name: event, prompt: 'read', lastUserInput: 'read', ...fields };
      const output = runDataSecCli([host, event], JSON.stringify(payload), { CRAFT_DATASEC_ATTACHMENTS: 'on' });
      assert.equal(output.exitCode, 0);
      assert.doesNotMatch(output.stdout!, /syntheticMarker/u);
      return JSON.parse(output.stdout!);
    };
    const decision = host === 'antigravity' ? 'deny' : 'block';
    assert.deepEqual(run(prompt, { content: [{ type: 'text', text: 'ok' }] }), {});
    assert.equal(run(prompt, { content }).decision, decision);
    assert.equal(run(prompt, { content: [{ type: 'text', text: ['example', 'example.org'].join('@') }] }).decision, decision);
    assert.equal(run(prompt, { content: [{ fileData: { fileUri: 'syntheticMarker' } }] }).decision, decision);
    assert.equal(run(prompt, { content: [{ type: 'resource', resource: { uri: 'file:///x', blob: 'syntheticMarker' } }] }).decision, decision);
    const call = run('PreToolUse', host === 'antigravity' ? { toolCall: { name: 'view_image' } } : { tool_name: 'view_image' });
    assert.equal(call.decision ?? call.hookSpecificOutput.permissionDecision, 'deny');
    const result = run('PostToolUse', { tool_response: { content } });
    if (host === 'antigravity') assert.equal(result.decision, 'deny');
    else assert.equal(result.continue, false);
    if (host === 'claude') assert.equal(run('PostToolUseFailure', { content, error: 'failure' }).continue, false);
  }
});

test('bounded media inspection does not treat normal file lists as binary payloads', () => {
  assert.equal(opaqueAttachments({ attachments: [], images: null, tool_response: { files: ['a'] } }), false);
  assert.equal(opaqueAttachments({ tool_input: { inlineData: 'bytes' } }), true);
  assert.equal(opaqueAttachments({ tool_input: { image: 'node:24' }, tool_response: { files: [{ type: 'file', name: 'README.md' }] } }), false);
  assert.equal(opaqueAttachments({ tool_response: { mimeType: 'image/png', blob: 'bytes' } }), true);
  assert.equal(opaqueAttachments({ tool_response: { blob: 'text' } }), false);
  assert.equal(opaqueAttachments({ tool_input: Array(4096).fill(null) }), true);
  assert.equal(opaqueAttachments({ tool_input: JSON.parse('['.repeat(25) + ']'.repeat(25)) }), true);
});

test('failure inspection includes companion fields without returning sensitive output', () => {
  const failed = (data: object) => runDataSecCli(['claude', 'PostToolUseFailure'],
    JSON.stringify({ error: 'build failed', ...data }), { CRAFT_DATASEC_PROFILE: 'strict' });
  assert.deepEqual(JSON.parse(failed({ stderr: 'ordinary compiler warning' }).stdout!), {});
  for (const data of [
    { stderr: 'password=syntheticMarker' },
    { tool_response: { token: 'syntheticMarker' } },
    { content: [{ text: 'password=syntheticMarker' }] },
  ]) {
    const result = failed(data);
    assert.equal(JSON.parse(result.stdout!).continue, false);
    assert.doesNotMatch(result.stdout!, /syntheticMarker/u);
  }
});

test('embedded media cannot receive clear status in retained or relayed data', () => {
  const inputs = [
    '![preview](data:image/png;base64,syntheticMarker)',
    JSON.stringify({ media: { mime_type: 'audio/wav', data: 'syntheticMarker' } }),
    JSON.stringify({ payload: JSON.stringify({ type: 'input_file', file_data: 'syntheticMarker' }) }),
    JSON.stringify({ content: [{ type: 'image', source: { data: 'syntheticMarker' } }] }),
  ];
  for (const raw of inputs) {
    for (const target of ['memory', 'report', 'attachment', 'failure']) {
      const result = runDataSecCli(['flow', target], raw, { CRAFT_DATASEC_ATTACHMENTS: 'on' });
      assert.equal(result.exitCode, 2);
      assert.doesNotMatch(JSON.stringify(result), /syntheticMarker/u);
    }
  }
  const normal = { files: [{ type: 'file', name: 'manifest' }], mimeType: 'text/plain', data: 'note' };
  assert.equal(runDataSecCli(['flow', 'report'], JSON.stringify(normal), {}).exitCode, 0);
  assert.equal(opaqueAttachments({ prompt: inputs[0] }), true);
  assert.equal(opaqueAttachments({ tool_response: { mimeType: 'image/png', bytes: 'syntheticMarker' } }), true);
});

test('protected commands with opaque media or structured credentials withhold both streams', () => {
  const inspect = (source: string) => runDataSecCli(['protect', '--', process.execPath, '-e', source], '', { CRAFT_DATASEC_ATTACHMENTS: 'on', CRAFT_DATASEC_PROFILE: 'strict' });
  for (const expression of [
    'JSON.stringify({["to"+"ken"]:"x"})',
    'JSON.stringify({type:"image",data:"syntheticMarker"})',
    '"data:image/png;base64,syntheticMarker"',
  ]) {
    const result = inspect('console.log("otherStream");console.error(' + expression + ');process.exit(7)');
    assert.equal(result.exitCode, 7);
    assert.match(result.stderr!, /withheld/u);
    assert.doesNotMatch(JSON.stringify(result), /syntheticMarker|otherStream/u);
  }
  assert.equal(inspect('console.log("[INFO] completed")').stdout, '[INFO] completed\n');
  assert.equal(inspect('console.log("log");console.log(JSON.stringify({type:"image",data:"fixture"}))').stdout, undefined);
  assert.equal(inspect('console.log(JSON.stringify({status:"ok"}))').stdout, '{"status":"ok"}\n');
});

test('unchecked media passes by default while adjacent plain text remains protected', () => {
  const image = { type: 'image', source: { type: 'base64', data: 'imageSample' } };
  const env = { CRAFT_TRACE: 'off' };
  for (const host of ['claude', 'codex', 'antigravity']) {
    const run = (event: string, data: object) => JSON.parse(runDataSecCli([host, event],
      JSON.stringify({ hook_event_name: event, ...data }), env).stdout!);
    const prompt = host === 'antigravity' ? 'PreInvocation' : 'UserPromptSubmit';
    const payload = { prompt: 'read', lastUserInput: 'read', files: ['doc.pdf'], attachments: [image] };
    assert.deepEqual(run(prompt, { ...payload, content: [image] }), {});
    assert.deepEqual(run('PreToolUse', { tool_name: 'view_image', toolCall: { name: 'view_image' } }), {});
    assert.deepEqual(run('PostToolUse', { tool_response: { content: [image] } }), {});
    for (const text of [['138', '1234', '5678'].join(''), ['person', 'example.org'].join('@')]) {
      const result = run(prompt, { ...payload, content: [image, { type: 'text', text }] });
      assert.equal(result.decision, host === 'antigravity' ? 'deny' : 'block');
      assert.ok(!JSON.stringify(result).includes(text));
    }
  }
  const input = JSON.stringify({ content: [image] });
  assert.equal(runDataSecCli(['flow', 'external'], input, env).exitCode, 0);
  const safe = runDataSecCli(['protect', '--', process.execPath, '-e', 'console.log(' + JSON.stringify(input) + ')'], '', env);
  assert.equal(safe.stdout, input + '\n');
});
