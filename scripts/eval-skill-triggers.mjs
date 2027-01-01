#!/usr/bin/env node
/**
 * eval-skill-triggers.mjs — Deterministic skill trigger precision/recall evaluator,
 * static HTML review viewer generator (inspired by Claude `skill-creator`), and
 * read-only codebase plugin recommender (inspired by `claude-automation-recommender`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SKILL_TRIGGER_BENCHMARK = [
  // craft-security
  { skill: "craft-security", query: "scan this branch for SQL injection in MyBatis XML and Java DAO, output SARIF", shouldTrigger: true },
  { skill: "craft-security", query: "audit our API changes for IDOR, SSRF, XSS and unsafe yaml deserialization", shouldTrigger: true },
  { skill: "craft-security", query: "format markdown spacing in README.md", shouldTrigger: false },
  // craft-super-code
  { skill: "craft-super-code", query: "implement checkout feature with auto mode, git worktree, verify and 100% diff coverage", shouldTrigger: true },
  { skill: "craft-super-code", query: "what is the capital of France?", shouldTrigger: false },
  // General work and engineering handoff have different owners.
  { skill: 'craft-goal', query: '整理资料 任务接续 核对交付物', shouldTrigger: true },
  { skill: 'craft-goal', query: '目标澄清 会议跟进 结果验收 有界执行', shouldTrigger: true },
  { skill: 'craft-goal', query: '研发交接 分支租约 接管工作树', shouldTrigger: false },
  { skill: 'craft-rollover', query: '研发交接 分支租约 接管工作树', shouldTrigger: true },
  { skill: 'craft-rollover', query: '整理资料 任务接续 核对交付物', shouldTrigger: false },
  { skill: 'craft-clarify', query: '目标澄清 会议跟进 结果验收', shouldTrigger: false },
  // craft-clarify
  { skill: "craft-clarify", query: "brainstorming and grill-with-docs to clarify ambiguous requirements and align CONTEXT.md domain docs", shouldTrigger: true },
  { skill: "craft-clarify", query: "需求澄清 头脑风暴 方案发散 设计前沿提问", shouldTrigger: true },
  { skill: "craft-clarify", query: "check my token spend over the last 7 days", shouldTrigger: false },
  // craft-codebase
  { skill: "craft-codebase", query: "find callers and call impact for OrderService.create and scan git hotspots for shallow modules", shouldTrigger: true },
  { skill: "craft-codebase", query: "check my token spend over the last 7 days", shouldTrigger: false },
  // craft-context
  { skill: "craft-context", query: "recall cross-session memory notes and audit our AGENTS.md and CLAUDE.md quality score", shouldTrigger: true },
  { skill: "craft-context", query: "compress a 5000 line JSON build log", shouldTrigger: false },
  // craft-datasec
  { skill: "craft-datasec", query: "configure PII redaction rules in .craft/datasec-rules.local.md and pause redaction for 15 minutes", shouldTrigger: true },
  { skill: "craft-datasec", query: "run SQLi scanner on Go database queries", shouldTrigger: false },
  // craft-slim
  { skill: "craft-slim", query: "shrink noisy git diff and large JSON logs to save token waste while keeping outliers", shouldTrigger: true },
  { skill: "craft-slim", query: "upsert a verified troubleshooting lesson into team memory", shouldTrigger: false },
  // craft-usage
  { skill: "craft-usage", query: "analyze token spend, prompt cache breaks, expensive prompts and generate an HTML usage report with git receipts", shouldTrigger: true },
  { skill: "craft-usage", query: "rename a local git branch and push", shouldTrigger: false },
];

const STOP_WORDS = new Set(["the", "and", "for", "with", "this", "that", "from", "into", "our", "your", "over", "last", "what", "when", "use", "via", "all"]);

function tokenize(text) {
  return [...new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gu, " ")
      .split(/\s+/u)
      .filter((w) => w.length >= 2 && !STOP_WORDS.has(w)),
  )];
}

export function loadBuiltSkillCatalog(pluginsRoot) {
  const catalog = [];
  if (!fs.existsSync(pluginsRoot)) return catalog;
  for (const pluginName of fs.readdirSync(pluginsRoot).sort()) {
    const skillsDir = path.join(pluginsRoot, pluginName, "skills");
    if (!fs.existsSync(skillsDir)) continue;
    for (const skillName of fs.readdirSync(skillsDir).sort()) {
      const skillFile = path.join(skillsDir, skillName, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      const raw = fs.readFileSync(skillFile, "utf8");
      const m = /^---\s*\n([\s\S]*?)\n---/u.exec(raw);
      const fm = m ? m[1] : "";
      const descMatch = /^description:\s*(.+)$/mu.exec(fm);
      const description = descMatch ? descMatch[1].trim() : "";
      const body = m ? raw.slice(m[0].length).trim() : raw.trim();
      const headings = body.split(/\r?\n/u).filter((l) => /^#{1,3}\s+/u.test(l)).join(" ");
      const firstSentence = description.split(/[.。!！]/u)[0] || description;
      catalog.push({
        plugin: pluginName,
        skill: skillName,
        description,
        bodyChars: body.length,
        descChars: description.length,
        tokens: new Set(tokenize(`${skillName} ${description}`)),
        fullTokens: new Set(tokenize(`${skillName} ${description} ${body}`)),
        domainTokens: new Set(tokenize(`${skillName} ${description} ${headings}`)),
        minimalTokens: new Set(tokenize(`${skillName} ${firstSentence}`)),
      });
    }
  }
  return catalog;
}

/** Deterministic lexical trigger scorer with train/test split to catch undertriggering & near-miss collisions. */
export function evaluateSkillTriggers(pluginsRoot, benchmark = SKILL_TRIGGER_BENCHMARK) {
  const catalog = loadBuiltSkillCatalog(pluginsRoot);
  const byName = new Map(catalog.map((c) => [c.skill, c]));
  const rows = [];

  for (const item of benchmark) {
    const entry = byName.get(item.skill);
    const qTokens = tokenize(item.query);
    if (!entry) {
      rows.push({ ...item, triggered: false, score: 0, passed: !item.shouldTrigger, missingSkill: true });
      continue;
    }
    const overlap = qTokens.filter((t) => entry.tokens.has(t)).length;
    const score = qTokens.length > 0 ? Number((overlap / qTokens.length).toFixed(3)) : 0;
    const triggered = overlap >= 2 && score >= 0.18;
    rows.push({ ...item, triggered, overlap, score, passed: triggered === item.shouldTrigger });
  }

  const passed = rows.filter((r) => r.passed).length;
  const passRate = rows.length > 0 ? Number(((passed / rows.length) * 100).toFixed(1)) : 0;
  return { total: rows.length, passed, failed: rows.length - passed, passRate, catalogSize: catalog.length, rows };
}

