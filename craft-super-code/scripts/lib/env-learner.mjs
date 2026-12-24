/**
 * Machine-local build environment auto-detection and failure self-healing for `craft-verify`.
 *
 * Persists learned `JAVA_HOME` and Maven Aether/offline flags into
 * `~/.craft_data/projects/<slug>/env.json` (never inside git repos, shared across worktrees).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readEnvProfile, writeEnvProfile } from "../../../shared/project-anchor.mjs";

const AETHER_FLAGS = [
  "-Daether.remoteRepositoryFilter.prefixes=false",
  "-Daether.remoteRepositoryFilter.groupId=false",
];

/** Extract target Java major version from `pom.xml` if declared. */
export function parsePomJavaVersion(repoRoot) {
  const pomPath = path.join(repoRoot, "pom.xml");
  if (!fs.existsSync(pomPath)) return null;
  try {
    const pom = fs.readFileSync(pomPath, "utf8");
    const m = pom.match(/<(?:java\.version|maven\.compiler\.release|maven\.compiler\.source|maven\.compiler\.target)>\s*([0-9.]+)\s*<\//iu);
    if (!m) return null;
    const raw = m[1].trim();
    return raw.startsWith("1.") ? raw.slice(2) : raw.split(".")[0];
  } catch {
    return null;
  }
}

/** Resolve local `JAVA_HOME` for a requested major version (macOS `java_home` helper). */
export function resolveJavaHomeForVersion(version, execSyncFn = spawnSync) {
  if (!version || process.platform !== "darwin") return null;
  const res = execSyncFn("/usr/libexec/java_home", ["-v", String(version)], {
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  const dir = String(res.stdout || "").trim();
  return dir && fs.existsSync(dir) ? dir : null;
}

function appendMavenArgs(cmd, args) {
  if (!/^mvn\b/u.test(cmd.trim()) || !args.length) return cmd;
  const missing = args.filter((flag) => !cmd.includes(flag));
  if (missing.length === 0) return cmd;
  return cmd.replace(/^mvn\b/u, `mvn ${missing.join(" ")}`);
}

/** Apply cached/probed `env.json` settings (JDK & learned Maven flags) to verify commands. */
export function prepareVerifyEnv(repoRoot, commands, options = {}) {
  const hasMaven = commands.some((c) => /^mvn\b/u.test(c.trim()));
  if (!hasMaven) return { commands, extraEnv: {}, envNotes: [] };

  const { env: cached } = readEnvProfile(repoRoot, options);
  const extraEnv = {};
  const envNotes = [];
  const pomVersion = parsePomJavaVersion(repoRoot);

  // Respect caller's explicit JAVA_HOME; otherwise match pom.xml version & verify path exists.
  if (!(options.processEnv ?? process.env).JAVA_HOME) {
    const cachedHome = cached?.java?.javaHome;
    const cachedVer = cached?.java?.version;
    if (cachedHome && fs.existsSync(cachedHome) && (!pomVersion || !cachedVer || cachedVer === pomVersion)) {
      extraEnv.JAVA_HOME = cachedHome;
    } else if (pomVersion) {
      const detected = (options.resolveJavaHome ?? resolveJavaHomeForVersion)(pomVersion);
      if (detected) {
        extraEnv.JAVA_HOME = detected;
        writeEnvProfile(repoRoot, { java: { version: pomVersion, javaHome: detected, source: "auto-probed" } }, options);
        envNotes.push(`env_java(${pomVersion})`);
      }
    }
  }

  let nextCommands = commands;
  const learnedArgs = [
    ...(cached?.maven?.offline ? ["-o"] : []),
    ...(Array.isArray(cached?.maven?.extraArgs) ? cached.maven.extraArgs : []),
  ];
  if (learnedArgs.length > 0) {
    nextCommands = commands.map((c) => appendMavenArgs(c, learnedArgs));
  }
  return { commands: nextCommands, extraEnv, envNotes };
}

/** Inspect a failed Maven log and propose one targeted self-healing retry if recognized. */
export function detectMavenRetryAction(cmd, rawLog, repoRoot, options = {}) {
  if (!/^mvn\b/u.test(String(cmd || "").trim())) return null;
  const log = String(rawLog || "");

  if (/remoteRepositoryFilter|filtered out by remote repository filter|prefix(?:es)?\s+filter/iu.test(log)) {
    const patched = appendMavenArgs(cmd, AETHER_FLAGS);
    if (patched !== cmd) {
      return {
        kind: "aether_filter",
        command: patched,
        extraEnv: {},
        patch: { maven: { extraArgs: AETHER_FLAGS, learnedReason: "remoteRepositoryFilter", verifiedAt: new Date().toISOString() } },
      };
    }
  }

  const m2Repo = path.join(options.homeDir || os.homedir(), ".m2", "repository");
  if (/(?:UnknownHostException|Connect timed out|Network is unreachable|Connection refused|Cannot access .* in offline mode)/iu.test(log)
      && fs.existsSync(m2Repo) && !/\s-o(?:\s|$)/u.test(cmd)) {
    const patched = appendMavenArgs(cmd, ["-o", ...AETHER_FLAGS]);
    if (patched !== cmd) {
      return {
        kind: "offline_retry",
        command: patched,
        extraEnv: {},
        patch: { maven: { offline: true, extraArgs: AETHER_FLAGS, learnedReason: "offline_m2", verifiedAt: new Date().toISOString() } },
      };
    }
  }

  if (/Unsupported class file major version|invalid target release|release version \d+ not supported/iu.test(log)) {
    const version = parsePomJavaVersion(repoRoot);
    const javaHome = version ? (options.resolveJavaHome ?? resolveJavaHomeForVersion)(version) : null;
    if (javaHome && javaHome !== (options.currentJavaHome || process.env.JAVA_HOME)) {
      return {
        kind: `java_home_${version}`,
        command: cmd,
        extraEnv: { JAVA_HOME: javaHome },
        patch: { java: { version, javaHome, source: "learned-from-verify" } },
      };
    }
  }
  return null;
}
