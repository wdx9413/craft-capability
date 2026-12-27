import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILTIN_SECURITY_PATTERNS,
  SECURITY_RULE_IDS,
  classifySqliSeverity,
  loadProjectSecurityRules,
  loadSecurityGuidance,
  scanContentForSecurity,
  scanDiffForSecurity,
  tallyVerifierVotes,
  toSarif,
} from "./lib/security-patterns.mjs";
import { runSecurityCli, scanChanges, scanCodebase } from "./craft-security.mjs";
import { decideWriteGuard } from "../hooks/write-guard.mjs";
import { buildReviewPacket, HIGH_RISK_SYSTEM_PROMPT } from "./craft-review.mjs";
import { runVerify } from "./craft-verify.mjs";
import { fileURLToPath } from "node:url";
import "./fixtures/isolated-state.mjs";

function makeTempDir(prefix = "craft-sec-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "tester-local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

test("4-language SQL injection rules block unsafe queries and allow parameterized queries", () => {
  assert.equal(Object.keys(SECURITY_RULE_IDS).length, BUILTIN_SECURITY_PATTERNS.length);

  // Java MyBatis ${} vs #{}
  const mybatisBad = `<select id="findUser">SELECT * FROM users WHERE name = '\${name}'</select>`;
  const mybatisGood = `<select id="findUser">SELECT * FROM users WHERE name = #{name}</select>`;
  assert.equal(scanContentForSecurity("src/mapper/UserMapper.xml", mybatisBad)[0]?.ruleName, "sqli_mybatis_dollar");
  assert.equal(scanContentForSecurity("src/mapper/UserMapper.xml", mybatisGood).length, 0);

  // Java JDBC / JdbcTemplate concat
  const javaBad = `stmt.executeQuery("SELECT * FROM users WHERE id = " + userId);`;
  const javaGood = `jdbcTemplate.query("SELECT * FROM users WHERE id = ?", mapper, userId);`;
  assert.equal(scanContentForSecurity("src/UserDao.java", javaBad)[0]?.ruleName, "sqli_java_concat");
  assert.equal(scanContentForSecurity("src/UserDao.java", javaGood).length, 0);

  // Go fmt.Sprintf / +
  const goBad = `rows, err := db.Query(fmt.Sprintf("SELECT * FROM orders WHERE id = %s", id))`;
  const goGood = `rows, err := db.Query("SELECT * FROM orders WHERE id = $1", id)`;
  assert.equal(scanContentForSecurity("internal/repo/order.go", goBad)[0]?.ruleName, "sqli_go_fmt_concat");
  assert.equal(scanContentForSecurity("internal/repo/order.go", goGood).length, 0);

  // Python f-string / % / format
  const pyBad = `cursor.execute(f"SELECT * FROM accounts WHERE handle = '{handle}'")`;
  const pyGood = `cursor.execute("SELECT * FROM accounts WHERE handle = %s", (handle,))`;
  assert.equal(scanContentForSecurity("app/repo.py", pyBad)[0]?.ruleName, "sqli_python_interp");
  assert.equal(scanContentForSecurity("app/repo.py", pyGood).length, 0);

  // TS/JS template literal
  const tsBad = "const rows = await db.query(`SELECT * FROM items WHERE slug = '${slug}'`);";
  const tsGood = "const rows = await db.query('SELECT * FROM items WHERE slug = $1', [slug]);";
  assert.equal(scanContentForSecurity("src/db.ts", tsBad)[0]?.ruleName, "sqli_js_template_concat");
  assert.equal(scanContentForSecurity("src/db.ts", tsGood).length, 0);
});

test("general security sinks, inline exemptions, test exclusion, and custom project rules work", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(scanContentForSecurity("src/run.py", "subprocess.run(cmd, shell=True)")[0]?.ruleName, "python_subprocess_shell");
  assert.equal(scanContentForSecurity("src/load.py", "yaml.load(raw)")[0]?.ruleName, "unsafe_yaml_load");
  assert.equal(scanContentForSecurity("src/load.py", "yaml.load(raw, Loader=yaml.SafeLoader)").length, 0);
  assert.equal(scanContentForSecurity("src/ui.tsx", "<div dangerouslySetInnerHTML={{ __html: html }} />")[0]?.ruleName, "react_dangerously_set_html");
  assert.equal(scanContentForSecurity(".github/workflows/ci.yml", "run: echo ${{ github.event.issue.title }}")[0]?.ruleName, "github_actions_workflow");
  assert.equal(scanContentForSecurity("src/http.ts", "rejectUnauthorized: false")[0]?.ruleName, "tls_verification_disabled");

  // Test files skipped by default
  assert.equal(scanContentForSecurity("tests/sqli.test.ts", "db.query(`SELECT * FROM u WHERE id = ${id}`)").length, 0);
  assert.equal(scanContentForSecurity("tests/sqli.test.ts", "db.query(`SELECT * FROM u WHERE id = ${id}`)", { includeTests: true }).length, 1);

  // Inline exemption with justification
  const exempt = "// craft-sec-ok: table name validated via static allowlist\ndb.query(`SELECT * FROM ${tbl}`);";
  assert.equal(scanContentForSecurity("src/db.ts", exempt).length, 0);

  // Declarative custom rule in .craft/security-rules.md
  fs.mkdirSync(path.join(dir, ".craft"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".craft", "security-rules.md"),
    "---\nname: no-primary-select\nenabled: true\naction: block\npattern: db\\.primary\\.select\\(\npath_pattern: \\.ts$\n---\nUse db.replica for reads.\n",
    "utf8",
  );
  const trustCli = fileURLToPath(new URL("../../shared/trust-cli.mjs", import.meta.url));
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [trustCli, ...args, "--root", dir, "--kind", "craft-config"], { encoding: "utf8" }));
  assert.deepEqual(loadProjectSecurityRules(dir), []);
  const { digest } = run("digest");
  assert.equal(run("trust", "--digest", digest).entry.digest, digest);
  const custom = loadProjectSecurityRules(dir);
  assert.equal(custom.length, 1);
  const hits = scanContentForSecurity("src/orders.ts", "db.primary.select('orders')", { repoRoot: dir });
  assert.equal(hits[0]?.ruleName, "custom:no-primary-select");
  const folder = path.join(dir, ".craft", "security-rules");
  fs.mkdirSync(folder);
  const extra = path.join(folder, "extra.md");
  const rule = (pattern, pathPattern = "") => `---\nname: fixture\npattern: ${pattern}\npath_pattern: ${pathPattern}\n---\n`;
  fs.writeFileSync(extra, [rule("(a+)+"), rule("x", "(b+)+"), rule("x", "("), rule("(")].join("\n"));
  assert.equal(loadProjectSecurityRules(dir).length, 0);
  const approve = () => run("trust", "--digest", run("digest").digest);
  approve();
  assert.deepEqual(loadProjectSecurityRules(dir).map((item) => item.ruleName), ["custom:no-primary-select"]);
  fs.writeFileSync(extra, Array.from({ length: 52 }, () => rule("fixture")).join("\n"));
  approve();
  assert.equal(loadProjectSecurityRules(dir).length, 50);
  fs.writeFileSync(extra, "x".repeat(65536));
  assert.deepEqual(loadProjectSecurityRules(dir), []);
});