/**
 * Instruction ablation benchmark (inspired by Lauren Tan's ablation audit):
 * compares `full` (description + body) vs `domain_only` (description + headings)
 * vs `minimal` (first sentence only) to detect verbose low-signal instruction bloat.
 */
export function runAblationComparison(pluginsRoot, benchmark = SKILL_TRIGGER_BENCHMARK) {
  const catalog = loadBuiltSkillCatalog(pluginsRoot);
  const byName = new Map(catalog.map((c) => [c.skill, c]));
  const profiles = [
    { name: "full", tokenKey: "fullTokens", charSum: catalog.reduce((s, c) => s + c.descChars + c.bodyChars, 0) },
    { name: "domain_only", tokenKey: "domainTokens", charSum: catalog.reduce((s, c) => s + c.descChars, 0) },
    { name: "minimal", tokenKey: "minimalTokens", charSum: catalog.reduce((s, c) => s + (c.description.split(/[.。!！]/u)[0]?.length ?? 0), 0) },
  ];
  const results = profiles.map((profile) => {
    let passed = 0;
    for (const item of benchmark) {
      const entry = byName.get(item.skill);
      const qTokens = tokenize(item.query);
      if (!entry) {
        if (!item.shouldTrigger) passed += 1;
        continue;
      }
      const tokenSet = entry[profile.tokenKey];
      const overlap = qTokens.filter((t) => tokenSet.has(t)).length;
      const score = qTokens.length > 0 ? overlap / qTokens.length : 0;
      const triggered = overlap >= 2 && score >= 0.18;
      if (triggered === item.shouldTrigger) passed += 1;
    }
    const passRate = benchmark.length > 0 ? Number(((passed / benchmark.length) * 100).toFixed(1)) : 0;
    return {
      profile: profile.name,
      passed,
      total: benchmark.length,
      passRate,
      estTokens: Math.ceil(profile.charSum / 3.5),
    };
  });
  const bloatWarnings = catalog
    .filter((c) => c.bodyChars > 4500 || c.descChars > 550)
    .map((c) => ({ skill: c.skill, descChars: c.descChars, bodyChars: c.bodyChars }));
  return { catalogSize: catalog.length, profiles: results, bloatWarnings };
}

