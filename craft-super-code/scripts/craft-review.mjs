#!/usr/bin/env node
/**
 * craft-review — Isolated heterogeneous high-risk Diff Review CLI.
 *
 * Strictly bounds input to:
 *   1) `git diff --unified=5` (byte-capped)
 *   2) Changed function/class signatures extracted from diff hunks
 *   3) 3-5 sentence requirement summary (`--req`)
 *
 * Runs `craft-datasec` redaction before any outbound model call, reads model
 * configuration via `craft-common-settings` / `.craft/config.yaml` / env, and
 * enforces the 5 high-risk defect categories + style negative list + `LGTM`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import { normalizeModelConfigs } from "craft-common-settings/model-config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { recordTrace } from "craft-common-base/trace";
import { LocalJsonSettingsSource } from "craft-common-settings/settings-source";
import { Sanitizer, enabledBuiltinRules } from "@craft/capability-datasec/rules";

const REVIEW_REDACTION_RULES = enabledBuiltinRules("phone,email,api_key,password,jwt,private_key");

function redactOutboundText(input) {
  const sanitizer = new Sanitizer(REVIEW_REDACTION_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`);
  return { text: sanitizer.text(input), count: sanitizer.count };
}

export const DEFAULT_MAX_DIFF_BYTES = 48_000;

export const HIGH_RISK_SYSTEM_PROMPT = [
  "You are an isolated high-risk code reviewer with zero conversation history.",
  "ONLY report concrete bugs in these 5 high-risk categories:",
  "1. Null/empty/boundary omissions",
  "2. Unclosed resources, connections, streams, or handles",
  "3. Concurrency races, lock ordering, or non-atomic state transitions",
  "4. Swallowed or silenced exceptions/errors",
  "5. Breaking backward compatibility of existing public APIs/contracts",
  "STRICT NEGATIVE LIST: NEVER comment on variable naming taste, blank lines, formatting, comment style, or subjective refactors.",
  "If none of the 5 high-risk defects exist, reply with the exact single word: LGTM",
].join("\n");

export function parseReviewArgs(argv) {
  const args = {
    root: process.cwd(),
    base: null,
    staged: false,
    req: "",
    model: null,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") args.root = argv[++i] || "";
    else if (arg === "--base") args.base = argv[++i] || "";
    else if (arg === "--staged") args.staged = true;
    else if (arg === "--req") args.req = argv[++i] || "";
    else if (arg === "--model") args.model = argv[++i] || "";
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (args.staged && args.base) throw new Error("--base and --staged are mutually exclusive");
  return args;
}

/** Extract concise changed symbol/signature headers from unified diff hunk headers & added lines. */
export function extractSignaturesFromDiff(diffText) {
  const signatures = new Set();
  const sigRe = /^\+?\s*(?:export\s+)?(?:public|private|protected|async|static|func|def|function|class|interface|type|record|enum)\b[^\n{;]{3,140}/u;
  for (const line of String(diffText || "").split("\n")) {
    const hunk = line.match(/^@@ [^@]+ @@\s*(.+)$/u);
    if (hunk && hunk[1].trim()) {
      signatures.add(hunk[1].trim());
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++") && sigRe.test(line)) {
      signatures.add(line.slice(1).trim());
    }
  }
  return [...signatures].slice(0, 30);
}

/** Collect bounded `git diff --unified=5` from repoRoot. */
export function collectUnifiedDiff(repoRoot, options = {}) {
  const gitArgs = ["diff", "--unified=5"];
  if (options.staged) gitArgs.push("--staged");
  else if (options.base) gitArgs.push(`${options.base}...HEAD`);
  const res = spawnSync("git", gitArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? "/dev/null" },
  });
  if (res.error || res.status !== 0) {
    throw new Error(`git diff failed: ${(res.stderr || res.error?.message || "unknown error").trim()}`);
  }
  return res.stdout || "";
}