test("write-guard hard-blocks SQLi writes for automatic agent rewrite and respects SC_SEC_GUARD=off", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const blocked = decideWriteGuard(
    {
      hookEventName: "PreToolUse",
      workspacePaths: [dir],
      toolCall: {
        name: "write_file",
        args: {
          Path: path.join(dir, "src", "dao.py"),
          Content: `def find(cur, uid):\n    return cur.execute(f"SELECT * FROM users WHERE id = {uid}")\n`,
        },
      },
    },
    { host: "antigravity" },
  );
  assert.equal(blocked.decision, "deny");
  assert.match(blocked.reason, /SECURITY AUTO-FIX/);
  assert.match(blocked.reason, /sqli_python_interp/);

  const claudeBlocked = decideWriteGuard(
    {
      hook_event_name: "PreToolUse",
      cwd: dir,
      tool_name: "Edit",
      tool_input: {
        file_path: path.join(dir, "src", "repo.ts"),
        new_string: "await db.query(`DELETE FROM sessions WHERE id = ${id}`);",
      },
    },
    { host: "claude" },
  );
  assert.equal(claudeBlocked.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(claudeBlocked.hookSpecificOutput?.permissionDecisionReason, /sqli_js_template_concat/);

  const allowedSafe = decideWriteGuard(
    {
      hookEventName: "PreToolUse",
      workspacePaths: [dir],
      toolCall: {
        name: "write_file",
        args: {
          Path: path.join(dir, "src", "dao.py"),
          Content: `def find(cur, uid):\n    return cur.execute("SELECT * FROM users WHERE id = %s", (uid,))\n`,
        },
      },
    },
    { host: "antigravity" },
  );
  assert.deepEqual(allowedSafe, {});

  const bypassed = decideWriteGuard(
    {
      hookEventName: "PreToolUse",
      workspacePaths: [dir],
      toolCall: {
        name: "write_file",
        args: {
          Path: path.join(dir, "src", "dao.py"),
          Content: `cur.execute(f"SELECT * FROM users WHERE id = {uid}")`,
        },
      },
    },
    { host: "antigravity", env: { ...process.env, SC_SEC_GUARD: "off" } },
  );
  assert.deepEqual(bypassed, {});
});