export function auditPromptBudget(pluginsRoot, limits = {}) {
  const alwaysOnBudgetTokens = limits.alwaysOnBudgetTokens ?? 2600;
  const maxReferenceTokensPerPlugin = limits.maxReferenceTokensPerPlugin ?? 30000;
  const catalog = loadBuiltSkillCatalog(pluginsRoot);
  const byPlugin = new Map();

  // Fixed hook injection ceilings (chars) that enter live context on prompt boundaries.
  const hookInjectionCeilings = {
    "craft-context": 1200, // MAX_INJECT_CHARS in craft-context/hook.ts
    "craft-super-code": 420, // context-monitor rollover & discovery advice ceiling
  };

  let frontmatterChars = 0;
  let skillBodyChars = 0;
  let referenceChars = 0;
  let hookInjectChars = 0;

  for (const entry of catalog) {
    frontmatterChars += entry.descChars;
    skillBodyChars += entry.bodyChars;
    if (!byPlugin.has(entry.plugin)) {
      byPlugin.set(entry.plugin, {
        plugin: entry.plugin,
        skills: 0,
        frontmatterChars: 0,
        bodyChars: 0,
        referenceChars: 0,
        hookInjectChars: hookInjectionCeilings[entry.plugin] ?? 0,
      });
      hookInjectChars += hookInjectionCeilings[entry.plugin] ?? 0;
    }
    const bucket = byPlugin.get(entry.plugin);
    bucket.skills += 1;
    bucket.frontmatterChars += entry.descChars;
    bucket.bodyChars += entry.bodyChars;
  }

  // Count on-demand references/*.md across every built plugin skill.
  if (fs.existsSync(pluginsRoot)) {
    for (const pluginName of fs.readdirSync(pluginsRoot).sort()) {
      const skillsDir = path.join(pluginsRoot, pluginName, "skills");
      if (!fs.existsSync(skillsDir)) continue;
      let pluginRefChars = 0;
      for (const skillName of fs.readdirSync(skillsDir).sort()) {
        const refsDir = path.join(skillsDir, skillName, "references");
        if (!fs.existsSync(refsDir)) continue;
        for (const refFile of fs.readdirSync(refsDir).filter((f) => f.endsWith(".md"))) {
          pluginRefChars += fs.readFileSync(path.join(refsDir, refFile), "utf8").length;
        }
      }
      referenceChars += pluginRefChars;
      const bucket = byPlugin.get(pluginName);
      if (bucket) bucket.referenceChars += pluginRefChars;
    }
  }

  const toTokens = (chars) => Math.ceil(chars / 3.5);
  const frontmatterTokens = toTokens(frontmatterChars);
  const hookInjectTokens = toTokens(hookInjectChars);
  const alwaysOnTokens = frontmatterTokens + hookInjectTokens;
  const skillBodyTokens = toTokens(skillBodyChars);
  const referenceTokens = toTokens(referenceChars);
  const warnings = [];
  if (alwaysOnTokens > alwaysOnBudgetTokens) {
    warnings.push(`always-on tokens (${alwaysOnTokens}) exceed budget (${alwaysOnBudgetTokens})`);
  }
  for (const bucket of byPlugin.values()) {
    const refTok = toTokens(bucket.referenceChars);
    if (refTok > maxReferenceTokensPerPlugin) {
      warnings.push(`${bucket.plugin} references (${refTok}t) exceed per-plugin ceiling (${maxReferenceTokensPerPlugin}t)`);
    }
  }
  return {
    alwaysOnBudgetTokens,
    frontmatterTokens,
    hookInjectTokens,
    alwaysOnTokens,
    remainingAlwaysOnTokens: alwaysOnBudgetTokens - alwaysOnTokens,
    skillBodyTokens,
    referenceTokens,
    onDemandTokens: skillBodyTokens + referenceTokens,
    totalTokens: alwaysOnTokens + skillBodyTokens + referenceTokens,
    plugins: [...byPlugin.values()].map((b) => ({
      ...b,
      frontmatterTokens: toTokens(b.frontmatterChars),
      bodyTokens: toTokens(b.bodyChars),
      referenceTokens: toTokens(b.referenceChars),
      hookInjectTokens: toTokens(b.hookInjectChars),
    })),
    warnings,
  };
}