/** Build the strictly bounded, datasec-redacted isolated review prompt packet. */
export function buildReviewPacket({ diff, requirement, maxDiffBytes = DEFAULT_MAX_DIFF_BYTES }) {
  const rawDiff = String(diff || "");
  const truncated = Buffer.byteLength(rawDiff, "utf8") > maxDiffBytes;
  const boundedDiff = truncated ? `${Buffer.from(rawDiff).subarray(0, maxDiffBytes).toString("utf8").replace(/\uFFFD$/u, "")}\n... [diff truncated at ${maxDiffBytes} bytes]` : rawDiff;
  const signatures = extractSignaturesFromDiff(boundedDiff);
  const reqSummary = String(requirement || "").trim().split(/\r?\n/u).slice(0, 5).join("\n");

  const rawUserPrompt = [
    "### Requirement (3-5 lines)",
    reqSummary || "(not provided)",
    "",
    "### Core Signatures",
    signatures.length > 0 ? signatures.map((s) => `- ${s}`).join("\n") : "(none detected)",
    "",
    "### Unified Diff (--unified=5)",
    boundedDiff,
  ].join("\n");

  const redacted = redactOutboundText(rawUserPrompt);
  return {
    systemPrompt: HIGH_RISK_SYSTEM_PROMPT,
    userPrompt: redacted.text,
    redactionCount: redacted.count,
    signatures: signatures.map(signature => redactOutboundText(signature).text),
    truncated,
  };
}

/** Resolve review model endpoint from `.craft/config.yaml`, `craft-common-settings`, or env. */
export function resolveReviewModel(repoRoot, requestedModel, env = process.env) {
  const craftCfg = loadCraftConfig(repoRoot).review;
  const baseUrl = env.CRAFT_REVIEW_BASE_URL || craftCfg.baseUrl;
  const model = requestedModel || env.CRAFT_REVIEW_MODEL || craftCfg.model;
  const protocol = env.CRAFT_REVIEW_PROTOCOL === "anthropic" || craftCfg.protocol === "anthropic"
    ? "anthropic"
    : "openai-compatible";
  const apiKeyEnv = env.CRAFT_REVIEW_API_KEY_ENV || craftCfg.apiKeyEnv || (protocol === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY");

  if (baseUrl && model) {
    return { protocol, baseUrl: baseUrl.replace(/\/+$/u, ""), model, apiKeyEnv, apiKey: env[apiKeyEnv] || "" };
  }

  const file = path.join(env.HOME || homedir(), ".craft_data", "settings.json");
  const settings = new LocalJsonSettingsSource(file).loadSync();
  const list = Array.isArray(settings?.models) ? settings.models : [];
  // Never redirect a named review to another provider or infer a remote URL.
  if (!model && list.length !== 1) return null;
  const selected = model ? list.find(entry => entry?.id === model || entry?.model === model) : list[0];
  if (selected?.baseUrl && selected.model) {
    const [chosen] = normalizeModelConfigs([selected]);
    return {
      protocol: chosen.protocol,
      baseUrl: chosen.baseUrl,
      model: chosen.model,
      apiKeyEnv: chosen.apiKeyEnv,
      apiKey: chosen.apiKey || env[chosen.apiKeyEnv] || "",
    };
  }
  return null;
}

async function defaultTransport(endpoint, packet) {
  const isAnthropic = endpoint.protocol === "anthropic";
  const url = isAnthropic ? `${endpoint.baseUrl}/v1/messages` : `${endpoint.baseUrl}/chat/completions`;
  const headers = isAnthropic
    ? { "content-type": "application/json", "x-api-key": endpoint.apiKey, "anthropic-version": "2023-06-01" }
    : { "content-type": "application/json", ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) };
  const body = isAnthropic
    ? { model: endpoint.model, max_tokens: 1024, system: packet.systemPrompt, messages: [{ role: "user", content: packet.userPrompt }] }
    : { model: endpoint.model, temperature: 0, messages: [{ role: "system", content: packet.systemPrompt }, { role: "user", content: packet.userPrompt }] };

  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`review API HTTP ${res.status}`);
  const data = await res.json();
  if (isAnthropic) return String(data?.content?.[0]?.text || "").trim();
  return String(data?.choices?.[0]?.message?.content || "").trim();
}

