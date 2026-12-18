import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface GitReceiptSummary {
  readonly repoRoot: string;
  readonly repoLabel: string;
  readonly isRepo: boolean;
  readonly gitUnavailable: boolean;
  readonly commitsWithOurWork: number | null;
  readonly totalAuthorCommits: number | null;
  readonly gitActiveDayOverlap: number | null;
  readonly activeDaysInWindow: number;
  readonly matchedCommitShas: readonly string[];
  readonly footnotes: readonly string[];
}

export interface CollectGitReceiptOptions {
  readonly days: number;
  readonly touchedFiles?: readonly string[];
  readonly activeDates?: readonly string[];
  readonly author?: string;
}

function runGit(repoRoot: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout || "",
    stderr: res.stderr || res.error?.message || "",
  };
}

/** Sanitize directory/repo labels as inert display data (prompt-injection safe). */
export function sanitizeRepoLabel(rawPath: string): string {
  const base = path.basename(path.resolve(rawPath)) || "workspace";
  return base.replace(/[\r\n\t<>`]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 80) || "workspace";
}

/**
 * Cross-reference local git history for honest impact attribution (inspired by Claude `receipts`):
 * - Distinguishes `gitUnavailable: true` (tool error -> render `?`) from honest zero (`commitsWithOurWork: 0`).
 * - De-duplicates commits by SHA across worktrees.
 * - Counts commits authored by the local git user; when `touchedFiles` is supplied,
 *   requires intersection with touched files so automated bots/crons are excluded.
 */
export function collectGitReceipt(repoRoot: string, options: CollectGitReceiptOptions): GitReceiptSummary {
  const absRoot = path.resolve(repoRoot);
  const repoLabel = sanitizeRepoLabel(absRoot);
  const footnotes = [
    "commitsWithOurWork 按提交 SHA 去重；跨 worktree 或跨项目的 session/activeDays 不可直接逐行相加。",
    "仅统计本地 git 历史（零网络请求）；gitUnavailable=true 时以 `?` 表示未知而非 0。",
  ];

  if (!fs.existsSync(absRoot)) {
    return {
      repoRoot: absRoot,
      repoLabel,
      isRepo: false,
      gitUnavailable: true,
      commitsWithOurWork: null,
      totalAuthorCommits: null,
      gitActiveDayOverlap: null,
      activeDaysInWindow: 0,
      matchedCommitShas: [],
      footnotes,
    };
  }

  const probe = runGit(absRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!probe.ok) {
    const notRepo = /not a git repository/iu.test(probe.stderr);
    return {
      repoRoot: absRoot,
      repoLabel,
      isRepo: false,
      gitUnavailable: !notRepo,
      commitsWithOurWork: null,
      totalAuthorCommits: null,
      gitActiveDayOverlap: null,
      activeDaysInWindow: 0,
      matchedCommitShas: [],
      footnotes,
    };
  }

  const author = options.author || runGit(absRoot, ["config", "user.email"]).stdout.trim() || runGit(absRoot, ["config", "user.name"]).stdout.trim();
  const sinceArg = `--since=${Math.max(1, options.days)} days ago`;
  const logArgs = ["log", sinceArg, "--name-only", "--format=@@COMMIT@@%H|%ad", "--date=short"];
  if (author) logArgs.push(`--author=${author}`);
  const logRes = runGit(absRoot, logArgs);
  if (!logRes.ok) {
    return {
      repoRoot: absRoot,
      repoLabel,
      isRepo: true,
      gitUnavailable: true,
      commitsWithOurWork: null,
      totalAuthorCommits: null,
      gitActiveDayOverlap: null,
      activeDaysInWindow: 0,
      matchedCommitShas: [],
      footnotes,
    };
  }

  const touchedSet = options.touchedFiles && options.touchedFiles.length > 0
    ? new Set(options.touchedFiles.map((f) => f.replace(/\\/gu, "/").replace(/^\.\//u, "")))
    : null;
  const activeDateSet = options.activeDates && options.activeDates.length > 0 ? new Set(options.activeDates) : null;

  const seenAuthorShas = new Set<string>();
  const matchedShas = new Set<string>();
  const matchedDates = new Set<string>();

  let curSha = "";
  let curDate = "";
  let curFiles: string[] = [];

  const flush = () => {
    if (!curSha) return;
    seenAuthorShas.add(curSha);
    const hit = !touchedSet || curFiles.some((f) => touchedSet.has(f));
    if (hit) {
      matchedShas.add(curSha);
      if (curDate) matchedDates.add(curDate);
    }
    curSha = "";
    curDate = "";
    curFiles = [];
  };

  for (const rawLine of logRes.stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("@@COMMIT@@")) {
      flush();
      const [sha, date] = line.slice("@@COMMIT@@".length).split("|");
      curSha = (sha || "").trim();
      curDate = (date || "").trim();
    } else {
      curFiles.push(line.replace(/\\/gu, "/"));
    }
  }
  flush();

  const overlap = activeDateSet
    ? [...matchedDates].filter((d) => activeDateSet.has(d)).length
    : matchedDates.size;

  return {
    repoRoot: absRoot,
    repoLabel,
    isRepo: true,
    gitUnavailable: false,
    commitsWithOurWork: matchedShas.size,
    totalAuthorCommits: seenAuthorShas.size,
    gitActiveDayOverlap: overlap,
    activeDaysInWindow: matchedDates.size,
    matchedCommitShas: [...matchedShas],
    footnotes,
  };
}
