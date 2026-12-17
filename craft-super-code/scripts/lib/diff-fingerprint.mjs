import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

/**
 * Compute a stable short fingerprint of current source changes in a Git repo
 * (tracked diff vs HEAD + non-scratch porcelain status) so review receipts
 * automatically invalidate when code changes after review.
 */
export function computeWorkspaceDiffFingerprint(root) {
  const status = spawnSync("git", ["status", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  if (status.status !== 0) return null;
  const changed = status.stdout
    .split(/\r?\n/u)
    .filter((line) => line.length >= 4)
    .filter((line) => !/^(?:\.craft|\.super-code|\.scratch)\//u.test(line.slice(3).trim()));
  if (changed.length === 0) return null;
  const diff = spawnSync("git", ["diff", "HEAD", "--unified=0"], {
    cwd: root,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return createHash("sha256")
    .update(changed.join("\n"))
    .update("\0")
    .update(diff.stdout || "")
    .digest("hex")
    .slice(0, 16);
}