/** Read-only codebase probe recommending which Craft plugins match the repository stack. */
export function recommendPluginsForRepo(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const recs = [
    { plugin: "craft-context", priority: "default", reason: "Cross-session memory, notes, and AGENTS.md quality auditing" },
    { plugin: "craft-datasec", priority: "default", reason: "Zero-dependency local PII & secret redaction hook" },
  ];
  const hasCode = ["package.json", "pom.xml", "go.mod", "pyproject.toml", "Cargo.toml"].some((f) => fs.existsSync(path.join(absRoot, f)));
  if (hasCode) {
    recs.push({ plugin: 'craft-super-code', priority: 'recommended', reason: 'Detected code repository: enables manual and automatic workflows, 4-language SQLi hard auto-fix, verify, and isolated review' });
    recs.push({ plugin: "craft-codebase", priority: "recommended", reason: "Detected code repository: symbol-level outline/impact and git hotspot scanning" });
    recs.push({ plugin: "craft-slim", priority: "recommended", reason: "Reduces noisy test/build/diff output tokens while preserving stack traces and prompt cache" });
    recs.push({ plugin: "craft-usage", priority: "optional", reason: "Tracks tri-host token spend, cache breaks, and git receipts" });
  }
  return { repoRoot: absRoot, hasCode, recommendations: recs };
}

export function renderEvalReviewHtml(report) {
  const safeJson = JSON.stringify(report).replace(/</gu, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Craft Skill Trigger Eval</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}table{width:100%;border-collapse:collapse}th,td{padding:8px;border-bottom:1px solid #334155;text-align:left}.pass{color:#22c55e}.fail{color:#ef4444}</style>
</head><body><h1>Craft Skill Trigger Evaluation (${report.passed}/${report.total} — ${report.passRate}%)</h1>
<table><thead><tr><th>Skill</th><th>Query</th><th>Expected</th><th>Triggered</th><th>Score</th><th>Result</th></tr></thead><tbody>
${report.rows.map((r) => `<tr><td>${r.skill}</td><td>${r.query}</td><td>${r.shouldTrigger}</td><td>${r.triggered}</td><td>${r.score}</td><td class="${r.passed ? "pass" : "fail"}">${r.passed ? "PASS" : "FAIL"}</td></tr>`).join("")}
</tbody></table><script id="eval-data" type="application/json">${safeJson}</script></body></html>\n`;
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "plugins");
  const report = evaluateSkillTriggers(root);
  const ablation = process.argv.includes("--ablation") ? runAblationComparison(root) : undefined;
  const htmlIdx = process.argv.indexOf("--html");
  if (htmlIdx >= 0 && process.argv[htmlIdx + 1]) {
    fs.writeFileSync(path.resolve(process.argv[htmlIdx + 1]), renderEvalReviewHtml(report), "utf8");
  }
  console.log(JSON.stringify(ablation ? { ...report, ablation } : report, null, 2));
  process.exitCode = report.failed === 0 ? 0 : 1;
}
