import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { linkLocalBins } from './link-local-bins.mjs';
import { buildAllCliPlugins } from './build-cli-plugins.mjs';

test('bundled CLI reads a private draft from stdin and rejects unsafe fields', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-bundle-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const built = buildAllCliPlugins(path.join(root,'plugins'), {skillsRoot:false});
  const bins = linkLocalBins({sourceDir:path.join(root,'plugins'),binDir:path.join(root,'bin')});
  assert.deepEqual(bins.missing,[]);
  assert.deepEqual([...new Set(bins.linked.map(row=>path.basename(path.dirname(path.dirname(row.target)))))].sort(),
    built.map(plugin=>plugin.name).sort());
  const ctx = built.find(p=>p.name === 'craft-context').dir;
  const doc = fs.readFileSync(path.join(ctx,'skills/craft-context/SKILL.md'),'utf8');
  assert.match(doc,/collect --apply/);
  const input = doc.match(/\{"task":"reading".*?\]\}/u)[0];
  const cwd = path.join(root,'project');
  fs.mkdirSync(cwd);
  const env = {...process.env,CRAFT_TRACE:'off',CRAFT_DATA_DIR:path.join(root,'data')};
  delete env.CRAFT_CTX_GLOBAL_DIR;
  delete env.CRAFT_CTX_PROJECT_BINDING;
  const run = (args,raw=input) => spawnSync(process.execPath,[path.join(ctx,'bin/craft-ctx.mjs'),...args],
    {cwd,env,input:raw,encoding:'utf8'});
  const plan = run(['collect']);
  assert.equal(plan.status,0,plan.stderr);
  assert.equal(JSON.parse(plan.stdout).mode,'plan');
  assert.equal(fs.existsSync(env.CRAFT_DATA_DIR),false);
  for (const bad of [input.replace('练习笔记','/Users/example/private'),'{','x'.repeat(66000)]) {
    const failed = run(['collect','--apply'],bad);
    assert.equal(failed.status,2);
    assert.doesNotMatch(failed.stderr,/example\/private/);
  }
  assert.equal(run(['collect','--confirm-user']).status,2);
  const applied = run(['collect','--apply']);
  assert.equal(applied.status,0,applied.stderr);
  const id = JSON.parse(applied.stdout).results[0].id;
  const show = JSON.parse(run(['show',id,'--json']).stdout);
  assert.equal(show.entry.trustState,'draft');
  assert.equal(show.entry.member,'knowledge');
  assert.equal(run(['collect','--apply']).status,1);
  assert.deepEqual(fs.readdirSync(cwd),[]);
});
