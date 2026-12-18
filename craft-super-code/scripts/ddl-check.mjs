#!/usr/bin/env node
/**
 * ddl-check.mjs — MySQL DDL 规范扫描器（纯静态文本/语句分析，不连数据库）。
 *
 * 规则来自 ~/.agents/references/engineering-standards/sql.md 的
 * 「MySQL 设计、DDL 起草与评审」与 references/engineering-checks.md §6：
 * 一表一条 DDL、显式 NOT NULL（JSON/TEXT/BLOB 例外）、表与列 COMMENT、
 * InnoDB + utf8mb4、单列 BIGINT UNSIGNED 自增主键、小写下划线命名、
 * idx_/uniq_ 索引前缀、禁用物理外键/触发器/存储过程/函数/视图等。
 *
 * 用法：
 *   node scripts/ddl-check.mjs (--files a.sql[,b.sql] | --staged | --base REF | --range A..B | --all)
 *                              [--root DIR] [--strict] [--json] [--help]
 *
 * 选择器（至少给一个）：
 *   --files a.sql,b.sql  指定文件（可重复；相对 --root 解析）
 *   --staged             git diff --cached 的新增/修改 SQL
 *   --base REF           git diff REF 的新增/修改 SQL（工作区 vs REF）
 *   --range A..B         git diff A..B 的新增/修改 SQL
 *   --all                递归扫描 --root 下所有 *.sql（跳过 .git / node_modules / .super-code）
 *
 * 其它选项：
 *   --root DIR   项目根目录（默认：当前目录）
 *   --strict     warning 也视为失败（exit 1）
 *   --json       stdout 仅输出单行 JSON：{ok, files, violations:[{file,line,rule,severity,message}]}
 *   --help       显示帮助
 *
 * 退出码：0 = 通过（无 error；--strict 下也无 warning），
 *         1 = 有 error 级违规（--strict 时 warning 也算），
 *         2 = 用法/IO/git 错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseSimpleYaml } from 'craft-common-base/craft-config';

class UsageError extends Error {}
class IoError extends Error {}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.super-code']);

// 常见 MySQL 保留字（用于列名检查；不追求完整，覆盖高频词即可）。
const RESERVED_WORDS = new Set(
  (
    'select from where group order table index key primary unique foreign constraint default null not and or ' +
    'in is like join on using limit offset insert update delete create alter drop values into set as by having ' +
    'union distinct case when then else end exists between desc asc range rank rows row system window ' +
    'add all any column database describe grant revoke lock mode modify references rename replace schema ' +
    'share show signal start trigger truncate under user variable view with interval current_date ' +
    'current_time current_timestamp if elseif while repeat loop leave iterate call return declare cursor ' +
    'condition handler exit partition over recursive lateral read write keys match regexp rlike div mod ' +
    'unsigned zerofill integer int bigint smallint tinyint mediumint decimal numeric float double real ' +
    'char varchar binary varbinary blob text json date time timestamp datetime year enum bit boolean bool ' +
    'true false outer inner left right cross natural straight_join force ignore high_priority low_priority ' +
    'delayed quick explain analyze optimize repair check checksum load data infile outfile lines terminated ' +
    'enclosed escaped starting fields dumpfile soname sql_calc_found_rows sql_no_cache sql_cache ' +
    'sql_small_result sql_big_result sql_buffer_result deterministic reads modifies contains sql security ' +
    'definer invoker algorithm merge undefined temptable start transaction commit rollback savepoint ' +
    'release isolation level serializable repeatable read committed uncommitted consistent snapshot ' +
    'master_bind master_ssl_verify_server_cert offline online'
  ).split(/\s+/),
);

// 允许（且要求）显式 NULL、禁止 DEFAULT 的大字段类型。
const NULLABLE_TYPES = new Set([
  'json', 'tinytext', 'text', 'mediumtext', 'longtext',
  'tinyblob', 'blob', 'mediumblob', 'longblob',
]);

// 业务标识列的类型约定（来自 sql.md「项目约定」）。
const BIGINT_ID_NAMES = new Set(['cfrnid', 'uid', 'duid']);
const INT_ID_NAMES = new Set(['funds_channl_id', 'funds_source_id', 'product_id']);

function isRegularNonSymlink(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Load additive DDL overlay rules from `<repo>/.craft/ddl-rules.yaml` and
 * `<repo>/.craft/ddl-rules.local.yaml` (symlinks rejected; cannot weaken core rules).
 */
