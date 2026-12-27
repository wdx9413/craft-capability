#!/usr/bin/env node
/** craft-trust — manage repository-configuration trust and policy-edit grants. */
import fs from "node:fs";
import path from "node:path";
import { cliMain, commandDigest, digestFiles, digestValue, reviewDigest } from "./trust.mjs";
import { loadCraftConfig, resolveVerifyPlan } from "../craft-super-code/scripts/lib/verify-plan.mjs";
import { getCustomRulesStatus } from "../craft-datasec/custom-rules.ts";
import { securityRuleSnapshot } from "../craft-super-code/scripts/lib/security-patterns.mjs";

function inspectDigest(root, kind, mode, checkAllScripts) {
  if (kind === "datasec-custom-rules") return getCustomRulesStatus(root, {}).digest;
  if (kind === "quality-gate") {
    const { checks } = JSON.parse(fs.readFileSync(path.join(root, ".super-code", "policy.json"), "utf8"));
    return checks && commandDigest(root, kind, checks);
  }
  const config = loadCraftConfig(root);
  if (kind === "verify-commands") return resolveVerifyPlan(root, mode, null, config, checkAllScripts).digest;
  if (kind === "review-endpoint") return config.review.baseUrl && reviewDigest(config);
  if (kind === "lsp") return config.codebase.lsp && digestValue(config.codebase.lsp);
  return securityRuleSnapshot(root)?.digest ?? (config.sourcePath && digestFiles([config.sourcePath]));
}

try {
  const result = cliMain(process.argv.slice(2), inspectDigest);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`craft-trust: ${error && error.message ? error.message : error}\n`);
  process.exitCode = 2;
}
