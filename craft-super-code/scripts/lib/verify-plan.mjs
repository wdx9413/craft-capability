/** Resolve the same read-only verification plan for craft-trust and craft-verify. */
import fs from "node:fs";
import path from "node:path";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { commandDigest } from "../../../shared/trust.mjs";
import { findRuntimeFile } from "./runtime-paths.mjs";

export { loadCraftConfig };
const CHECKS = ["lint", "typecheck", "build", "test"];

export function detectDefaultCommands(root) {
  const exists = (file) => fs.existsSync(path.join(root, file));
  if (exists("pom.xml")) {
    const pom = fs.readFileSync(path.join(root, "pom.xml"), "utf8");
    return /<skipTests>\s*true\s*<\/skipTests>/iu.test(pom) ? ["mvn test -DskipTests=false"] : ["mvn test"];
  }
  if (exists("gradlew")) return ["./gradlew test"];
  if (exists("build.gradle") || exists("build.gradle.kts")) return ["gradle test"];
  if (exists("go.mod")) return ["go test ./..."];
  if (exists("pyproject.toml") || exists("pytest.ini")) return ["pytest -q"];
  return packageCommands(root, ["test"]);
}

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function usable(value) {
  return typeof value === "string" && value.trim() && !value.trim().startsWith("#");
}

function packageCommands(root, keys) {
  const scripts = readJson(path.join(root, "package.json"))?.scripts;
  return keys.filter((key) => usable(scripts?.[key])).map((key) => key === "test" ? "npm test" : `npm run ${key}`);
}

export function resolveVerifyPlan(root, mode = "all", explicitCmd, config = loadCraftConfig(root), checkAllScripts = false) {
  if (explicitCmd) return { commands: [explicitCmd], source: "cli", digest: null, requiresTrust: false };
  if (mode !== "all" && !CHECKS.includes(mode)) throw new Error("invalid verify mode");
  const plan = (source, commands, files) => ({
    source, commands, requiresTrust: commands.length > 0,
    digest: commands.length ? commandDigest(root, "verify-commands", { source, commands }, files) : null,
  });
  const keys = mode === "all" ? CHECKS : [mode];
  const verify = config.verify || {};
  const configured = mode === "all" && Array.isArray(verify.all) && verify.all.length
    ? verify.all.filter(usable) : keys.map((key) => verify[key]).filter(usable);
  if (configured.length) return plan("repo-config", configured, config.sourcePath ? [config.sourcePath] : []);

  const checks = readJson(path.join(root, ".super-code", "policy.json"))?.checks;
  const policyModes = mode === "all" ? ["fast", "full"] : [mode];
  const policyCommands = policyModes.flatMap((key) => Array.isArray(checks?.[key]) ? checks[key].filter(usable) : []);
  if (policyCommands.length) return plan("repo-policy", policyCommands.map((cmd) => cmd.trim()));

  const file = findRuntimeFile(root, "profile.json");
  const profile = fs.existsSync(file) ? file : path.join(root, ".craft", "profile.json");
  const cached = readJson(profile)?.commands;
  const fromProfile = keys.map((key) => cached?.[key]).filter(usable);
  if (fromProfile.length) return plan("profile", fromProfile, [profile]);

  if ((mode === "all" && checkAllScripts) || (mode !== "all" && mode !== "test")) {
    const scripts = packageCommands(root, keys);
    if (scripts.length || mode !== "all") return plan("package-scripts", scripts);
  }
  return plan("detected", detectDefaultCommands(root));
}