export function loadDdlRulesOverlay(root) {
  const extraReserved = new Set(RESERVED_WORDS);
  const extraBigint = new Set(BIGINT_ID_NAMES);
  const extraInt = new Set(INT_ID_NAMES);
  const extraPiiTerms = [];
  let tablePrefixRequired = null;
  const forbiddenPatterns = [];

  for (const name of ['ddl-rules.yaml', 'ddl-rules.local.yaml']) {
    const filePath = path.join(path.resolve(root), '.craft', name);
    if (!isRegularNonSymlink(filePath)) continue;
    let parsed;
    try {
      parsed = parseSimpleYaml(fs.readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (Array.isArray(parsed.extraReservedWords)) {
      for (const w of parsed.extraReservedWords) if (typeof w === 'string' && w.trim()) extraReserved.add(w.trim().toLowerCase());
    }
    if (Array.isArray(parsed.extraBigintIdNames)) {
      for (const w of parsed.extraBigintIdNames) if (typeof w === 'string' && w.trim()) extraBigint.add(w.trim().toLowerCase());
    }
    if (Array.isArray(parsed.extraIntIdNames)) {
      for (const w of parsed.extraIntIdNames) if (typeof w === 'string' && w.trim()) extraInt.add(w.trim().toLowerCase());
    }
    if (Array.isArray(parsed.extraPiiColumns)) {
      for (const w of parsed.extraPiiColumns) if (typeof w === 'string' && w.trim()) extraPiiTerms.push(w.trim());
    }
    if (typeof parsed.tablePrefixRequired === 'string' && parsed.tablePrefixRequired.trim()) {
      tablePrefixRequired = parsed.tablePrefixRequired.trim();
    }
    if (parsed.forbiddenPatterns && typeof parsed.forbiddenPatterns === 'object' && !Array.isArray(parsed.forbiddenPatterns)) {
      for (const [ruleKey, spec] of Object.entries(parsed.forbiddenPatterns)) {
        if (!spec || typeof spec !== 'object' || typeof spec.pattern !== 'string') continue;
        try {
          forbiddenPatterns.push({
            rule: `custom.${ruleKey}`,
            severity: spec.severity === 'warning' ? 'warning' : 'error',
            regex: new RegExp(spec.pattern, 'iu'),
            message: typeof spec.message === 'string' && spec.message.trim() ? spec.message.trim() : `命中自定义 DDL 规则 ${ruleKey}`,
          });
        } catch {
          // ignore invalid user regex
        }
      }
    }
  }

  let extraPiiRe = null;
  if (extraPiiTerms.length > 0) {
    const escaped = extraPiiTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
    extraPiiRe = new RegExp(`(?:^|_)(?:${escaped.join('|')})(?:$|_)`, 'iu');
  }
  let tablePrefixRe = null;
  if (tablePrefixRequired) {
    try {
      tablePrefixRe = tablePrefixRequired.startsWith('^')
        ? new RegExp(tablePrefixRequired, 'u')
        : new RegExp(`^${tablePrefixRequired.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u');
    } catch {
      tablePrefixRe = null;
    }
  }
  return { extraReserved, extraBigint, extraInt, extraPiiRe, tablePrefixRequired, tablePrefixRe, forbiddenPatterns };
}

const IDENT = '`(?:[^`]|``)+`|[A-Za-z0-9_$]+';
const TABLE_NAME_RE = new RegExp(`^(${IDENT})(?:\\s*\\.\\s*(${IDENT}))?`);
const ALTER_TABLE_RE = new RegExp(
  `^\\s*ALTER\\s+TABLE\\s+(?:ONLINE\\s+|OFFLINE\\s+|IGNORE\\s+)*(${IDENT})(?:\\s*\\.\\s*(${IDENT}))?`,
  'i',
);
const CREATE_TABLE_PREFIX_RE = /^\s*CREATE\s+(TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i;
const FORBIDDEN_CREATE_RE =
  /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:ALGORITHM\s*=\s*\w+|DEFINER\s*=\s*\S+|SQL\s+SECURITY\s+\w+)\s+)*(?:AGGREGATE\s+)?(TRIGGER|PROCEDURE|FUNCTION|VIEW|EVENT)\b/i;
const DROP_OBJECT_RE =
  /^\s*DROP\s+(?:TEMPORARY\s+)?(TABLE|VIEW|TRIGGER|PROCEDURE|FUNCTION|DATABASE|SCHEMA|EVENT)\b/i;
const ATTR_RE =
  /\b(NOT\s+NULL|NULL|DEFAULT|COMMENT|AUTO_INCREMENT|PRIMARY\s+KEY|UNIQUE|KEY|COLLATE|CHARACTER\s+SET|CHARSET|GENERATED|ON\s+UPDATE|REFERENCES|CHECK|INVISIBLE|VISIBLE|SRID|COLUMN_FORMAT|STORAGE)\b/i;
const DEFAULT_CLAUSE_RE =
  /\bDEFAULT\s+(?:\([^)]*\)|NULL\b|'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.)*"|[A-Za-z0-9_.+\-]+)/gi;

function log(message) {
  process.stderr.write(`[super-code ddl-check] ${message}\n`);
}

function usage() {
  return `ddl-check.mjs — MySQL DDL 规范扫描器（静态分析，不连数据库）

用法：
  node scripts/ddl-check.mjs (--files a.sql[,b.sql] | --staged | --base REF | --range A..B | --all)
                              [--root DIR] [--strict] [--json] [--help]

选择器（至少给一个）：
  --files a.sql,b.sql  指定文件（可重复；相对 --root 解析）
  --staged             检查暂存区新增/修改的 SQL（git diff --cached）
  --base REF           检查工作区相对 REF 的新增/修改 SQL
  --range A..B         检查 A..B 之间的新增/修改 SQL
  --all                递归扫描 --root 下所有 *.sql（跳过 .git / node_modules / .super-code）

其它选项：
  --root DIR   项目根目录（默认：当前目录）
  --strict     warning 也视为失败（exit 1）
  --json       仅输出单行 JSON：{ok, files, violations:[{file,line,rule,severity,message}]}
  --help       显示本帮助

规则 id（severity）：
  object.forbidden(error/warning)  禁用触发器、存储过程、函数、视图（DROP TABLE 为 warning）
  table.engine / table.charset / table.comment / table.primary-key / table.foreign-key / table.name
  column.not-null / column.nullable-type / column.comment / column.name
  index.name / convention.type / time.datetime(warning) / ddl.one-per-table

退出码：0 通过，1 有 error（--strict 时 warning 也算），2 用法/IO/git 错误。`;
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    files: [],
    staged: false,
    base: null,
    range: null,
    all: false,
    strict: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root 需要一个值');
        break;
      case '--files': {
        const value = argv[++i];
        if (!value) throw new UsageError('--files 需要一个值');
        for (const part of value.split(',')) {
          if (part.trim()) args.files.push(part.trim());
        }
        break;
      }
      case '--staged':
        args.staged = true;
        break;
      case '--base':
        args.base = argv[++i];
        if (!args.base) throw new UsageError('--base 需要一个 ref');
        break;
      case '--range': {
        const value = argv[++i];
        if (!value) throw new UsageError('--range 需要一个 A..B 范围');
        args.range = value;
        break;
      }
      case '--all':
        args.all = true;
        break;
      case '--strict':
        args.strict = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`未知选项: ${arg}`);
        throw new UsageError(`多余参数: ${arg}`);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// 文本预处理：去注释、切分语句
// ---------------------------------------------------------------------------

function countNewlines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') count += 1;
  return count;
}

/**
 * 去掉 -- 行注释、# 行注释、/* *\/ 块注释；字符串/反引号里的内容保持原样。
 * 注释字符替换为空格、保留换行，使行号与原文一致。
 */
function stripComments(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  let quote = null;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out.push(ch);
      if (ch === '\\' && quote !== '`') {
        if (i + 1 < n) {
          out.push(next);
          i += 2;
          continue;
        }
      } else if (ch === quote) {
        if (next === quote) {
          out.push(next);
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      // MySQL 约定：-- 后必须是空白或行尾才算注释。
      const after = text[i + 2];
      if (after === undefined || /\s/.test(after)) {
        while (i < n && text[i] !== '\n') {
          out.push(' ');
          i += 1;
        }
        continue;
      }
    }
    if (ch === '#') {
      while (i < n && text[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        out.push(text[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < n) {
        out.push(' ', ' ');
        i += 2;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function makeStatement(text, start, end) {
  const raw = text.slice(start, end);
  const first = raw.search(/\S/);
  if (first === -1) return null;
  const startLine = 1 + countNewlines(text.slice(0, start + first));
  return { text: raw, startLine };
}

/** 按顶层分号切分语句（引号/反引号/括号内的分号不切）。 */
function splitStatements(text) {
  const statements = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote !== '`') i += 1;
      else if (ch === quote) {
        if (text[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      const statement = makeStatement(text, start, i);
      if (statement) statements.push(statement);
      start = i + 1;
    }
  }
  const last = makeStatement(text, start, text.length);
  if (last) statements.push(last);
  return statements;
}

/** 从 openIndex 处的 '(' 找到匹配的 ')'；找不到返回 -1。 */
function findMatchingParen(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote !== '`') i += 1;
      else if (ch === quote) {
        if (text[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 按顶层逗号切分（记录每段的起始偏移，用于行号）。 */
function splitTopLevel(text) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote !== '`') i += 1;
      else if (ch === quote) {
        if (text[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push({ text: text.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), offset: start });
  return parts.filter((part) => part.text.trim());
}

function lineAt(statement, index) {
  const clamped = Math.max(0, Math.min(index, statement.text.length));
  return statement.startLine + countNewlines(statement.text.slice(0, clamped));
}

function unquoteIdent(value) {
  const s = String(value).trim();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) return s.slice(1, -1).replace(/``/g, '`');
  return s;
}

// ---------------------------------------------------------------------------
// 违规收集
// ---------------------------------------------------------------------------

function addViolation(ctx, file, line, rule, severity, message) {
  ctx.violations.push({
    file: displayPath(ctx.root, file),
    line: Math.max(1, Number(line) || 1),
    rule,
    severity,
    message,
  });
}

function displayPath(root, absPath) {
  const rel = path.relative(root, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return absPath.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// 规则检查
// ---------------------------------------------------------------------------

const PII_COLUMN_RE = /(?:^|_)(?:phone|mobile|tel|telephone|id_card|idcard|id_no|identity_no|passport|driver_license|work_card|badge_no|social_security|residence_permit|credit_no|bank_card|card_no|email)(?:$|_)/i;
const PII_SAFE_SUFFIX_RE = /(?:_enc|_encrypted|_cipher|_hash|_mask|_digest|_hmac)$/i;
const PII_SAFE_COMMENT_RE = /加密|密文|脱敏|哈希|hash|cipher|encrypt|mask|公司邮箱|corp/i;
const CREATE_INDEX_RE = /^\s*CREATE\s+(?:(?:UNIQUE|FULLTEXT|SPATIAL)\s+)?INDEX\b/i;
const SET_AUTOCOMMIT_ZERO_RE = /^\s*SET\s+(?:(?:SESSION|GLOBAL|@@)\s*)?autocommit\s*=\s*(?:0|OFF|FALSE)\b/i;
const REPLACE_INTO_RE = /^\s*REPLACE\s+(?:LOW_PRIORITY\s+|DELAYED\s+)?INTO\b/i;
const DELETE_OR_UPDATE_RE = /^\s*(DELETE\s+FROM|UPDATE)\b/i;

function checkForbiddenObject(statement, file, ctx) {
  const create = statement.text.match(FORBIDDEN_CREATE_RE);
  if (create) {
    addViolation(
      ctx, file, statement.startLine, 'object.forbidden', 'error',
      `禁用的数据库对象：CREATE ${create[1].toUpperCase()}（禁用触发器、存储过程、函数、视图、事件）`,
    );
  }
  if (CREATE_INDEX_RE.test(statement.text)) {
    addViolation(
      ctx, file, statement.startLine, 'index.create-syntax', 'error',
      'DDL 工单不支持 CREATE INDEX 语法，请改用 ALTER TABLE <表名> ADD [UNIQUE] INDEX <索引名> (...)',
    );
  }
  if (SET_AUTOCOMMIT_ZERO_RE.test(statement.text)) {
    addViolation(
      ctx, file, statement.startLine, 'dbproxy.autocommit', 'error',
      'DBProxy 规范禁止使用 SET autocommit=0 开启事务，请改用 START TRANSACTION / BEGIN 与 COMMIT / ROLLBACK',
    );
  }
  if (REPLACE_INTO_RE.test(statement.text)) {
    addViolation(
      ctx, file, statement.startLine, 'dml.replace-into', 'warning',
      'REPLACE INTO 锁粒度大且易引发死锁/主从延迟，请改用 INSERT / UPDATE 或 INSERT ... ON DUPLICATE KEY UPDATE',
    );
  }
  const dmlMatch = statement.text.match(DELETE_OR_UPDATE_RE);
  if (dmlMatch && !/\bWHERE\b/i.test(stripStringLiterals(statement.text))) {
    addViolation(
      ctx, file, statement.startLine, 'dml.missing-where', 'error',
      `${dmlMatch[1].toUpperCase()} 必须携带明确的 WHERE 条件`,
    );
  }
  const drop = statement.text.match(DROP_OBJECT_RE);
  if (drop) {
    const kind = drop[1].toUpperCase();
    const severity = kind === 'TABLE' ? 'warning' : 'error';
    addViolation(
      ctx, file, statement.startLine, 'object.forbidden', severity,
      kind === 'TABLE'
        ? 'DROP TABLE 属于破坏性操作，评审时须确认备份与回滚路径'
        : `禁用的数据库对象：DROP ${kind}`,
    );
  }
  if (ctx.custom?.forbiddenPatterns?.length) {
    for (const rule of ctx.custom.forbiddenPatterns) {
      if (rule.regex.test(statement.text)) {
        addViolation(ctx, file, statement.startLine, rule.rule, rule.severity, rule.message);
      }
    }
  }
}

/**
 * 把字符串字面量内容替换为空格（保留长度与换行、保留反引号标识符），
 * 用于关键字判断：COMMENT '缺 NOT NULL' 不能把 NOT NULL 当成列属性。
 */
function stripStringLiterals(text) {
  const out = [];
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote !== '`') {
        out.push(' ', ' ');
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (text[i + 1] === quote) {
          out.push(' ', ' ');
          i += 1;
          continue;
        }
        quote = null;
      }
      out.push(ch === '\n' ? '\n' : ' ');
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out.push(' ');
      continue;
    }
    out.push(ch);
  }
  return out.join('');
}

function parseColumn(itemText) {
  const m = itemText.match(/^\s*(`(?:[^`]|``)+`|[A-Za-z0-9_$]+)\s+([\s\S]*)$/);
  if (!m) return null;
  const name = unquoteIdent(m[1]);
  const rest = m[2];
  // 在去掉字符串内容的等长文本上定位属性起点，避免 enum('null') 之类误判。
  const attrMatch = stripStringLiterals(rest).match(ATTR_RE);
  const typeText = (attrMatch ? rest.slice(0, attrMatch.index) : rest).trim().replace(/\s+/g, ' ');
  const attrs = attrMatch ? rest.slice(attrMatch.index) : '';
  const attrText = attrMatch ? stripStringLiterals(attrs) : '';
  // 剔除 DEFAULT 子句后判断是否显式 NULL（DEFAULT NULL 不算显式 NULL 列约束）。
  const attrNoDefault = attrText.replace(DEFAULT_CLAUSE_RE, '');
  const baseType = (typeText.match(/^[A-Za-z]+/) || [''])[0].toLowerCase();
  return {
    name,
    typeText,
    baseType,
    attrs,
    attrText,
    attrNoDefault,
    hasUnsigned: /\bunsigned\b/i.test(typeText),
  };
}

function checkColumn(col, line, file, ctx, options = {}) {
  const { name, typeText, baseType, attrs, attrText, attrNoDefault, hasUnsigned } = col;
  const includeTimeWarning = options.includeTimeWarning !== false;
  const hasNotNull = /\bNOT\s+NULL\b/i.test(attrText);
  const hasExplicitNull = !hasNotNull && /\bNULL\b/i.test(attrNoDefault);
  const hasDefault = /\bDEFAULT\b/i.test(attrText);
  // COMMENT 后面跟的是字符串字面量，须在原文上判断。
  const hasComment = /\bCOMMENT\s*=?\s*['"]/i.test(attrs);

  if (NULLABLE_TYPES.has(baseType)) {
    const problems = [];
    if (hasNotNull) problems.push('写了 NOT NULL');
    if (hasDefault) problems.push('写了 DEFAULT');
    if (!hasExplicitNull) problems.push('缺少显式 NULL');
    if (problems.length > 0) {
      addViolation(
        ctx, file, line, 'column.nullable-type', 'error',
        `列 ${name} 为 ${baseType.toUpperCase()} 类型，必须显式 NULL 且不得有 DEFAULT（${problems.join('、')}）`,
      );
    }
  } else if (!hasNotNull && !hasExplicitNull) {
    addViolation(ctx, file, line, 'column.not-null', 'error', `列 ${name} 必须显式声明 NOT NULL`);
  }

  if (!hasComment) {
    addViolation(ctx, file, line, 'column.comment', 'error', `列 ${name} 缺少 COMMENT 说明业务含义`);
  }

  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    addViolation(
      ctx, file, line, 'column.name', 'error',
      `列名 ${name} 必须为小写下划线（^[a-z][a-z0-9_]*$）`,
    );
  }
  const reservedWords = ctx.custom?.extraReserved ?? RESERVED_WORDS;
  const bigintIds = ctx.custom?.extraBigint ?? BIGINT_ID_NAMES;
  const intIds = ctx.custom?.extraInt ?? INT_ID_NAMES;

  if (reservedWords.has(name.toLowerCase())) {
    addViolation(ctx, file, line, 'column.name', 'error', `列名 ${name} 命中 MySQL 保留字`);
  }

  if (bigintIds.has(name.toLowerCase()) && (baseType !== 'bigint' || !hasUnsigned)) {
    addViolation(
      ctx, file, line, 'convention.type', 'error',
      `列 ${name} 必须为 BIGINT UNSIGNED，实际为 ${typeText || '(缺少类型)'}`,
    );
  }
  if (intIds.has(name.toLowerCase()) && (!['int', 'integer'].includes(baseType) || !hasUnsigned)) {
    addViolation(
      ctx, file, line, 'convention.type', 'error',
      `列 ${name} 必须为 INT UNSIGNED，实际为 ${typeText || '(缺少类型)'}`,
    );
  }

  if (includeTimeWarning && baseType === 'timestamp') {
    addViolation(
      ctx, file, line, 'time.datetime', 'warning',
      `列 ${name} 使用 TIMESTAMP（上限 2038-01-19），时间列优先用 DATETIME`,
    );
  }

  const isPiiCol = PII_COLUMN_RE.test(name) || Boolean(ctx.custom?.extraPiiRe?.test(name));
  if (
    isPiiCol
    && !PII_SAFE_SUFFIX_RE.test(name)
    && !PII_SAFE_COMMENT_RE.test(attrs)
  ) {
    addViolation(
      ctx, file, line, 'column.pii-encryption', 'warning',
      `列 ${name} 疑似敏感 PII 个人身份信息，按数据安全规范新建表须字段级加密存储（若已加密请在列名加 _enc/_cipher 或在 COMMENT 写明加密方式）`,
    );
  }
}

function extractIndexColumns(text) {
  const open = text.indexOf('(');
  if (open === -1) return [];
  const close = findMatchingParen(text, open);
  if (close === -1) return [];
  return splitTopLevel(text.slice(open + 1, close))
    .map((part) => {
      const m = part.text.trim().match(/^`?([A-Za-z0-9_$]+)`?\s*(?:\(\s*\d+\s*\))?(?:\s+(?:ASC|DESC))?$/i);
      return m ? m[1] : null;
    })
    .filter(Boolean);
}

function parseIndex(itemText) {
  const m = itemText.match(
    /^\s*(?:(UNIQUE|FULLTEXT|SPATIAL)\s+)?(?:KEY|INDEX)?\s*(?:USING\s+[A-Za-z]+\s*)?((?!USING\b)(?:`(?:[^`]|``)+`|[A-Za-z0-9_$]+))?\s*(?:USING\s+[A-Za-z]+\s*)?\(/i,
  );
  if (!m) return null;
  const kind = m[1] ? m[1].toUpperCase() : 'KEY';
  const name = m[2] ? unquoteIdent(m[2]) : null;
  const columns = extractIndexColumns(itemText.slice(m.index + m[0].length - 1));
  return { kind, name, columns };
}

function nameContainsColumns(name, columns) {
  const lower = name.toLowerCase();
  let pos = 0;
  for (const column of columns) {
    const idx = lower.indexOf(column.toLowerCase(), pos);
    if (idx === -1) return false;
    pos = idx + column.length;
  }
  return true;
}

function checkIndex(itemText, line, file, ctx) {
  const index = parseIndex(itemText);
  if (!index) return;
  const { kind, name, columns } = index;
  if (!name) {
    addViolation(ctx, file, line, 'index.name', 'error', '索引必须命名');
    return;
  }
  if (kind === 'UNIQUE' && !/^uniq_/.test(name)) {
    addViolation(ctx, file, line, 'index.name', 'error', `唯一索引 ${name} 必须以 uniq_ 开头`);
  } else if (kind === 'KEY' && !/^idx_/.test(name)) {
    addViolation(ctx, file, line, 'index.name', 'error', `普通索引 ${name} 必须以 idx_ 开头`);
  }
  if (columns.length >= 2 && kind !== 'FULLTEXT' && kind !== 'SPATIAL' && !nameContainsColumns(name, columns)) {
    addViolation(
      ctx, file, line, 'index.name', 'warning',
      `联合索引 ${name} 的名称应包含各列名（按列顺序）：${columns.join(', ')}`,
    );
  }
}

function checkTableOptions(statement, file, ctx, tableName, tail, tailOffset) {
  const line = lineAt(statement, tailOffset);
  // 表选项里的关键字同样不能来自 COMMENT '...' 字符串。
  const code = stripStringLiterals(tail);

  if (!/\bENGINE\s*=?\s*InnoDB\b/i.test(code)) {
    const actual = (code.match(/\bENGINE\s*=?\s*([A-Za-z0-9_]+)/i) || [])[1];
    addViolation(
      ctx, file, line, 'table.engine', 'error',
      actual
        ? `CREATE TABLE ${tableName} 必须使用 ENGINE=InnoDB，实际为 ${actual}`
        : `CREATE TABLE ${tableName} 缺少 ENGINE=InnoDB`,
    );
  }

  const charsetMatches = [
    ...code.matchAll(/\b(?:DEFAULT\s+)?(?:CHARSET|CHARACTER\s+SET)\s*=?\s*([A-Za-z0-9_]+)/gi),
  ];
  if (charsetMatches.length === 0) {
    addViolation(ctx, file, line, 'table.charset', 'error', `CREATE TABLE ${tableName} 缺少 DEFAULT CHARSET=utf8mb4`);
  } else {
    const bad = charsetMatches.map((m) => m[1]).find((value) => value.toLowerCase() !== 'utf8mb4');
    if (bad) {
      addViolation(
        ctx, file, line, 'table.charset', 'error',
        `CREATE TABLE ${tableName} 字符集必须为 utf8mb4，实际为 ${bad}`,
      );
    }
  }

  if (!/\bCOMMENT\s*=?\s*['"]/i.test(tail)) {
    addViolation(ctx, file, line, 'table.comment', 'error', `CREATE TABLE ${tableName} 缺少表级 COMMENT`);
  }
}

function checkPrimaryKey(pkSeen, pkColumns, columns, statement, file, ctx) {
  const expected = '单列 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT';
  if (!pkSeen || pkColumns.length === 0) {
    addViolation(
      ctx, file, statement.startLine, 'table.primary-key', 'error',
      `CREATE TABLE 缺少 PRIMARY KEY（新表主键约定：${expected}）`,
    );
    return;
  }
  const unique = [...new Set(pkColumns)];
  if (unique.length !== pkColumns.length) {
    addViolation(
      ctx, file, statement.startLine, 'table.primary-key', 'error',
      'PRIMARY KEY 重复定义（同一列既写了列级又写了表级主键）',
    );
    return;
  }
  if (unique.length > 1) {
    addViolation(
      ctx, file, statement.startLine, 'table.primary-key', 'error',
      `复合主键（${unique.join(', ')}）不符合新表主键约定：${expected}`,
    );
    return;
  }
  const name = unique[0];
  const column = columns.find((col) => col.name === name);
  if (!column) {
    addViolation(
      ctx, file, statement.startLine, 'table.primary-key', 'error',
      `主键列 ${name} 未找到列定义，无法确认 ${expected}`,
    );
    return;
  }
  const problems = [];
  if (column.baseType !== 'bigint') problems.push(`类型应为 BIGINT（实际 ${column.typeText || '未知'}）`);
  if (!column.hasUnsigned) problems.push('缺少 UNSIGNED');
  if (!/\bNOT\s+NULL\b/i.test(column.attrText)) problems.push('缺少 NOT NULL');
  if (!/\bAUTO_INCREMENT\b/i.test(column.attrText)) problems.push('缺少 AUTO_INCREMENT');
  if (problems.length > 0) {
    addViolation(
      ctx, file, statement.startLine, 'table.primary-key', 'error',
      `主键列 ${name} 必须为 ${expected}（${problems.join('；')}）`,
    );
  }
}

function checkCreateTable(statement, file, ctx) {
  const text = statement.text;
  const prefix = text.match(CREATE_TABLE_PREFIX_RE);
  if (!prefix) return;
  const temporary = Boolean(prefix[1]);
  const rest = text.slice(prefix[0].length);
  const nameMatch = rest.match(TABLE_NAME_RE);
  if (!nameMatch) return;
  const tableName = unquoteIdent(nameMatch[2] || nameMatch[1]);

  if (!/^[a-z][a-z0-9_]*$/.test(tableName)) {
    addViolation(
      ctx, file, statement.startLine, 'table.name', 'error',
      `表名 ${tableName} 必须为小写下划线（^[a-z][a-z0-9_]*$）`,
    );
  }
  if (temporary && !/^temp_/.test(tableName)) {
    addViolation(
      ctx, file, statement.startLine, 'table.name', 'error',
      `临时表 ${tableName} 必须以 temp_ 开头`,
    );
  }
  if (!temporary && ctx.custom?.tablePrefixRe && !ctx.custom.tablePrefixRe.test(tableName)) {
    addViolation(
      ctx, file, statement.startLine, 'table.prefix-custom', 'error',
      `表名 ${tableName} 不符合项目自定义表前缀规范（${ctx.custom.tablePrefixRequired}）`,
    );
  }
  if (/_\d+_\d+$/.test(tableName)) {
    addViolation(
      ctx, file, statement.startLine, 'table.sharding', 'error',
      `表名 ${tableName} 属于多级分表格式（表名_xx_xx），数据链路规范禁止多级分表`,
    );
  } else if (/_0\d+$/.test(tableName)) {
    addViolation(
      ctx, file, statement.startLine, 'table.sharding', 'error',
      `分表 ${tableName} 序号禁止前导补零，请使用自然数命名（如 _1 而非 _01）`,
    );
  }

  ctx.ddlRecords.push({ table: tableName.toLowerCase(), file, line: statement.startLine });

  const afterName = prefix[0].length + nameMatch[0].length;
  const open = text.indexOf('(', afterName);
  if (open === -1) return;
  const close = findMatchingParen(text, open);
  if (close === -1) return;

  const body = text.slice(open + 1, close);
  const tail = text.slice(close + 1);
  checkTableOptions(statement, file, ctx, tableName, tail, close + 1);

  const columns = [];
  const pkColumns = [];
  let pkSeen = false;

  for (const item of splitTopLevel(body)) {
    const line = lineAt(statement, open + 1 + item.offset);
    const itemText = item.text;
    const head = itemText.trim().toUpperCase();

    if (/^PRIMARY\s+KEY\b/.test(head)) {
      pkSeen = true;
      pkColumns.push(...extractIndexColumns(itemText));
      continue;
    }
    if (/^UNIQUE\b/.test(head)) {
      checkIndex(itemText, line, file, ctx);
      continue;
    }
    if (/^(FULLTEXT|SPATIAL)\b/.test(head)) {
      checkIndex(itemText, line, file, ctx);
      continue;
    }
    if (/^(KEY|INDEX)\b/.test(head)) {
      checkIndex(itemText, line, file, ctx);
      continue;
    }
    if (/^CONSTRAINT\b/.test(head)) {
      if (/\bFOREIGN\s+KEY\b|\bREFERENCES\b/i.test(itemText)) {
        addViolation(
          ctx, file, line, 'table.foreign-key', 'error',
          '禁用物理外键：请去掉 FOREIGN KEY/REFERENCES，由应用维护引用完整性',
        );
      } else if (/\bPRIMARY\s+KEY\b/i.test(itemText)) {
        pkSeen = true;
        pkColumns.push(...extractIndexColumns(itemText));
      }
      continue;
    }
    if (/^FOREIGN\s+KEY\b/.test(head) || /^REFERENCES\b/.test(head)) {
      addViolation(
        ctx, file, line, 'table.foreign-key', 'error',
        '禁用物理外键：请去掉 FOREIGN KEY/REFERENCES，由应用维护引用完整性',
      );
      continue;
    }
    if (/^(CHECK|EXCLUDE|LIKE)\b/.test(head)) continue;

    const column = parseColumn(itemText);
    if (!column) continue;
    columns.push(column);
    checkColumn(column, line, file, ctx, { includeTimeWarning: true });
    if (/\bPRIMARY\s+KEY\b/i.test(column.attrText)) {
      pkSeen = true;
      pkColumns.push(column.name);
    }
    if (/\bREFERENCES\b/i.test(column.attrText)) {
      addViolation(
        ctx, file, line, 'table.foreign-key', 'error',
        `列 ${column.name} 使用了 REFERENCES，禁用物理外键`,
      );
    }
  }

  checkPrimaryKey(pkSeen, pkColumns, columns, statement, file, ctx);
}

function checkAlterTable(statement, file, ctx) {
  const text = statement.text;
  const m = text.match(ALTER_TABLE_RE);
  if (!m) return;
  const tableName = unquoteIdent(m[2] || m[1]);
  ctx.ddlRecords.push({ table: tableName.toLowerCase(), file, line: statement.startLine });

  if (/\bREFERENCES\b/i.test(text) || /\bADD\b[\s\S]*?\bFOREIGN\s+KEY\b/i.test(text)) {
    addViolation(
      ctx, file, statement.startLine, 'table.foreign-key', 'error',
      '禁用物理外键：ALTER TABLE 不得新增 FOREIGN KEY/REFERENCES',
    );
  }

  const restStart = m[0].length;
  const rest = text.slice(restStart);
  for (const item of splitTopLevel(rest)) {
    const addMatch = item.text.match(/^\s*ADD\s+([\s\S]*)$/i);
    if (!addMatch) continue;
    let inner = addMatch[1].trim();
    if (/^COLUMN\b/i.test(inner)) {
      inner = inner.replace(/^COLUMN\b\s*/i, '');
    } else if (/^(CONSTRAINT|FOREIGN|PRIMARY|UNIQUE|KEY|INDEX|FULLTEXT|SPATIAL|CHECK|PARTITION)\b/i.test(inner)) {
      continue;
    }
    const column = parseColumn(inner);
    if (!column) continue;
    const line = lineAt(statement, restStart + item.offset);
    checkColumn(column, line, file, ctx, { includeTimeWarning: false });
  }
}

function checkStatement(statement, file, ctx) {
  checkForbiddenObject(statement, file, ctx);
  if (/^\s*CREATE\s+(TEMPORARY\s+)?TABLE\b/i.test(statement.text)) {
    checkCreateTable(statement, file, ctx);
  } else if (/^\s*ALTER\s+TABLE\b/i.test(statement.text)) {
    checkAlterTable(statement, file, ctx);
  }
}

/** 一表一条 DDL：同一批文件里同一张表只允许一条 CREATE/ALTER TABLE。 */
function checkOnePerTable(ctx) {
  const groups = new Map();
  for (const record of ctx.ddlRecords) {
    if (!groups.has(record.table)) groups.set(record.table, []);
    groups.get(record.table).push(record);
  }
  for (const [table, records] of groups) {
    if (records.length <= 1) continue;
    const first = records[0];
    for (const record of records.slice(1)) {
      addViolation(
        ctx, record.file, record.line, 'ddl.one-per-table', 'error',
        `表 ${table} 共有 ${records.length} 条 DDL（首个位于 ${displayPath(ctx.root, first.file)}:${first.line}）；同一交付阶段每张表只允许一条 CREATE/ALTER TABLE`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 文件选择
// ---------------------------------------------------------------------------

function walkSqlFiles(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSqlFiles(full, out);
    else if (entry.isFile() && /\.sql$/i.test(entry.name)) out.push(full);
  }
}

function gitSqlFiles(root, diffArgs) {
  const result = spawnSync('git', ['-C', root, 'diff', '--relative', '--name-only', '--diff-filter=AM', ...diffArgs, '--', '*.sql'], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new IoError(`git 执行失败：${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(0, 3).join(' | ');
    throw new IoError(
      `git 命令失败（非 git 仓库或 ref 不存在？）：git -C ${root} diff ${diffArgs.join(' ')}${detail ? ` — ${detail}` : ''}`,
    );
  }
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function collectSelectedFiles(args, root) {
  const selected = [];
  const seen = new Set();
  const push = (absPath) => {
    const resolved = path.resolve(absPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    selected.push(resolved);
  };

  for (const given of args.files) {
    const absPath = path.resolve(root, given);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      throw new IoError(`SQL 文件不存在或不是文件：${absPath}`);
    }
    push(absPath);
  }

  const gitSelections = [];
  if (args.staged) gitSelections.push(['--cached']);
  if (args.base) gitSelections.push([args.base]);
  if (args.range) gitSelections.push([args.range]);
  for (const diffArgs of gitSelections) {
    for (const relPath of gitSqlFiles(root, diffArgs)) {
      const absPath = path.resolve(root, relPath);
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) push(absPath);
      else log(`跳过不存在的 SQL 文件（可能已被删除）：${relPath}`);
    }
  }

  if (args.all) {
    const all = [];
    walkSqlFiles(root, all);
    for (const absPath of all) push(absPath);
  }

  return selected;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function runCheck(args) {
  const hasSelector = args.files.length > 0 || args.staged || args.base || args.range || args.all;
  if (!hasSelector) {
    throw new UsageError('至少需要一个选择器：--files / --staged / --base / --range / --all');
  }

  const root = path.resolve(args.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new IoError(`项目根目录不存在或不是目录：${root}`);
  }

  const files = collectSelectedFiles(args, root);
  const ctx = { root, violations: [], ddlRecords: [], custom: loadDdlRulesOverlay(root) };

  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new IoError(`无法读取 SQL 文件 ${file}：${err && err.message ? err.message : err}`);
    }
    const clean = stripComments(text.replace(/^﻿/, ''));
    for (const statement of splitStatements(clean)) {
      checkStatement(statement, file, ctx);
    }
  }

  checkOnePerTable(ctx);

  const violations = ctx.violations
    .slice()
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule) || a.message.localeCompare(b.message));
  const errors = violations.filter((v) => v.severity === 'error').length;
  const warnings = violations.filter((v) => v.severity === 'warning').length;
  const failed = errors > 0 || (args.strict && warnings > 0);
  const report = { ok: !failed, files: files.map((file) => displayPath(root, file)), violations };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    console.log(`ddl-check: ${report.files.length} 个 SQL 文件`);
    for (const v of violations) {
      console.log(`  ${v.file}:${v.line} [${v.severity}] ${v.rule} — ${v.message}`);
    }
    console.log(`结论: ${failed ? 'FAIL' : 'PASS'}（${errors} error, ${warnings} warning${args.strict ? '；--strict 已启用' : ''}）`);
  }

  return failed ? 1 : 0;
}

function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      log(`${err.message}\n`);
      log(usage());
      return 2;
    }
    throw err;
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  try {
    return runCheck(args);
  } catch (err) {
    if (err instanceof UsageError || err instanceof IoError) {
      log(err.message);
      if (err instanceof UsageError) log(usage());
      return 2;
    }
    throw err;
  }
}

/** Pure in-memory SQL DDL scanner for write-guard / programmatic callers. */
export function scanSqlTextForDdl(text, filePath = 'inline.sql', root = process.cwd()) {
  const resolvedRoot = path.resolve(root);
  const absFile = path.isAbsolute(filePath) ? filePath : path.resolve(resolvedRoot, filePath);
  const ctx = { root: resolvedRoot, violations: [], ddlRecords: [], custom: loadDdlRulesOverlay(resolvedRoot) };
  const clean = stripComments(String(text || '').replace(/^\uFEFF/, ''));
  for (const statement of splitStatements(clean)) {
    checkStatement(statement, absFile, ctx);
  }
  checkOnePerTable(ctx);
  const violations = ctx.violations
    .slice()
    .sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  const errors = violations.filter((v) => v.severity === 'error').length;
  const warnings = violations.filter((v) => v.severity === 'warning').length;
  return { ok: errors === 0, errors, warnings, violations };
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && (path.basename(process.argv[1]) === 'ddl-check.mjs' || path.basename(process.argv[1]) === 'craft-ddl-check.mjs');
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (err) {
    log(`意外错误：${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
  }
}
