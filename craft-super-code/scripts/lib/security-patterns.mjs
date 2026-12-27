/**
 * security-patterns.mjs — Deterministic multi-language security & SQL-injection
 * pattern engine, org security-guidance loader, SARIF exporter, and Verifier Panel
 * vote tally for Craft Super Code.
 *
 * Pure zero-dependency implementation (node:* built-ins only).
 * Inspired by Claude `security-guidance` (Layer 1/2 rules & org policies) and
 * `claude-security` (Verifier Panel 4-question proof standard & SQLi severity rubric).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { digestValue, isTrusted } from "../../../shared/trust.mjs";
import { isSafeCustomPattern, MAX_RULE_FILE_BYTES, MAX_RULE_FILES, MAX_CUSTOM_RULES } from "../../../craft-datasec/custom-rules.ts";

const JS_EXTS = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"];
const PY_EXTS = [".py", ".pyi"];
const JAVA_EXTS = [".java", ".kt", ".kts"];
const GO_EXTS = [".go"];
const XML_EXTS = [".xml"];
const DOC_EXTS = [".md", ".mdx", ".txt", ".rst", ".json", ".lock", ".yaml", ".yml"];

const TEST_OR_FIXTURE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?|examples?|testdata)\/|(?:^|\/)test-[^/]+$|(?:\.test\.|\.spec\.|_test\.(?:go|py|ts|js)|Test\.(?:java|kt))$/iu;
const INLINE_EXEMPT_RE = /craft-sec-ok\s*:\s*\S.{3,}/iu;

export const MAX_GUIDANCE_BYTES = 8 * 1024;

function hasExt(filePath, exts) {
  const lower = String(filePath || "").toLowerCase();
  return exts.some((ext) => lower.endsWith(ext));
}

export const SECURITY_RULE_IDS = Object.freeze({
  SQLI_MYBATIS_DOLLAR: 1,
  SQLI_JAVA_CONCAT: 2,
  SQLI_GO_FMT_CONCAT: 3,
  SQLI_PYTHON_INTERP: 4,
  SQLI_JS_TEMPLATE_CONCAT: 5,
  CHILD_PROCESS_EXEC: 6,
  NEW_FUNCTION_INJECTION: 7,
  EVAL_INJECTION: 8,
  OS_SYSTEM_INJECTION: 9,
  PYTHON_SUBPROCESS_SHELL: 10,
  GO_EXEC_SHELL_INJECTION: 11,
  GITHUB_ACTIONS_INJECTION: 12,
  REACT_DANGEROUSLY_SET_HTML: 13,
  DOM_XSS_SINK: 14,
  PICKLE_DESERIALIZATION: 15,
  UNSAFE_YAML_LOAD: 16,
  TORCH_UNSAFE_LOAD: 17,
  XML_UNSAFE_PARSE: 18,
  WEAK_CRYPTO_CIPHER: 19,
  TLS_VERIFICATION_DISABLED: 20,
  DB_OFFLINE_ACCOUNT_OL: 21,
  DB_SET_AUTOCOMMIT_ZERO: 22,
  DB_UNSAFE_REPLACE_INTO: 23,
});

const SQL_VERBS = "(?:SELECT|INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|WHERE|ORDER\\s+BY|GROUP\\s+BY|HAVING)";

export const BUILTIN_SECURITY_PATTERNS = [
  // =========================================================================
  // 1. Multi-language SQL Injection (default action: block -> auto-fix)
  // =========================================================================
  {
    id: SECURITY_RULE_IDS.SQLI_MYBATIS_DOLLAR,
    ruleName: "sqli_mybatis_dollar",
    category: "sql-injection",
    cwe: "CWE-89",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, [...XML_EXTS, ...JAVA_EXTS]),
    // Match MyBatis `${var}` inside SQL context (exclude Spring/Maven placeholders like `${jdbc.url}` or `${env.*}`)
    regex: /<(?:select|insert|update|delete|sql|where|if|foreach)\b[\s\S]{0,600}?\$\{(?!jdbc\.|spring\.|env\.|project\.|basedir\b)[a-zA-Z_][\w.]*\}|@(?:Select|Insert|Update|Delete)\s*\([\s\S]{0,400}?\$\{[a-zA-Z_][\w.]*\}/iu,
    fixHint: "将 MyBatis `${...}` 替换为预编译占位符 `#{...}`；若为动态表名/排序列名，先通过枚举或白名单 Map 校验映射，并在注释标注 `craft-sec-ok: <白名单依据>`。",
  },
  {
    id: SECURITY_RULE_IDS.SQLI_JAVA_CONCAT,
    ruleName: "sqli_java_concat",
    category: "sql-injection",
    cwe: "CWE-89",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, JAVA_EXTS),
    regex: new RegExp(
      `\\b(?:executeQuery|executeUpdate|execute|prepareStatement|createNativeQuery|queryForObject|queryForList|query|update)\\s*\\(\\s*(?:String\\.format\\s*\\([^)]*${SQL_VERBS}|"[^"]*${SQL_VERBS}[^"]*"\\s*\\+)`,
      "iu",
    ),
    fixHint: "禁止用 `+` 或 `String.format` 拼接 SQL。改用 `PreparedStatement` / `JdbcTemplate` 的 `?` 或命名参数绑定（`:param`）。",
  },
  {
    id: SECURITY_RULE_IDS.SQLI_GO_FMT_CONCAT,
    ruleName: "sqli_go_fmt_concat",
    category: "sql-injection",
    cwe: "CWE-89",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, GO_EXTS),
    regex: new RegExp(
      `\\.(?:Query|QueryRow|QueryContext|Exec|ExecContext|Raw|Where|Order|Select)\\s*\\(\\s*(?:fmt\\.Sprintf\\s*\\([^)]*${SQL_VERBS}|["\`][^"\`]*${SQL_VERBS}[^"\`]*["\`]\\s*\\+)`,
      "iu",
    ),
    fixHint: "禁止在 `db.Query/Exec` 或 `gorm.Raw/Where/Order` 中使用 `fmt.Sprintf` 或 `+` 拼接 SQL。改用 `?` / `$1` 参数化占位符，动态列名/排序需走静态白名单 Map。",
  },
  {
    id: SECURITY_RULE_IDS.SQLI_PYTHON_INTERP,
    ruleName: "sqli_python_interp",
    category: "sql-injection",
    cwe: "CWE-89",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, PY_EXTS),
    regex: new RegExp(
      `\\b(?:execute|executemany|raw|extra|RawSQL|text)\\s*\\(\\s*(?:f"[^"\\n]*${SQL_VERBS}[^"\\n]*\\{|f'[^'\\n]*${SQL_VERBS}[^'\\n]*\\{|"[^"\\n]*${SQL_VERBS}[^"\\n]*"\\s*(?:%|\\.format\\s*\\(|\\+)|'[^'\\n]*${SQL_VERBS}[^'\\n]*'\\s*(?:%|\\.format\\s*\\(|\\+))`,
      "iu",
    ),
    fixHint: "禁止在 SQL 执行调用中使用 f-string、`%`、`.format()` 或 `+` 拼接。改用参数化查询 `cursor.execute(sql, (param,))` 或 `text(...).bindparams(...)`。",
  },
  {
    id: SECURITY_RULE_IDS.SQLI_JS_TEMPLATE_CONCAT,
    ruleName: "sqli_js_template_concat",
    category: "sql-injection",
    cwe: "CWE-89",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, JS_EXTS),
    regex: new RegExp(
      `(?:\\b(?:query|exec|execute|prepare|run|all|get|\\$queryRawUnsafe|\\$executeRawUnsafe|raw)\\s*\\(\\s*(?:\`[^\`]*${SQL_VERBS}[^\`]*\\$\\{|["'][^"'\\n]*${SQL_VERBS}[^"'\\n]*["']\\s*\\+))`,
      "iu",
    ),
    fixHint: "禁止在 SQL 字符串中使用模板插值 `${...}` 或 `+` 拼接。改用参数占位符 `?`/`$1` 配合参数数组，或使用 `Prisma.sql` tagged template。",
  },

  // =========================================================================
  // 2. Command & Code Injection
  // =========================================================================
  {
    id: SECURITY_RULE_IDS.CHILD_PROCESS_EXEC,
    ruleName: "child_process_exec",
    category: "command-injection",
    cwe: "CWE-78",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, JS_EXTS),
    regex: /\b(?:child_process\.exec|execSync)\s*\(\s*(?:`[^`]*\$\{|["'][^"'\n]*["']\s*\+|[a-zA-Z_$][\w$.]*\s*[,)])/u,
    fixHint: "避免向 `exec`/`execSync` 传入动态命令字符串，改用 `execFile` / `execFileSync` / `spawn` 参数数组避免 shell 注入。",
  },
  {
    id: SECURITY_RULE_IDS.NEW_FUNCTION_INJECTION,
    ruleName: "new_function_injection",
    category: "code-injection",
    cwe: "CWE-95",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, JS_EXTS),
    regex: /\bnew\s+Function(?:Constructor|Ctor)?(?![\w$])\s*\(/u,
    // craft-sec-ok: security rule fixHint documentation literal
    fixHint: "禁止使用 `new Function(...)` 动态执行字符串代码。改用显式映射表、属性查表或安全表达式解析器。",
  },
  {
    id: SECURITY_RULE_IDS.EVAL_INJECTION,
    ruleName: "eval_injection",
    category: "code-injection",
    cwe: "CWE-95",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => !hasExt(p, DOC_EXTS),
    regex: /(?<![a-zA-Z0-9_.$])eval\s*\(/u,
    // craft-sec-ok: security rule fixHint documentation literal
    fixHint: "禁止使用 `eval(...)`。数据解析改用 `JSON.parse()` / `ast.literal_eval()`。",
  },
  {
    id: SECURITY_RULE_IDS.OS_SYSTEM_INJECTION,
    ruleName: "os_system_injection",
    category: "command-injection",
    cwe: "CWE-78",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, PY_EXTS),
    regex: /\bos\.system\s*\(/u,
    fixHint: "禁止使用 `os.system()`，改用 `subprocess.run([...], check=True)` 参数列表形式（不启用 shell）。",
  },
  {
    id: SECURITY_RULE_IDS.PYTHON_SUBPROCESS_SHELL,
    ruleName: "python_subprocess_shell",
    category: "command-injection",
    cwe: "CWE-78",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, PY_EXTS),
    regex: /\bsubprocess\.(?:run|call|Popen|check_output|check_call)\s*\([^)]*\bshell\s*=\s*True\b/u,
    fixHint: "移除 `shell=True`，将命令与参数拆为列表传入 `subprocess.run([cmd, arg1, ...])`。",
  },
  {
    id: SECURITY_RULE_IDS.GO_EXEC_SHELL_INJECTION,
    ruleName: "go_exec_shell_injection",
    category: "command-injection",
    cwe: "CWE-78",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, GO_EXTS),
    regex: /\bexec\.Command(?:Context)?\s*\([^)]*"(?:sh|bash|\/bin\/sh|\/bin\/bash)"/u,
    fixHint: "禁止通过 `exec.Command(\"sh\", \"-c\", ...)` 拼接 shell 命令，直接传可执行文件与独立参数。",
  },
  {
    id: SECURITY_RULE_IDS.GITHUB_ACTIONS_INJECTION,
    ruleName: "github_actions_workflow",
    category: "ci-injection",
    cwe: "CWE-78",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/iu.test(p),
    regex: /run:\s*[^\n]*\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review|commits|head_commit|client_payload|pages)\b/iu,
    fixHint: "不要在 GitHub Actions `run:` 中直接插值不可信事件字段，先通过 `env:` 绑定环境变量再以双引号引用 `\"$VAR\"`。",
  },

  // =========================================================================
  // 3. XSS Sinks
  // =========================================================================
  {
    id: SECURITY_RULE_IDS.REACT_DANGEROUSLY_SET_HTML,
    ruleName: "react_dangerously_set_html",
    category: "xss",
    cwe: "CWE-79",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, JS_EXTS),
    regex: /\bdangerouslySetInnerHTML\b/u,
    fixHint: "避免 `dangerouslySetInnerHTML`；若确需渲染富文本，必须先经 DOMPurify 清洗并附带 `craft-sec-ok: sanitized via DOMPurify`。",
  },
  {
    id: SECURITY_RULE_IDS.DOM_XSS_SINK,
    ruleName: "dom_xss_sink",
    category: "xss",
    cwe: "CWE-79",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, JS_EXTS),
    regex: /\bdocument\.write\s*\(|\.(?:innerHTML|outerHTML)\s*=(?!=)|\.insertAdjacentHTML\s*\(/u,
    fixHint: "避免 `innerHTML`/`outerHTML`/`document.write`/`insertAdjacentHTML`，改用 `textContent`、`createElement` 或 DOMPurify 清洗后写入。",
  },

  // =========================================================================
  // 4. Deserialization & XXE
  // =========================================================================
  {
    id: SECURITY_RULE_IDS.PICKLE_DESERIALIZATION,
    ruleName: "pickle_deserialization",
    category: "deserialization",
    cwe: "CWE-502",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, PY_EXTS),
    regex: /(?<![a-zA-Z0-9_])(?:pickle|cPickle|cloudpickle|dill|marshal)\.(?:loads?|Unpickler)\b|\bshelve\.open\s*\(|\bjoblib\.load\s*\(|\b(?:pd|pandas)\.read_pickle\s*\(|\b(?:np|numpy)\.load\s*\([^)]*\ballow_pickle\s*=\s*True/u,
    fixHint: "禁止反序列化不可信 pickle/marshal/shelve 数据，改用 JSON / msgspec / pydantic 校验结构化数据。",
  },
  {
    id: SECURITY_RULE_IDS.UNSAFE_YAML_LOAD,
    ruleName: "unsafe_yaml_load",
    category: "deserialization",
    cwe: "CWE-502",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, PY_EXTS),
    regex: /\byaml\.unsafe_load\s*\(|\byaml\.load\s*\((?![^)\n]{0,120}\bC?SafeLoader\b)/u,
    fixHint: "改用 `yaml.safe_load(...)` 或显式传入 `Loader=yaml.SafeLoader`。",
  },
  {
    id: SECURITY_RULE_IDS.TORCH_UNSAFE_LOAD,
    ruleName: "torch_unsafe_load",
    category: "deserialization",
    cwe: "CWE-502",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, PY_EXTS),
    regex: /\btorch\.load\s*\((?![^)\n]{0,200}\bweights_only\s*=\s*True\b)/u,
    fixHint: "调用 `torch.load(..., weights_only=True)` 防止任意代码反序列化执行。",
  },
  {
    id: SECURITY_RULE_IDS.XML_UNSAFE_PARSE,
    ruleName: "xml_unsafe_parse",
    category: "xxe",
    cwe: "CWE-611",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => hasExt(p, PY_EXTS),
    regex: /\b(?:xml\.etree\.ElementTree|ElementTree|ET)\.(?:parse|fromstring|XML)\s*\(|\bminidom\.(?:parse|parseString)\s*\(|\bxml\.sax\.(?:parse|make_parser)\s*\(/u,
    fixHint: "Python 标准库 XML 解析器默认易受 XXE 攻击，改用 `defusedxml.ElementTree`。",
  },

  // =========================================================================
  // 5. Weak Crypto & Disabled TLS Verification
  // =========================================================================
  {
    id: SECURITY_RULE_IDS.WEAK_CRYPTO_CIPHER,
    ruleName: "weak_crypto_cipher",
    category: "weak-crypto",
    cwe: "CWE-327",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => !hasExt(p, DOC_EXTS),
    regex: /\bcrypto\.(?:createCipher|createDecipher)\s*\(|\bAES\.MODE_ECB\b|\bmodes\.ECB\s*\(|["']aes-\d+-ecb["']/u,
    fixHint: "改用 `crypto.createCipheriv` 配合 AES-256-GCM 或 AES-CBC+HMAC，禁止无 IV 加密和 ECB 模式。",
  },
  {
    id: SECURITY_RULE_IDS.TLS_VERIFICATION_DISABLED,
    ruleName: "tls_verification_disabled",
    category: "tls-bypass",
    cwe: "CWE-295",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => !hasExt(p, DOC_EXTS),
    regex: /\bverify\s*=\s*False\b|\brejectUnauthorized\s*:\s*false\b|\bInsecureSkipVerify\s*:\s*true\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0\b|\bssl\._create_unverified_context\b|\bcheck_hostname\s*=\s*False\b/u,
    fixHint: "禁止关闭 TLS 证书校验（易受 MITM 攻击）。测试/自签证书应通过信任 CA 证书库配置。",
  },
  // =========================================================================
  // 6. RDS / DBProxy Production Redlines
  // =========================================================================
  {
    id: SECURITY_RULE_IDS.DB_OFFLINE_ACCOUNT_OL,
    ruleName: "db_offline_account_ol",
    category: "rds-dbproxy",
    cwe: "CWE-284",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => !/\.(?:md|mdx|txt|rst)$/iu.test(p),
    regex: /(?:(?:mysql|jdbc:mysql|postgres|dsn|url|user|username|db_user)\b[^\n]{0,30}[:=\/]\s*["']?ol_[a-z0-9_]{2,})/iu,
    fixHint: "RDS 规范禁止线上服务使用 `ol_` 开头的离线只读库账号。请改用线上集群正式账号配置。",
  },
  {
    id: SECURITY_RULE_IDS.DB_SET_AUTOCOMMIT_ZERO,
    ruleName: "db_set_autocommit_zero",
    category: "rds-dbproxy",
    cwe: "CWE-362",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => !hasExt(p, DOC_EXTS),
    excludeLineRe: /(?:禁止|forbid|disallow|avoid|prohibit|instead\s+of|fixHint\s*:|message\s*:|`SET\s+autocommit=0`)/iu,
    regex: /\bSET\s+(?:(?:SESSION|GLOBAL|@@)\s*)?autocommit\s*=\s*(?:0|OFF|FALSE)\b/iu,
    fixHint: "DBProxy 规范禁止使用 `SET autocommit=0` 开启事务，请改用 `START TRANSACTION` / `BEGIN` 配合 `COMMIT` / `ROLLBACK`。",
  },
  {
    id: SECURITY_RULE_IDS.DB_UNSAFE_REPLACE_INTO,
    ruleName: "db_unsafe_replace_into",
    category: "rds-dbproxy",
    cwe: "CWE-662",
    severity: "HIGH",
    action: "block",
    pathFilter: (p) => !hasExt(p, DOC_EXTS),
    regex: /\bREPLACE\s+(?:LOW_PRIORITY\s+|DELAYED\s+)?INTO\s+[`a-zA-Z_]/iu,
    fixHint: "RDS 规范禁止使用 `REPLACE INTO`（锁粒度大且易引发死锁/从库复制变慢），请改用 `INSERT ... ON DUPLICATE KEY UPDATE` 或先查后 `INSERT`/`UPDATE`。",
  },
];

// Fail loudly on import if any rule ID is out of sync with BUILTIN_SECURITY_PATTERNS.
{
  const expectedIds = new Set(Object.values(SECURITY_RULE_IDS));
  const actualIds = new Set(BUILTIN_SECURITY_PATTERNS.map((p) => p.id));
  if (expectedIds.size !== actualIds.size || [...expectedIds].some((id) => !actualIds.has(id))) {
    throw new Error("SECURITY_RULE_IDS out of sync with BUILTIN_SECURITY_PATTERNS");
  }
}

function isRegularNonSymlinkFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isNonSymlinkDir(dirPath) {
  try {
    const stat = fs.lstatSync(dirPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Load declarative project security rules from `.craft/security-rules.md` or
 * `.craft/security-rules/*.local.md` (hookify-style YAML frontmatter).
 */
