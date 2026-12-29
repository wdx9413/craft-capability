import test from 'node:test';
import assert from 'node:assert/strict';
import { checkArtifact, contradiction } from './lib/handoff-check.mjs';
import { decideStopGate } from '../hooks/stop-gate.mjs';

const template = 'UPDATE sample SET flag=1 WHERE id IN ({{ids}}) AND active=1;';
const expected = { template, ids: ['11','33'], count: 2 };
const sql = template.replace('{{ids}}','33, 11');

test('compare exact template and source set; reject ambiguous targets without echoing data', () => {
  assert.equal(checkArtifact(expected,sql).code,0);
  for (const value of ['11','11,11','11,33,44','11,33 OR true','01,33','11,22','11,33,']) {
    assert.notEqual(checkArtifact(expected,template.replace('{{ids}}',value)).code,0);
  }
  for (const value of [sql+' DROP',sql.replace('active=1','active=0'),sql.replace('sample','other')])
    assert.notEqual(checkArtifact(expected,value).code,0);
  for (const patch of [{ids:[]},{count:3},{ids:['11','11']},{ids:[11,33]},{template:'{{ids}}{{ids}}'}])
    assert.throws(()=>checkArtifact({...expected,...patch},sql));
  assert.equal(checkArtifact({template:'run --target b'},sql).code,1);
  assert.equal(checkArtifact({template:'run --target a'},'run --target a').code,0);
});

test('stop rejects a known contradiction, not ordinary explanations', () => {
  const block = '~~~sql\n'+sql+'\n~~~';
  for (const message of [block+'\n请删除该 ID 后执行', '预计只修改 **3 行**。\n'+block,block+'\n123 不在你提供的清单中']) {
    assert.ok(contradiction(message));
    assert.equal(decideStopGate({last_assistant_message:message,stop_hook_active:false}).decision,'block');
    assert.equal(decideStopGate({lastAssistantMessage:message,stopHookActive:false,terminationReason:'NO_TOOL_CALL'}).decision,'continue');
  }
  for (const value of [undefined,42,'说明',block,'预计修改 2 行\n'+block,'~~~sql\nSELECT 1;\n~~~']) assert.equal(contradiction(value),false);
  assert.equal(contradiction(block.replace('33, 11','11, 11')),true);
  assert.equal(contradiction(block+'\n13 不在原始清单中，已剔除'),false);
  assert.equal(decideStopGate({lastAssistantMessage:block+'\n请删除该 ID 后执行',terminationReason:'NO_TOOL_CALL'}).decision,undefined);
  assert.deepEqual(decideStopGate({terminationReason:'ERROR',lastAssistantMessage:block+'\n请删除该 ID 后执行'}),{});
});
