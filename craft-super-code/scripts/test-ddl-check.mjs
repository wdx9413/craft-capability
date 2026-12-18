#!/usr/bin/env node
/**
 * test-ddl-check.mjs — scripts/ddl-check.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在 fs.mkdtempSync(os.tmpdir()/sc-) 临时目录
 * 写入 SQL fixture（不污染源目录），覆盖：
 *   - 完全合规的 CREATE TABLE → exit 0
 *   - 每条 error 规则至少一个触发用例（坏表样本，断言命中对应 rule id）
 *   - warning（TIMESTAMP、联合索引名不含列名）：默认 exit 0，--strict → exit 1
 *   - ALTER TABLE ADD COLUMN 违规、FOREIGN KEY 违规、一表两条 DDL
 *   - --staged / --base / --range 选择器（临时 git 仓库，git -C root）
 *   - --json 单行可解析、无选择器 exit 2、--help exit 0、--all、0 个 SQL 文件
 * 每个用例结束清理临时目录。
 *
 * 用法：node --test scripts/test-ddl-check.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const script = path.join(root, 'scripts', 'ddl-check.mjs');

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeSql(dir, name, content) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function run(args, cwd = undefined) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
    cwd,
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout.trim() || 'null');
  } catch {
    // 交给断言：json 为 null 表示不是合法单行 JSON
  }
  return { code: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function runGit(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function hasGit() {
  const result = spawnSync('git', ['--version'], { encoding: 'utf8' });
  return result.status === 0;
}

function rules(result) {
  return new Set((result.json?.violations || []).map((v) => v.rule));
}

const GOOD_TABLE = goodTable('user_order');

function goodTable(table) {
  return `CREATE TABLE \`${table}\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`uid\` BIGINT UNSIGNED NOT NULL COMMENT '用户 ID',
  \`order_no\` VARCHAR(32) NOT NULL COMMENT '订单号',
  \`amount\` DECIMAL(10,2) NOT NULL DEFAULT 0 COMMENT '金额',
  \`definition_json\` JSON NULL COMMENT '定义',
  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uniq_order_no\` (\`order_no\`),
  KEY \`idx_uid_created_at\` (\`uid\`, \`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户订单';
`;
}

test('完全合规的 CREATE TABLE → exit 0，无违规', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'good.sql', GOOD_TABLE);
    const result = run(['--root', dir, '--files', 'good.sql', '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.ok, true);
    assert.deepEqual(result.json.files, ['good.sql']);
    assert.deepEqual(result.json.violations, []);
    const plain = run(['--root', dir, '--files', 'good.sql']);
    assert.equal(plain.code, 0);
    assert.match(plain.stdout, /PASS/);
  } finally {
    cleanup(dir);
  }
});

test('表级规则：engine / charset / comment / primary-key / name', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'bad-table.sql', `CREATE TABLE BadTable (
  id INT NOT NULL COMMENT '主键',
  name VARCHAR(32) NOT NULL COMMENT '名字',
  PRIMARY KEY (id)
) ENGINE=MyISAM DEFAULT CHARSET=utf8 COMMENT='坏表';

CREATE TABLE \`no_pk\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`name\` VARCHAR(32) NOT NULL COMMENT '名字',
  KEY \`idx_name\` (\`name\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='无主键';

CREATE TABLE \`composite_pk\` (
  \`a\` BIGINT UNSIGNED NOT NULL COMMENT 'a',
  \`b\` BIGINT UNSIGNED NOT NULL COMMENT 'b',
  PRIMARY KEY (\`a\`, \`b\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='复合主键';

CREATE TEMPORARY TABLE \`tmp_thing\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='临时表';
`);
    const result = run(['--root', dir, '--files', 'bad-table.sql', '--json']);
    assert.equal(result.code, 1, result.stderr);
    const byRule = (rule) => result.json.violations.filter((v) => v.rule === rule);
    assert.ok(byRule('table.name').some((v) => /BadTable/.test(v.message)), '表名大写应报 table.name');
    assert.ok(byRule('table.name').some((v) => /temp_/.test(v.message)), '临时表不以 temp_ 开头应报');
    assert.ok(byRule('table.engine').some((v) => /MyISAM/.test(v.message)), '非 InnoDB 应报');
    assert.ok(byRule('table.charset').some((v) => /utf8\b/.test(v.message)), 'utf8 应报');
    assert.ok(byRule('table.primary-key').some((v) => /缺少 PRIMARY KEY/.test(v.message)), '无主键应报');
    assert.ok(byRule('table.primary-key').some((v) => /复合主键/.test(v.message)), '复合主键应报');
    // 非自增 INT 单列主键不符合约定
    assert.ok(byRule('table.primary-key').some((v) => /主键列 id/.test(v.message)), '主键列类型不符合应报');
  } finally {
    cleanup(dir);
  }
});

test('缺少表级 COMMENT / ENGINE / CHARSET 各报一条', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'bare.sql', `CREATE TABLE \`bare_table\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  PRIMARY KEY (\`id\`)
);
`);
    const result = run(['--root', dir, '--files', 'bare.sql', '--json']);
    assert.equal(result.code, 1);
    assert.deepEqual(
      [...rules(result)].filter((r) => r.startsWith('table.')).sort(),
      ['table.charset', 'table.comment', 'table.engine'],
    );
  } finally {
    cleanup(dir);
  }
});

test('ENGINE InnoDB / CHARACTER SET utf8mb4 写法也应接受', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'alt-syntax.sql', `CREATE TABLE \`alt_table\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  PRIMARY KEY (\`id\`)
) ENGINE InnoDB CHARACTER SET utf8mb4 COMMENT '另一种写法';
`);
    const result = run(['--root', dir, '--files', 'alt-syntax.sql', '--json']);
    assert.equal(result.code, 0, JSON.stringify(result.json));
    assert.deepEqual(result.json.violations, []);
  } finally {
    cleanup(dir);
  }
});

test('列级规则：not-null / nullable-type / comment / name / convention.type', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'bad-columns.sql', `CREATE TABLE \`bad_columns\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`no_null\` VARCHAR(32) COMMENT '缺 NOT NULL',
  \`badName\` VARCHAR(32) NOT NULL COMMENT '大写列名',
  \`select\` INT NOT NULL COMMENT '保留字',
  \`payload\` JSON NOT NULL COMMENT 'JSON 写了 NOT NULL',
  \`payload2\` TEXT NULL DEFAULT '' COMMENT 'TEXT 带 DEFAULT',
  \`payload3\` LONGBLOB COMMENT 'BLOB 缺 NULL 和 COMMENT 之一',
  \`uid\` INT NOT NULL COMMENT 'uid 应为 BIGINT UNSIGNED',
  \`product_id\` BIGINT NOT NULL COMMENT 'product_id 应为 INT UNSIGNED',
  \`no_comment\` INT NOT NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='列级坏样本';
`);
    const result = run(['--root', dir, '--files', 'bad-columns.sql', '--json']);
    assert.equal(result.code, 1);
    const messages = result.json.violations.map((v) => `${v.rule}:${v.message}`).join('\n');
    assert.match(messages, /column\.not-null:列 no_null/);
    assert.match(messages, /column\.name:列名 badName/);
    assert.match(messages, /column\.name:列名 select 命中/);
    assert.match(messages, /column\.nullable-type:列 payload .*NOT NULL/);
    assert.match(messages, /column\.nullable-type:列 payload2 .*DEFAULT/);
    assert.match(messages, /column\.nullable-type:列 payload3 .*缺少显式 NULL/);
    assert.match(messages, /convention\.type:列 uid 必须为 BIGINT UNSIGNED/);
    assert.match(messages, /convention\.type:列 product_id 必须为 INT UNSIGNED/);
    assert.match(messages, /column\.comment:列 no_comment/);
  } finally {
    cleanup(dir);
  }
});

test('索引命名：普通索引 idx_、唯一索引 uniq_、未命名索引', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'bad-index.sql', `CREATE TABLE \`bad_index\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`uid\` BIGINT UNSIGNED NOT NULL COMMENT 'uid',
  \`name\` VARCHAR(32) NOT NULL COMMENT 'name',
  PRIMARY KEY (\`id\`),
  KEY \`wrong_name\` (\`uid\`),
  UNIQUE KEY \`idx_should_be_uniq\` (\`name\`),
  KEY (\`name\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='索引坏样本';
`);
    const result = run(['--root', dir, '--files', 'bad-index.sql', '--json']);
    assert.equal(result.code, 1);
    const indexViolations = result.json.violations.filter((v) => v.rule === 'index.name');
    assert.ok(indexViolations.some((v) => /wrong_name 必须以 idx_/.test(v.message)));
    assert.ok(indexViolations.some((v) => /idx_should_be_uniq 必须以 uniq_/.test(v.message)));
    assert.ok(indexViolations.some((v) => /索引必须命名/.test(v.message)));
  } finally {
    cleanup(dir);
  }
});

test('禁用对象：触发器/存储过程/函数/视图为 error，DROP TABLE 为 warning', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'objects.sql', `CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW SET @x = 1;
CREATE PROCEDURE p() BEGIN SELECT 1; END;
CREATE FUNCTION f() RETURNS INT RETURN 1;
CREATE OR REPLACE VIEW v AS SELECT 1;
DROP TABLE old_t;
`);
    const result = run(['--root', dir, '--files', 'objects.sql', '--json']);
    assert.equal(result.code, 1);
    const forbidden = result.json.violations.filter((v) => v.rule === 'object.forbidden');
    assert.equal(forbidden.filter((v) => v.severity === 'error').length, 4);
    assert.equal(forbidden.filter((v) => v.severity === 'warning').length, 1);
    // 仅 DROP TABLE 时默认通过，--strict 失败
    writeSql(dir, 'drop.sql', 'DROP TABLE old_t;\n');
    const warningOnly = run(['--root', dir, '--files', 'drop.sql', '--json']);
    assert.equal(warningOnly.code, 0);
    assert.equal(warningOnly.json.violations.length, 1);
    assert.equal(warningOnly.json.violations[0].severity, 'warning');
    assert.equal(run(['--root', dir, '--files', 'drop.sql', '--strict']).code, 1);
  } finally {
    cleanup(dir);
  }
});

test('warning：TIMESTAMP 与联合索引名不含列名；--strict 使 exit 1', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'warn.sql', `CREATE TABLE \`warn_table\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`uid\` BIGINT UNSIGNED NOT NULL COMMENT 'uid',
  \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (\`id\`),
  KEY \`idx_joined\` (\`uid\`, \`updated_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='warning 样本';
`);
    const normal = run(['--root', dir, '--files', 'warn.sql', '--json']);
    assert.equal(normal.code, 0, normal.stderr);
    assert.equal(normal.json.ok, true);
    const warnRules = normal.json.violations.map((v) => v.rule).sort();
    assert.deepEqual(warnRules, ['index.name', 'time.datetime']);
    assert.ok(normal.json.violations.every((v) => v.severity === 'warning'));
    const strict = run(['--root', dir, '--files', 'warn.sql', '--strict', '--json']);
    assert.equal(strict.code, 1);
    assert.equal(strict.json.ok, false);
  } finally {
    cleanup(dir);
  }
});

test('ALTER TABLE ADD COLUMN 同样跑列检查；FOREIGN KEY 报 table.foreign-key', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'alter.sql', `ALTER TABLE \`user_order\`
  ADD COLUMN \`uid\` INT NOT NULL,
  ADD COLUMN \`extra_json\` JSON NULL DEFAULT NULL COMMENT '额外数据',
  ADD COLUMN \`ok_col\` INT UNSIGNED NOT NULL COMMENT '合规列',
  ADD INDEX \`idx_uid\` (\`uid\`);
`);
    const result = run(['--root', dir, '--files', 'alter.sql', '--json']);
    assert.equal(result.code, 1);
    const messages = result.json.violations.map((v) => `${v.rule}:${v.message}`).join('\n');
    assert.match(messages, /convention\.type:列 uid 必须为 BIGINT UNSIGNED/);
    assert.match(messages, /column\.comment:列 uid/);
    assert.match(messages, /column\.nullable-type:列 extra_json .*DEFAULT/);
    assert.doesNotMatch(messages, /ok_col/);

    writeSql(dir, 'fk.sql', `ALTER TABLE \`user_order\`
  ADD CONSTRAINT \`fk_user\` FOREIGN KEY (\`uid\`) REFERENCES \`user\` (\`id\`);
`);
    const fk = run(['--root', dir, '--files', 'fk.sql', '--json']);
    assert.equal(fk.code, 1);
    assert.ok(fk.json.violations.some((v) => v.rule === 'table.foreign-key'));

    writeSql(dir, 'fk-create.sql', `CREATE TABLE \`has_fk\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`uid\` BIGINT UNSIGNED NOT NULL COMMENT 'uid',
  PRIMARY KEY (\`id\`),
  CONSTRAINT \`fk_u\` FOREIGN KEY (\`uid\`) REFERENCES \`user\` (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='外键样本';
`);
    const fkCreate = run(['--root', dir, '--files', 'fk-create.sql', '--json']);
    assert.equal(fkCreate.code, 1);
    assert.ok(fkCreate.json.violations.some((v) => v.rule === 'table.foreign-key'));
  } finally {
    cleanup(dir);
  }
});

test('一表两条 DDL → ddl.one-per-table（跨文件统计；注释里的内容不算）', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'one.sql', GOOD_TABLE);
    writeSql(dir, 'two.sql', `-- 注释里的 CREATE TABLE user_order (...) 不算
ALTER TABLE \`user_order\` ADD COLUMN \`note\` VARCHAR(64) NOT NULL DEFAULT '' COMMENT '备注';
`);
    const result = run(['--root', dir, '--files', 'one.sql,two.sql', '--json']);
    assert.equal(result.code, 1);
    const dup = result.json.violations.filter((v) => v.rule === 'ddl.one-per-table');
    assert.equal(dup.length, 1);
    assert.equal(dup[0].file, 'two.sql');
    // 只有一条时通过
    const single = run(['--root', dir, '--files', 'one.sql', '--json']);
    assert.equal(single.code, 0);
  } finally {
    cleanup(dir);
  }
});

test('选择器：--staged / --base / --range', (t) => {
  if (!hasGit()) {
    t.skip('git 不可用');
    return;
  }
  const dir = makeRoot();
  try {
    runGit(dir, ['init', '-q']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    runGit(dir, ['config', 'user.name', 'test']);
    writeSql(dir, 'committed.sql', GOOD_TABLE);
    writeSql(dir, 'notes.txt', 'not sql');
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-q', '-m', 'init']);
    const base = runGit(dir, ['rev-parse', 'HEAD']).trim();

    // --staged：暂存新增的 SQL
    writeSql(dir, 'staged.sql', GOOD_TABLE);
    runGit(dir, ['add', 'staged.sql']);
    const staged = run(['--root', dir, '--staged', '--json']);
    assert.equal(staged.code, 0, staged.stderr);
    assert.deepEqual(staged.json.files, ['staged.sql']);

    // --base：工作区相对 REF 的新增/修改（git diff 只报已跟踪文件，需先 add）
    writeSql(dir, 'working.sql', goodTable('working_table'));
    runGit(dir, ['add', 'working.sql']);
    const byBase = run(['--root', dir, '--base', base, '--json']);
    assert.equal(byBase.code, 0, byBase.stderr);
    assert.deepEqual([...byBase.json.files].sort(), ['staged.sql', 'working.sql']);

    // --range：A..B
    runGit(dir, ['reset', '-q', 'working.sql']);
    fs.rmSync(path.join(dir, 'working.sql'));
    runGit(dir, ['add', '-A']);
    runGit(dir, ['commit', '-q', '-m', 'second']);
    const head = runGit(dir, ['rev-parse', 'HEAD']).trim();
    const byRange = run(['--root', dir, '--range', `${base}..${head}`, '--json']);
    assert.equal(byRange.code, 0, byRange.stderr);
    assert.deepEqual(byRange.json.files, ['staged.sql']);

    // ref 不存在 → exit 2
    const badRef = run(['--root', dir, '--base', 'no-such-ref', '--json']);
    assert.equal(badRef.code, 2);
    assert.match(badRef.stderr, /git 命令失败/);
  } finally {
    cleanup(dir);
  }
});

test('非 git 仓库使用 --staged → exit 2', () => {
  const dir = makeRoot();
  try {
    // 临时目录位于系统临时区，不一定在 git 仓库内；显式确认再断言
    const probe = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
    if (probe.status === 0) return; // 所在父目录恰好是 git 仓库时跳过该断言
    const result = run(['--root', dir, '--staged']);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /git/);
  } finally {
    cleanup(dir);
  }
});

test('--all 递归扫描并跳过 .git/node_modules/.super-code；0 个 SQL 文件 → exit 0 空结果', () => {
  const dir = makeRoot();
  try {
    const empty = run(['--root', dir, '--all', '--json']);
    assert.equal(empty.code, 0);
    assert.deepEqual(empty.json, { ok: true, files: [], violations: [] });

    writeSql(dir, 'a/keep.sql', goodTable('keep_a'));
    writeSql(dir, 'node_modules/pkg/ignored.sql', goodTable('ignored_nm'));
    writeSql(dir, '.super-code/ignored.sql', goodTable('ignored_sc'));
    writeSql(dir, 'sub/deep/also.sql', goodTable('keep_b'));
    const result = run(['--root', dir, '--all', '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual([...result.json.files].sort(), ['a/keep.sql', 'sub/deep/also.sql']);
  } finally {
    cleanup(dir);
  }
});

test('--json 单行且可解析；无选择器 exit 2；--help exit 0；未知选项 exit 2', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'good.sql', GOOD_TABLE);
    const result = run(['--root', dir, '--files', 'good.sql', '--json']);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim().split('\n').length, 1, 'stdout 必须是单行 JSON');
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.violations));

    const noSelector = run(['--root', dir, '--json']);
    assert.equal(noSelector.code, 2);
    assert.match(noSelector.stderr, /选择器/);

    const help = run(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /ddl-check/);

    assert.equal(run(['--root', dir, '--files', 'good.sql', '--wat']).code, 2);
    assert.equal(run(['--files']).code, 2);
    assert.equal(run(['--root', path.join(dir, 'missing'), '--all']).code, 2);
    assert.equal(run(['--root', dir, '--files', 'missing.sql']).code, 2);
  } finally {
    cleanup(dir);
  }
});

test('空文件 / 无 DDL 的 SQL 文件不报错', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'empty.sql', '');
    writeSql(dir, 'dml-only.sql', `-- 只是注释
INSERT INTO t (a) VALUES (1);
SELECT * FROM t WHERE a = 'semi;colon';
`);
    const result = run(['--root', dir, '--files', 'empty.sql,dml-only.sql', '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.json.violations, []);
    assert.equal(result.json.files.length, 2);
  } finally {
    cleanup(dir);
  }
});

test('字符串里的 -- 与分号不当作注释/语句边界', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'strings.sql', `CREATE TABLE \`str_table\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键 -- 不是注释',
  \`note\` VARCHAR(64) NOT NULL DEFAULT 'a;b' COMMENT '含分号的默认值',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='字符串样本';
`);
    const result = run(['--root', dir, '--files', 'strings.sql', '--json']);
    assert.equal(result.code, 0, JSON.stringify(result.json));
    assert.deepEqual(result.json.violations, []);
  } finally {
    cleanup(dir);
  }
});

test('RDS / DBProxy / 数据链路新增硬规则：CREATE INDEX / SET autocommit=0 / REPLACE INTO / 无 WHERE DML / 分表命名 / PII 加密', () => {
  const dir = makeRoot();
  try {
    writeSql(dir, 'rds-dbproxy.sql', `CREATE INDEX idx_uid ON g_order_01 (uid);
SET autocommit = 0;
REPLACE INTO g_order_1 (id, uid) VALUES (1, 2);
DELETE FROM g_order_1;
UPDATE g_order_1 SET status = 1;
CREATE TABLE \`g_order_01\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`phone\` VARCHAR(32) NOT NULL DEFAULT '' COMMENT '用户手机号',
  \`phone_enc\` VARCHAR(128) NOT NULL DEFAULT '' COMMENT '加密存储手机号',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='补零分表';
CREATE TABLE \`g_order_1_2\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='多级分表';
CREATE TABLE \`g_order_1\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`id_card_hash\` VARCHAR(64) NOT NULL DEFAULT '' COMMENT '身份证哈希',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='合规分表';
`);
    const result = run(['--root', dir, '--files', 'rds-dbproxy.sql', '--json']);
    assert.equal(result.code, 1);
    const r = rules(result);
    assert.ok(r.has('index.create-syntax'), 'CREATE INDEX 必须拦截');
    assert.ok(r.has('dbproxy.autocommit'), 'SET autocommit=0 必须拦截');
    assert.ok(r.has('dml.replace-into'), 'REPLACE INTO 应告警');
    assert.ok(r.has('dml.missing-where'), '无 WHERE 的 DELETE/UPDATE 必须拦截');
    const shardingMsgs = result.json.violations.filter((v) => v.rule === 'table.sharding').map((v) => v.message);
    assert.equal(shardingMsgs.length, 2, `仅 g_order_01 与 g_order_1_2 应触发分表违规，g_order_1 合规: ${JSON.stringify(shardingMsgs)}`);
    const piiMsgs = result.json.violations.filter((v) => v.rule === 'column.pii-encryption').map((v) => v.message);
    assert.equal(piiMsgs.length, 1, `仅未加密 phone 应触发 PII 告警，phone_enc/id_card_hash 豁免: ${JSON.stringify(piiMsgs)}`);
  } finally {
    cleanup(dir);
  }
});
