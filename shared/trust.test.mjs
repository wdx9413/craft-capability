import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { approveBlockRelease, approveCredentialWrite, approvePolicyEdit, digestFiles, digestValue, hasBlockReleaseGrant, hasCredentialWriteGrant, hasPolicyEditGrant, isTrusted, readTrustStore, recordTrust, revokeTrust, trustStorePath } from "./trust.mjs";

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "craft-trust-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(tmp, "repo");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
  function cli(args, expected = 0) {
    const proc = spawnSync(process.execPath, [fileURLToPath(new URL("./trust-cli.mjs", import.meta.url)), ...args], {
      cwd: root, encoding: "utf8", env: { ...process.env, CRAFT_DATA_DIR: dataDir, CRAFT_TRUST_ALL: "0" },
    });
    assert.equal(proc.status, expected, proc.stderr);
    return expected ? proc.stderr : JSON.parse(proc.stdout);
  }
  return { cli, root, dataDir };
}

test("CLI resolves actual LSP, config, and custom rule digests without granting trust", (t) => {
  const { cli, root, dataDir } = fixture(t);
  const config = path.join(root, ".craft", "config.yml");
  const rules = path.join(root, ".craft", "datasec-rules.md");
  fs.writeFileSync(config, "codebase:\n  lsp:\n    java:\n      command: java-language-server\n      args: [test]\n");
  fs.writeFileSync(rules, "test");
  const inspect = (kind) => cli(["digest", "--kind", kind]);
  const lsp = inspect("lsp");
  assert.equal(lsp.digest, digestValue({ java: { command: "java-language-server", args: ["test"] } }));
  assert.equal(inspect("craft-config").digest, digestFiles([config]));
  assert.equal(inspect("datasec-custom-rules").digest, digestFiles([rules]));
  const store = trustStorePath({ dataDir });
  assert.equal(fs.existsSync(store), false);
  assert.equal(lsp.trusted, false);
  const args = ["--kind", "lsp", "--digest", lsp.digest];
  const { key, entry } = cli(["trust", ...args]);
  assert.deepEqual(cli(["list"]).entries[key], entry);
  assert.equal(inspect("lsp").trusted, true);
  assert.equal(isTrusted("craft-config", root, lsp.digest, { dataDir }).trusted, false);
  assert.equal(isTrusted("lsp", path.dirname(root), lsp.digest, { dataDir }).trusted, false);
  const alias = path.join(path.dirname(root), "alias");
  fs.symlinkSync(root, alias, "junction");
  assert.equal(isTrusted("lsp", alias, lsp.digest, { dataDir }).trusted, true);
  fs.appendFileSync(config, "      idle_timeout_ms: 100\n");
  assert.equal(inspect("lsp").trusted, false);
  assert.equal(cli(["revoke", ...args]).removed, 1);
  assert.deepEqual(readTrustStore({ dataDir }).entries, {});
  assert.deepEqual(fs.readdirSync(path.dirname(store)), ["trust.json"]);
});

test("trust CLI rejects unsupported and missing inputs and validates grant scope and expiry", (t) => {
  const { cli, dataDir, root } = fixture(t);
  assert.match(cli([], 2), /Usage: craft-trust/);
  assert.match(cli(["trust", "--kind", "other", "--digest", digestValue("x")], 2), /Invalid trust kind/);
  assert.match(cli(["trust", "--kind", "lsp"], 2), /Expected sha256/);
  assert.match(cli(["digest", "--kind", "lsp"], 2), /No lsp configuration/);
  assert.match(cli(["approve-policy", "--minutes", "61"], 2), /between 1 and 60/);
  assert.match(cli(["approve-policy", "--minutes", "NaN"], 2), /between 1 and 60/);
  assert.match(cli(["approve-policy", "--minutes", "0"], 2), /between 1 and 60/);
  assert.equal(fs.existsSync(trustStorePath({ dataDir })), false);
  const grant = cli(["approve-policy"]);
  assert.equal(Date.parse(grant.expiresAt) - Date.parse(grant.grantedAt), 900000);
  assert.equal(hasPolicyEditGrant(root, { dataDir }), true);
  assert.equal(hasPolicyEditGrant(path.dirname(root), { dataDir }), false);
  const maxGrant = approvePolicyEdit(root, { dataDir, minutes: 60 });
  assert.equal(Date.parse(maxGrant.expiresAt) - Date.parse(maxGrant.grantedAt), 3600000);
  t.mock.method(Date, "now", () => Date.parse(maxGrant.expiresAt));
  assert.equal(hasPolicyEditGrant(root, { dataDir }), false);
});