export function securityRuleSnapshot(repoRoot) {
  const craftDir = path.join(repoRoot, ".craft");
  if (!isNonSymlinkDir(craftDir)) return null;

  const candidateFiles = [];
  const singleFile = path.join(craftDir, "security-rules.md");
  if (isRegularNonSymlinkFile(singleFile)) candidateFiles.push(singleFile);
  const rulesDir = path.join(craftDir, "security-rules");
  if (isNonSymlinkDir(rulesDir)) {
    for (const entry of fs.readdirSync(rulesDir).sort()) {
      if (!entry.endsWith(".md")) continue;
      const full = path.join(rulesDir, entry);
      if (isRegularNonSymlinkFile(full)) candidateFiles.push(full);
    }
  }

  if (!candidateFiles.length || candidateFiles.length > MAX_RULE_FILES) return null;
  let budget = MAX_RULE_FILE_BYTES;
  const files = [];
  for (const file of candidateFiles) {
    budget -= fs.statSync(file).size;
    if (budget < 0) return null;
    files.push({ file, raw: fs.readFileSync(file, "utf8") });
  }
  return { files, digest: digestValue({ securityRules: files }) };
}

export function loadProjectSecurityRules(repoRoot, options = {}) {
  if (!repoRoot) return [];
  const snapshot = securityRuleSnapshot(repoRoot);
  if (!snapshot || !isTrusted("craft-config", repoRoot, snapshot.digest, { dataDir: options.dataDir }).trusted) return [];
  const parsed = [];
  for (const { file, raw } of snapshot.files) {
    const blocks = raw.split(/\n(?=---\s*\n\s*name\s*:)/u);
    for (const block of blocks) {
      const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/u.exec(block.trim());
      if (!m) continue;
      const fm = m[1];
      const body = m[2].trim();
      const field = (key) => {
        const rx = new RegExp(`^${key}\\s*:\\s*(.+)$`, "mu");
        const hit = rx.exec(fm);
        return hit ? hit[1].trim().replace(/^["']|["']$/gu, "") : "";
      };
      const enabled = field("enabled");
      if (enabled && enabled.toLowerCase() === "false") continue;
      const name = field("name") || path.basename(file, ".md");
      const pattern = field("pattern");
      const pathPattern = field("path_pattern");
      if (!isSafeCustomPattern(pattern) || (pathPattern && !isSafeCustomPattern(pathPattern))) continue;
      if (parsed.length >= MAX_CUSTOM_RULES) return parsed;
      let regex, pathRegex;
      try {
        regex = new RegExp(pattern, "u");
        if (pathPattern) pathRegex = new RegExp(pathPattern, "u");
      } catch {
        continue;
      }
      const action = field("action").toLowerCase() === "warn" ? "warn" : "block";
      const severity = (field("severity") || "HIGH").toUpperCase();
      parsed.push({
        id: 0,
        ruleName: `custom:${name}`,
        category: field("category") || "custom-policy",
        cwe: field("cwe") || "CWE-20",
        severity,
        action,
        pathFilter: pathRegex ? (p) => pathRegex.test(p) : () => true,
        regex,
        fixHint: body || `命中自定义安全规则 ${name}，请按项目安全规范修复。`,
      });
    }
  }
  return parsed;
}

/**
 * Load org/project security guidance files in priority order:
 *   user (~/.craft_data/security-guidance.md) -> project (.craft/security-guidance.md) -> local (.craft/security-guidance.local.md)
 * Rejects symlinks (on file or `.craft` folder) and enforces an 8 KB budget (tail truncated).
 */
export function loadSecurityGuidance(repoRoot, options = {}) {
  const home = options.homeDir || process.env.HOME || os.homedir();
  const maxBytes = options.maxBytes ?? MAX_GUIDANCE_BYTES;
  const sources = [];

  const userCraftDir = path.join(home, ".craft_data");
  const userFile = path.join(userCraftDir, "security-guidance.md");
  if (isNonSymlinkDir(userCraftDir) && isRegularNonSymlinkFile(userFile)) {
    sources.push({ scope: "user", path: userFile });
  }

  if (repoRoot) {
    const projCraftDir = path.join(repoRoot, ".craft");
    if (isNonSymlinkDir(projCraftDir)) {
      for (const [scope, name] of [
        ["project", "security-guidance.md"],
        ["local", "security-guidance.local.md"],
      ]) {
        const full = path.join(projCraftDir, name);
        if (isRegularNonSymlinkFile(full)) sources.push({ scope, path: full });
      }
    }
  }

  const loaded = [];
  let combined = "";
  let truncated = false;
  for (const src of sources) {
    const content = fs.readFileSync(src.path, "utf8").trim();
    if (!content) continue;
    const section = `[${src.scope}]\n${content}\n`;
    const next = combined ? `${combined}\n${section}` : section;
    if (Buffer.byteLength(next, "utf8") > maxBytes) {
      const remaining = maxBytes - Buffer.byteLength(combined, "utf8");
      if (remaining > 32) {
        const slice = Buffer.from(section, "utf8").subarray(0, remaining).toString("utf8").replace(/\uFFFD$/u, "");
        combined = combined ? `${combined}\n${slice}` : slice;
      }
      truncated = true;
      loaded.push({ ...src, truncated: true });
      break;
    }
    combined = next;
    loaded.push({ ...src, truncated: false });
  }
  return { text: combined.trim(), sources: loaded, truncated };
}

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isLineExempt(lines, lineNo) {
  const cur = lines[lineNo - 1] || "";
  const prev = lineNo >= 2 ? lines[lineNo - 2] || "" : "";
  return INLINE_EXEMPT_RE.test(cur) || INLINE_EXEMPT_RE.test(prev);
}

/**
 * Scan source text for SQLi and high-risk security sinks.
 * Returns structured findings with line numbers, snippets, and auto-fix instructions.
 */
export function scanContentForSecurity(relPath, content, options = {}) {
  const normalizedPath = String(relPath || "").replace(/\\/gu, "/");
  if (!normalizedPath || typeof content !== "string" || !content.trim()) return [];
  if (!options.includeTests && TEST_OR_FIXTURE_RE.test(normalizedPath)) return [];

  const customRules = options.customRules ?? loadProjectSecurityRules(options.repoRoot, options);
  const rules = [...BUILTIN_SECURITY_PATTERNS, ...customRules];
  const lines = content.split(/\r?\n/u);
  const findings = [];

  for (const rule of rules) {
    if (rule.pathFilter && !rule.pathFilter(normalizedPath)) continue;
    const globalRe = new RegExp(rule.regex.source, rule.regex.flags.includes("g") ? rule.regex.flags : `${rule.regex.flags}g`);
    let match;
    while ((match = globalRe.exec(content)) !== null) {
      const line = lineNumberAt(content, match.index);
      const rawLine = lines[line - 1] || "";
      if (!isLineExempt(lines, line) && !(rule.excludeLineRe && rule.excludeLineRe.test(rawLine))) {
        findings.push({
          ruleId: rule.id,
          ruleName: rule.ruleName,
          category: rule.category,
          cwe: rule.cwe,
          severity: rule.severity,
          action: rule.action,
          file: normalizedPath,
          line,
          snippet: rawLine.trim().slice(0, 180),
          fixHint: rule.fixHint,
        });
      }
      if (match[0].length === 0) globalRe.lastIndex += 1;
    }
  }
  return findings;
}

/**
 * Scan added lines in a unified diff (preserves accurate target file & line numbers).
 */
export function scanDiffForSecurity(diffText, options = {}) {
  const findings = [];
  let currentFile = "";
  let currentLine = 0;
  let hunkLines = [];
  let hunkStart = 1;

  const flushHunk = () => {
    if (!currentFile || hunkLines.length === 0) return;
    const joined = hunkLines.map((item) => item.text).join("\n");
    const raw = scanContentForSecurity(currentFile, joined, options);
    for (const f of raw) {
      const mapped = hunkLines[f.line - 1];
      findings.push({ ...f, line: mapped ? mapped.lineNo : hunkStart + f.line - 1 });
    }
    hunkLines = [];
  };

  for (const line of String(diffText || "").split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      flushHunk();
      const m = /\bb\/(.+)$/u.exec(line);
      currentFile = m ? m[1].trim() : "";
      currentLine = 0;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("@@ ")) {
      flushHunk();
      const m = /\+(\d+)/u.exec(line);
      currentLine = m ? Number(m[1]) : 1;
      hunkStart = currentLine;
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      hunkLines.push({ lineNo: currentLine, text: line.slice(1) });
      currentLine += 1;
    } else if (line.startsWith(" ")) {
      currentLine += 1;
    }
  }
  flushHunk();
  return findings;
}

/**
 * SQLi severity rubric (from claude-security Verifier standard):
 * - Read-only SQLi still exposes every table the DB connection can read -> at least HIGH.
 * - Unauthenticated network SQLi with credentials/tokens/PII in DB -> CRITICAL.
 * - Login-gated SQLi that exposes other users' tokens/sessions -> HIGH.
 */
export function classifySqliSeverity({
  readOnly = false,
  hasSensitiveTables = false,
  requiresAuth = false,
  exposesOtherUserTokens = false,
  hurdles = 0,
} = {}) {
  const extraHurdles = Number(hurdles) || 0;
  if (!requiresAuth && hasSensitiveTables && extraHurdles === 0) return "CRITICAL";
  if (requiresAuth && exposesOtherUserTokens && extraHurdles === 0) return "HIGH";
  if (readOnly && extraHurdles >= 2) return "MEDIUM";
  if (extraHurdles >= 2) return "MEDIUM";
  return "HIGH";
}

/**
 * Deterministic Verifier Panel vote tally (external to any LLM):
 * Each vote must provide boolean answers to `present`, `ships`, `reachable`, `gain`,
 * plus concrete `file:line` citations. Default verdict is FALSE_POSITIVE unless
 * a strict majority of valid votes confirm all 4 answers === true.
 */
export function tallyVerifierVotes(finding, votes = []) {
  if (!Array.isArray(votes) || votes.length === 0) {
    return { verdict: "FALSE_POSITIVE", status: "unverified", reason: "no verifier votes supplied", yesVotes: 0, totalVotes: 0 };
  }
  let yesVotes = 0;
  let noVotes = 0;
  let unreadable = 0;
  const normalizedVotes = [];

  for (const vote of votes) {
    if (vote?.verdict === "COULD_NOT_READ") {
      unreadable += 1;
      normalizedVotes.push({ lens: vote.lens || "unknown", accepted: false, verdict: "COULD_NOT_READ" });
      continue;
    }
    const q = vote?.answers || {};
    const allFourYes = q.present === true && q.ships === true && q.reachable === true && q.gain === true;
    const hasCitation = typeof vote?.citation === "string" && /[^:\s]+:\d+/u.test(vote.citation);
    const confirmed = allFourYes && hasCitation && vote?.verdict === "TRUE_POSITIVE";
    if (confirmed) yesVotes += 1;
    else noVotes += 1;
    normalizedVotes.push({
      lens: vote?.lens || "unknown",
      accepted: confirmed,
      verdict: confirmed ? "TRUE_POSITIVE" : "FALSE_POSITIVE",
      missingCitation: allFourYes && !hasCitation,
    });
  }

  const decided = yesVotes + noVotes;
  if (decided === 0) {
    return { verdict: "UNVERIFIED", status: "unverified", reason: "all verifiers reported COULD_NOT_READ", yesVotes, totalVotes: votes.length, votes: normalizedVotes };
  }
  const confirmed = yesVotes > noVotes;
  let severity = finding?.severity || "HIGH";
  if (confirmed && finding?.category === "sql-injection" && finding?.sqliContext) {
    severity = classifySqliSeverity(finding.sqliContext);
  }
  return {
    verdict: confirmed ? "TRUE_POSITIVE" : "FALSE_POSITIVE",
    status: unreadable > 0 ? "partial" : "verified",
    severity,
    yesVotes,
    noVotes,
    unreadable,
    totalVotes: votes.length,
    votes: normalizedVotes,
  };
}

/** Convert structured findings into SARIF 2.1.0 JSON for CI / IDE security dashboards. */
export function toSarif(findings, { toolName = "craft-security", version = "0.31.0" } = {}) {
  const ruleMap = new Map();
  for (const f of findings) {
    if (!ruleMap.has(f.ruleName)) {
      ruleMap.set(f.ruleName, {
        id: f.ruleName,
        name: f.ruleName,
        shortDescription: { text: `${f.category} (${f.cwe || "security"})` },
        fullDescription: { text: f.fixHint || f.ruleName },
        properties: { tags: ["security", f.category, ...(f.cwe ? [f.cwe] : [])] },
      });
    }
  }
  const levelOf = (sev) => (sev === "CRITICAL" || sev === "HIGH" ? "error" : sev === "MEDIUM" ? "warning" : "note");
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: toolName,
            version,
            rules: [...ruleMap.values()],
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleName,
          level: levelOf(f.severity),
          message: { text: `${f.category} [${f.cwe || "SEC"}]: ${f.fixHint}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: { startLine: Math.max(1, Number(f.line) || 1) },
              },
            },
          ],
          properties: {
            severity: f.severity,
            action: f.action,
            cwe: f.cwe || null,
          },
        })),
      },
    ],
  };
}
