import fs from 'node:fs';
import { parseSimpleYaml } from 'craft-common-base/craft-config';
import { govern } from '../../../craft-context/knowledge.mjs';
import { readEvidence } from './report.mjs';
import { safePath } from './tool-cli.mjs';

const files = {
  personal: '.craft/knowledge/personal.json',
  team: 'craft-team.json',
  project: 'craft-project.json',
  repository: 'craft-knowledge.json',
  task: '.craft/knowledge/task.json',
  branches: 'craft-branches.yaml',
  config: '.craft/config.yaml',
  localConfig: '.craft/config.local.yaml',
};

function roles(text) {
  const mapping = parseSimpleYaml(text).git?.branchRoles ?? {};
  if (typeof mapping !== 'object' || Array.isArray(mapping)) throw Error('Invalid roles');
  return Object.entries(mapping).map(([key, role]) => ({
    kind: 'branch', key, value: role.branch, evidence: role.evidence,
  }));
}

export function knowledge(root, task, now = Date.now()) {
  const layers = {};
  const unavailable = [];
  for (const [source, file] of Object.entries(files)) {
    try {
      if (!fs.existsSync(safePath(root, file))) continue;
      const text = readEvidence(root, file, 32768);
      layers[source] = file.endsWith('.yaml') ? roles(text) : JSON.parse(text);
    } catch {
      unavailable.push(source);
    }
  }
  return govern(layers, task, now, unavailable);
}
