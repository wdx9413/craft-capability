import { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// In-process APIs and CLI children must agree on both the native home and the runtime slot.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-test-home-'));
export const isolatedState = { HOME: home, USERPROFILE: home, CRAFT_DATA_DIR: path.join(home, 'data'),
  XDG_STATE_HOME: path.join(home, 'state'), CRAFT_TRACE_DIR: path.join(home, 'trace') };
const keys = [...Object.keys(isolatedState), 'CRAFT_LEGACY_REPO_TMP', 'CRAFT_TRUST_ALL'];
const saved = new Map(keys.map(key => [key, process.env[key]]));
Object.assign(process.env, isolatedState);
delete process.env.CRAFT_LEGACY_REPO_TMP;
delete process.env.CRAFT_TRUST_ALL;
after(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});