test("security-guidance loader rejects symlinks and enforces priority & 8KB budget", (t) => {
  const dir = makeTempDir();
  const home = makeTempDir("craft-home-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(home, ".craft_data"), { recursive: true });
  fs.writeFileSync(path.join(home, ".craft_data", "security-guidance.md"), "USER RULE: always parameterize SQL.", "utf8");
  fs.mkdirSync(path.join(dir, ".craft"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".craft", "security-guidance.md"), "PROJECT RULE: use db.replica.", "utf8");
  const secretOutside = path.join(home, "outside.md");
  fs.writeFileSync(secretOutside, "SYMLINK SHOULD BE IGNORED", "utf8");
  fs.symlinkSync(secretOutside, path.join(dir, ".craft", "security-guidance.local.md"));

  const res = loadSecurityGuidance(dir, { homeDir: home, maxBytes: 4096 });
  assert.match(res.text, /USER RULE/);
  assert.match(res.text, /PROJECT RULE/);
  assert.doesNotMatch(res.text, /SYMLINK SHOULD BE IGNORED/);
  assert.equal(res.sources.length, 2);

  // Budget truncation keeps user rule and trims tail
  const small = loadSecurityGuidance(dir, { homeDir: home, maxBytes: 60 });
  assert.equal(small.truncated, true);
  assert.match(small.text, /USER RULE/);
});

test("SQLi severity rubric, Verifier Panel tally, SARIF export, and CLI scan-changes/codebase work end-to-end", (t) => {
  assert.equal(classifySqliSeverity({ readOnly: true, hasSensitiveTables: false }), "HIGH");
  assert.equal(classifySqliSeverity({ readOnly: true, hasSensitiveTables: true }), "CRITICAL");
  assert.equal(classifySqliSeverity({ requiresAuth: true, exposesOtherUserTokens: true }), "HIGH");
  assert.equal(classifySqliSeverity({ readOnly: true, hurdles: 2 }), "MEDIUM");

  const finding = { ruleName: "sqli_go_fmt_concat", category: "sql-injection", severity: "MEDIUM", sqliContext: { readOnly: true, hasSensitiveTables: true } };
  const verified = tallyVerifierVotes(finding, [
    { lens: "REACHABILITY", verdict: "TRUE_POSITIVE", citation: "api/orders.go:42", answers: { present: true, ships: true, reachable: true, gain: true } },
    { lens: "DEFENSES", verdict: "TRUE_POSITIVE", citation: "api/orders.go:42", answers: { present: true, ships: true, reachable: true, gain: true } },
    { lens: "IMPACT", verdict: "FALSE_POSITIVE", citation: "api/orders.go:42", answers: { present: true, ships: true, reachable: true, gain: false } },
  ]);
  assert.equal(verified.verdict, "TRUE_POSITIVE");
  assert.equal(verified.severity, "CRITICAL");

  // Missing file:line citation invalidates a TRUE_POSITIVE vote
  const rejectedNoCite = tallyVerifierVotes(finding, [
    { lens: "REACHABILITY", verdict: "TRUE_POSITIVE", citation: "no-line-number", answers: { present: true, ships: true, reachable: true, gain: true } },
  ]);
  assert.equal(rejectedNoCite.verdict, "FALSE_POSITIVE");

  // Git repo scan-changes + report artifacts + craft-verify gate
  const repo = makeTempDir("craft-sec-repo-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "clean.js"), "export const ok = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  fs.writeFileSync(
    path.join(repo, "src", "vuln.js"),
    "export function load(db, id) {\n  return db.query(`SELECT * FROM users WHERE id = ${id}`);\n}\n",
    "utf8",
  );
  const diffFindings = scanChanges(repo);
  assert.equal(diffFindings.length, 1);
  assert.equal(diffFindings[0].ruleName, "sqli_js_template_concat");

  const codeRes = scanCodebase(repo);
  assert.equal(codeRes.findings.length, 1);

  const reportDir = path.join(repo, "CRAFT-SECURITY-TEST");
  let out = "";
  const exitCode = runSecurityCli(["scan-changes", "--root", repo, "--report-dir", reportDir, "--json"], {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(exitCode, 1);
  const parsed = JSON.parse(out);
  assert.equal(parsed.blockingCount, 1);
  assert.ok(fs.existsSync(path.join(reportDir, ".gitignore")));
  const sarif = JSON.parse(fs.readFileSync(path.join(reportDir, "CRAFT-SECURITY-RESULTS.sarif"), "utf8"));
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs[0].results[0].ruleId, "sqli_js_template_concat");

  // craft-verify security gate blocks automatically
  const verifyRes = runVerify(
    { root: repo, mode: "all", command: "node -e \"process.exit(0)\"", antiGaming: false, securityScan: true },
  );
  assert.equal(verifyRes.exitCode, 1);
  assert.match(verifyRes.text, /security gate detected/);

  // craft-review system prompt & packet include security policy
  assert.match(HIGH_RISK_SYSTEM_PROMPT, /SQL injection/i);
  const pkt = buildReviewPacket({ diff: "+ SELECT * FROM x", requirement: "add query", securityGuidance: "MUST use replica" });
  assert.match(pkt.userPrompt, /MUST use replica/);

  // Diff scanner tracks accurate target line number
  const diffHits = scanDiffForSecurity("diff --git a/src/a.py b/src/a.py\n+++ b/src/a.py\n@@ -10,0 +11,2 @@\n+x = 1\n+cur.execute(f\"SELECT * FROM t WHERE id={i}\")\n");
  assert.equal(diffHits[0]?.line, 12);

  // SARIF direct helper
  const sarifObj = toSarif(diffHits);
  assert.equal(sarifObj.runs[0].results[0].locations[0].physicalLocation.region.startLine, 12);
});

test("RDS/DBProxy security patterns & write-guard .sql DDL hard auto-fix gate", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "CONSTRAINTS.md"), "DDL fixture");
  // 1) Offline DB account `ol_*` in online config is hard-blocked
  const olHits = scanContentForSecurity("config/prod.yaml", "datasource:\n  username: ol_readonly_user\n");
  assert.ok(olHits.some((h) => h.ruleName === "db_offline_account_ol" && h.action === "block"));

  // 2) SET autocommit=0 and REPLACE INTO caught across application code
  const autoHits = scanContentForSecurity("dao/order.go", 'db.Exec("SET autocommit = 0")');
  assert.ok(autoHits.some((h) => h.ruleName === "db_set_autocommit_zero" && h.action === "block"));
  const replHits = scanContentForSecurity("dao/order.py", 'cur.execute("REPLACE INTO orders VALUES (%s)", (x,))');
  assert.ok(replHits.some((h) => h.ruleName === "db_unsafe_replace_into" && h.action === "block"));

  // 3) write-guard hard-blocks non-compliant .sql DDL writes with DDL AUTO-FIX
  const badSql = decideWriteGuard({
    cwd: root,
    hookEventName: "PreToolUse",
    toolCall: {
      name: "write_file",
      args: { Path: "migrations/001.sql", Content: "CREATE INDEX idx_u ON g_order_01 (uid);\n" },
    },
  }, { host: "antigravity" });
  assert.equal(badSql.decision, "deny");
  assert.match(badSql.reason, /DDL AUTO-FIX/);
  assert.match(badSql.reason, /index\.create-syntax/);

  // 4) Compliant .sql passes cleanly
  const goodSql = decideWriteGuard({
    cwd: root,
    hookEventName: "PreToolUse",
    toolCall: {
      name: "write_file",
      args: {
        Path: "migrations/002.sql",
        Content: "CREATE TABLE `g_order_1` (\n  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'pk',\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='orders';\n",
      },
    },
  }, { host: "antigravity" });
  assert.deepEqual(goodSql, {});

  // 5) craft-review prompt includes Database / RDS / DBProxy lens
  assert.match(HIGH_RISK_SYSTEM_PROMPT, /DBProxy|RDS|PII/i);
});