test('trust lookup supports isolated home paths and never grants a missing project or kind', t => {
  const { dataDir } = fixture(t);
  const previous = process.env.CRAFT_DATA_DIR;
  delete process.env.CRAFT_DATA_DIR;
  try {
    assert.equal(trustStorePath({ homeDir: dataDir }), path.join(dataDir, '.craft_data/global/trust.json'));
    assert.equal(trustStorePath(), path.join(os.homedir(), '.craft_data/global/trust.json'));
    assert.throws(() => isTrusted(undefined, undefined, digestValue('a'), { dataDir }), /Invalid trust kind/);
    assert.equal(isTrusted('lsp', undefined, digestValue('a'), { dataDir }).trusted, false);
    assert.equal(isTrusted('lsp', path.join(dataDir, 'missing'), digestValue('a'), { dataDir }).trusted, false);
  } finally {
    if (previous !== undefined) process.env.CRAFT_DATA_DIR = previous;
  }
});

test('damaged trust records, symlinked stores and unsuccessful writes never grant access', t => {
  const { dataDir, root } = fixture(t);
  const options = { dataDir };
  const file = trustStorePath(options);
  const dir = path.dirname(file);
  const one = digestValue('first');
  const approve = () => recordTrust('lsp', root, one, options);
  const check = () => isTrusted('lsp', root, one, options).trusted;
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(isTrusted('lsp', root, '', options).reason, 'missing_digest');
  const absent = digestFiles([file]);
  fs.writeFileSync(file, '{}');
  assert.notEqual(absent, digestFiles([file]));
  for (const json of ['{', 'null', '{"schema":"old"}', '{"schema":"craft.trust.v1"}']) {
    fs.writeFileSync(file, json);
    assert.equal(check(), false);
  }
  const { key } = approve();
  assert.ok(check());
  const original = fs.readFileSync(file, 'utf8');
  const bad = JSON.parse(original);
  bad.entries[key].digest = digestValue('other');
  fs.writeFileSync(file, JSON.stringify(bad));
  assert.equal(check(), false);
  fs.writeFileSync(file, original);
  const fail = t.mock.method(fs, 'fsyncSync', () => { throw Error('fixture write interrupted'); });
  assert.throws(() => revokeTrust('lsp', root, undefined, options), /interrupted/);
  fail.mock.restore();
  assert.deepEqual(fs.readdirSync(dir), ['trust.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const moved = path.join(dataDir, 'moved');
  fs.renameSync(dir, moved);
  fs.symlinkSync(moved, dir, 'junction');
  assert.equal(check(), false);
  assert.throws(approve, /Unsafe trust/);
  assert.equal(fs.readFileSync(path.join(moved, 'trust.json'), 'utf8'), original);
});

test('live trust locks time out, abandoned locks recover and project revocation preserves other grants', t => {
  const { dataDir, root } = fixture(t);
  const options = { dataDir };
  const lock = trustStorePath(options) + '.lock';
  fs.mkdirSync(lock, { recursive: true });
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
  assert.throws(() => recordTrust('lsp', root, digestValue('a'), options), /Timed out/);
  wait.mock.restore();
  fs.utimesSync(lock, new Date(0), new Date(0));
  for (const key of ['a', 'b']) recordTrust('lsp', root, digestValue(key), options);
  recordTrust('quality-gate', root, digestValue('c'), options);
  assert.equal(revokeTrust('lsp', root, undefined, options).removed, 2);
  assert.equal(revokeTrust('lsp', root, undefined, options).removed, 0);
  assert.equal(isTrusted('quality-gate', root, digestValue('c'), options).trusted, true);
});

test("environment variables cannot grant trust, even in a test process with an isolated store", (t) => {
  const { cli, dataDir, root } = fixture(t);
  const original = { ...process.env };
  t.after(() => {
    for (const name of ["CRAFT_TRUST_ALL", "CRAFT_DATA_DIR", "NODE_TEST_CONTEXT"]) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  });
  const check = (options) => isTrusted("lsp", root, digestValue("fixture"), options).trusted;
  process.env.CRAFT_TRUST_ALL = "1";
  delete process.env.NODE_TEST_CONTEXT;
  assert.equal(check({ dataDir }), false);
  process.env.NODE_TEST_CONTEXT = "child-v8";
  process.env.CRAFT_DATA_DIR = dataDir;
  assert.equal(check({}), false);
  cli(['trust', '--kind', 'lsp', '--digest', digestValue('fixture')]);
  assert.equal(check({ dataDir }), true);
  assert.equal(isTrusted('lsp', root, digestValue('changed'), { dataDir }).trusted, false);
});

test('a credential-write grant is explicit, short-lived and scoped to one project', t => {
  const { cli, dataDir, root } = fixture(t);
  assert.equal(hasCredentialWriteGrant(root, { dataDir }), false);
  assert.equal(fs.existsSync(trustStorePath({ dataDir })), false);
  // A default grant covers a working hour; anything beyond the ceiling is refused.
  for (const minutes of ['241', '0', 'NaN', '1.5']) {
    assert.match(cli(['approve-credential', '--minutes', minutes], 2), /between 1 and 240/);
  }
  assert.equal(fs.existsSync(trustStorePath({ dataDir })), false);
  const grant = cli(['approve-credential']);
  assert.equal(Date.parse(grant.expiresAt) - Date.parse(grant.grantedAt), 3600000, 'default grant lasts one hour');
  assert.equal(hasCredentialWriteGrant(root, { dataDir }), true);
  assert.equal(hasCredentialWriteGrant(path.join(root, 'other-project'), { dataDir }), false);
  assert.equal(hasCredentialWriteGrant(path.dirname(root), { dataDir }), false);
  assert.equal(hasPolicyEditGrant(root, { dataDir }), false, 'a credential grant never grants policy editing');
  const alias = path.join(path.dirname(root), 'alias');
  fs.symlinkSync(root, alias, 'junction');
  assert.equal(hasCredentialWriteGrant(alias, { dataDir }), true, 'a symlinked path to the same project is the same project');
  const long = approveCredentialWrite(root, { dataDir, minutes: 240 });
  assert.equal(Date.parse(long.expiresAt) - Date.parse(long.grantedAt), 240 * 60000);
  t.mock.method(Date, 'now', () => Date.parse(long.expiresAt));
  assert.equal(hasCredentialWriteGrant(root, { dataDir }), false, 'the grant expires');
});

test('a credential-write grant is still live just before it expires', t => {
  const { cli, dataDir, root } = fixture(t);
  const grant = cli(['approve-credential']);
  t.mock.method(Date, 'now', () => Date.parse(grant.expiresAt) - 1000);
  assert.equal(hasCredentialWriteGrant(root, { dataDir }), true, '59:59 into a one-hour grant it still applies');
});

test('a credential-write grant cannot be forged through the store, the clock or the environment', t => {
  const { cli, dataDir, root } = fixture(t);
  const options = { dataDir };
  const file = trustStorePath(options);
  const check = () => hasCredentialWriteGrant(root, options);
  assert.throws(() => approveCredentialWrite(root, { ...options, minutes: 241 }), /between 1 and 240/);
  cli(['approve-credential']);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const key = `credential-write|${fs.realpathSync(root)}`;
  assert.ok(store.grants[key]);
  for (const mutate of [
    (g) => { g.schema = 'craft.policy-edit-grant.v1'; },
    (g) => { g.root = path.join(root, 'other'); },
    (g) => { g.expiresAt = new Date(Date.parse(g.grantedAt) + 5 * 3600_000).toISOString(); },
    (g) => { g.grantedAt = new Date(Date.now() + 3600_000).toISOString(); g.expiresAt = new Date(Date.now() + 2 * 3600_000).toISOString(); },
  ]) {
    const damaged = JSON.parse(JSON.stringify(store));
    mutate(damaged.grants[key]);
    fs.writeFileSync(file, JSON.stringify(damaged));
    assert.equal(check(), false);
  }
  fs.writeFileSync(file, JSON.stringify(store));
  assert.equal(check(), true);
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  for (const name of ['CRAFT_TRUST_ALL', 'CRAFT_CREDENTIAL_GRANT', 'SC_CREDENTIAL_GRANT', 'SC_ALLOW_SECRETS']) process.env[name] = '1';
  fs.writeFileSync(file, '{"schema":"craft.trust.v1","entries":{},"grants":{}}');
  assert.equal(check(), false, 'no environment variable stands in for a grant');
  const moved = path.join(dataDir, 'moved');
  fs.renameSync(path.dirname(file), moved);
  fs.symlinkSync(moved, path.dirname(file), 'junction');
  assert.match(cli(['approve-credential'], 2), /Unsafe trust directory/, 'a symlinked store is refused before anything is written');
  assert.equal(check(), false, 'a grant behind a symlinked store is not honoured');
});

test('a block-release grant is short-lived, scoped to one workspace, and rejects invalid duration', t => {
  const { cli, dataDir, root } = fixture(t);
  const options = { dataDir };
  assert.equal(hasBlockReleaseGrant(root, options), false);
  assert.throws(() => approveBlockRelease(root, { ...options, minutes: 61 }), /between 1 and 60/);
  const grant = cli(['approve-block', '--minutes', '15']);
  assert.equal(grant.schema, 'craft.block-release-grant.v1');
  assert.equal(hasBlockReleaseGrant(root, options), true);
  assert.equal(hasBlockReleaseGrant(path.dirname(root), options), false);
  t.mock.method(Date, 'now', () => Date.parse(grant.expiresAt) + 1000);
  assert.equal(hasBlockReleaseGrant(root, options), false);
});
