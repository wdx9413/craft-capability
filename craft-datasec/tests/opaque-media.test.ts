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
      const output = runDataSecCli([host, event], JSON.stringify(payload), {});
      assert.equal(output.exitCode, 0);
      assert.doesNotMatch(output.stdout!, /syntheticMarker/u);
      return JSON.parse(output.stdout!);
    };
    const decision = host === 'antigravity' ? 'deny' : 'block';
    assert.deepEqual(run(prompt, { content: [{ type: 'text', text: 'ok' }] }), {});
    assert.equal(run(prompt, { content }).decision, decision);
    assert.equal(run(prompt, { content: [{ type: 'text', text: 'password=syntheticMarker' }] }).decision, decision);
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