export async function runReview(options, deps = {}) {
  const started = performance.now();
  const repoRoot = path.resolve(options.root);
  const diff = deps.diff !== undefined ? deps.diff : collectUnifiedDiff(repoRoot, options);
  const diffLines = diff ? diff.split("\n").length : 0;
  if (!diff.trim()) {
    recordTrace({ plugin: "craft-super-code", cmd: "review", outcome: "skipped", durationMs: performance.now() - started, repoRoot, metrics: { diff_lines: 0, verdict: "EMPTY" } });
    return { exitCode: 2, verdict: "EMPTY", text: "craft-review: empty diff. Check --staged, --base or untracked files.", redactionCount: 0 };
  }
  const craftCfg = loadCraftConfig(repoRoot).review;
  const packet = buildReviewPacket({
    diff,
    requirement: options.req,
    maxDiffBytes: craftCfg.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
  });

  if (options.dryRun) {
    recordTrace({
      plugin: "craft-super-code",
      cmd: "review",
      outcome: "ok",
      durationMs: performance.now() - started,
      repoRoot,
      metrics: { diff_lines: diffLines, redaction_count: packet.redactionCount, truncated: packet.truncated, dry_run: true, verdict: "DRY_RUN" },
    });
    return {
      exitCode: 0,
      verdict: "DRY_RUN",
      redactionCount: packet.redactionCount,
      signatures: packet.signatures,
      text: `${packet.systemPrompt}\n\n---\n${packet.userPrompt}`,
    };
  }

  if (packet.truncated) {
    recordTrace({ plugin: "craft-super-code", cmd: "review", outcome: "skipped", durationMs: performance.now() - started, repoRoot, metrics: { diff_lines: diffLines, verdict: "TRUNCATED" } });
    return { exitCode: 2, verdict: "TRUNCATED", text: "craft-review: diff exceeds max_diff_bytes. Split the change or adjust the review limit.", redactionCount: packet.redactionCount };
  }

  const endpoint = deps.endpoint !== undefined ? deps.endpoint : resolveReviewModel(repoRoot, options.model);
  if (!endpoint) {
    recordTrace({
      plugin: "craft-super-code",
      cmd: "review",
      outcome: "error",
      durationMs: performance.now() - started,
      repoRoot,
      metrics: { diff_lines: diffLines, verdict: "UNCONFIGURED" },
    });
    return {
      exitCode: 2,
      verdict: "UNCONFIGURED",
      redactionCount: packet.redactionCount,
      text: "craft-review: no review model configured (.craft/config.yaml review.* or ~/.craft_data/settings.json)",
    };
  }

  const transport = deps.transport ?? defaultTransport;
  const reply = await transport(endpoint, packet);
  const isLgtm = reply.trim() === "LGTM";
  recordTrace({
    plugin: "craft-super-code",
    cmd: "review",
    outcome: isLgtm ? "ok" : "fail",
    durationMs: performance.now() - started,
    repoRoot,
    metrics: {
      diff_lines: diffLines,
      redaction_count: packet.redactionCount,
      truncated: packet.truncated,
      model: endpoint.model,
      verdict: isLgtm ? "LGTM" : "FINDINGS",
    },
  });
  return {
    exitCode: isLgtm ? 0 : 1,
    verdict: isLgtm ? "LGTM" : "FINDINGS",
    model: endpoint.model,
    redactionCount: packet.redactionCount,
    text: reply.trim() || "craft-review: empty response from review model",
  };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseReviewArgs(argv);
  } catch (error) {
    process.stderr.write(`craft-review: ${error.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write("Usage: craft-review [--root DIR] [--base REF|--staged] [--req TEXT] [--model ID] [--dry-run] [--json]\n");
    return 0;
  }
  const result = await runReview(options);
  process.stdout.write(`${options.json ? JSON.stringify(result, null, 2) : result.text}\n`);
  return result.exitCode;
}

const invokedDirectly = fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = await main();
}
