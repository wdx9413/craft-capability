import fs from "node:fs";
import path from "node:path";
import { resolveHostLogRoots } from "./transcripts.ts";
import { resolveAntigravityLogRoots } from "./antigravity-transcripts.ts";

type Host = "all" | "codex" | "claude" | "antigravity";
interface Session { file: string; time: number; source: "event" | "mtime" }

function inspect(file: string, project?: string): Session | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const { size, mtimeMs } = fs.fstatSync(fd);
    const chunk = 65536;
    const offsets = size > chunk ? [0, Math.max(chunk, size - chunk)] : [0];
    let valid = false, matched = !project, time = 0;
    for (const pos of offsets) {
      const buf = Buffer.alloc(chunk);
      const lines = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, chunk, pos)).split("\n");
      for (const line of lines) {
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (!obj || !(obj.type || obj.message || obj.stepType)) continue;
        valid = true;
        const cwd = obj.cwd ?? obj.payload?.cwd;
        if (project && typeof cwd === "string" && path.resolve(project) === path.resolve(cwd)) matched = true;
        const timestamp = obj.timestamp ?? obj.createdAt;
        const t = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
        if (Number.isFinite(t)) time = Math.max(time, t);
      }
    }
    if (valid && matched) return { file, time: time || mtimeMs, source: time ? "event" : "mtime" };
  } finally { fs.closeSync(fd); }
}

export function findLatestSessionFile(host: Host, env = process.env as Record<string,string|undefined>, project?: string) {
  const roots = { ...resolveHostLogRoots(env), antigravity: resolveAntigravityLogRoots(env) };
  let latest: Session | undefined;
  for (const [name, dirs] of Object.entries(roots)) {
    if (host !== "all" && host !== name) continue;
    const stack = [...dirs];
    while (stack.length) {
      const dir = stack.pop()!;
      if (!fs.existsSync(dir)) continue;
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, item.name);
        if (item.isDirectory()) stack.push(file);
        if (!item.isFile() || !item.name.endsWith(".jsonl") || (name === "antigravity" && item.name !== "transcript.jsonl")) continue;
        const candidate = inspect(file, project);
        if (candidate && (!latest || candidate.time > latest.time)) latest = candidate;
      }
    }
  }
  return latest;
}
