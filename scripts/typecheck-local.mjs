#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tscJs = path.join(root, "node_modules", "typescript", "bin", "tsc");
const dirs = process.argv.slice(2).length ? process.argv.slice(2) : ["craft-codebase", "craft-context", "craft-datasec", "craft-usage"];
for (const dir of dirs) {
  const res = spawnSync(process.execPath, [tscJs, "-p", path.join(root, dir, "tsconfig.json"), "--noEmit"], {
    cwd: root, stdio: "inherit", windowsHide: true,
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
  console.log(`TYPECHECK OK | ${dir}`);
}
