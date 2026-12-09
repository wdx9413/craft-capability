#!/usr/bin/env node
/**
 * Super Code loop-tick MCP bridge (approach A: stdio MCP bridge).
 *
 * Spawns `craft-mcp` as a stdio JSON-RPC subprocess and exposes a tiny wrapper
 * around `craft_loop_tick`. The Stop hook uses this instead of touching
 * `.super-code/loop/state.json` directly: every loop tick drives the workflow
 * graph inside Craft's governed MCP surface.
 *
 * Usage (as a module):
 *   import { loopTick } from './hooks/loop-tick-bridge.mjs';
 *   const result = await loopTick({ runId, action: 'tick', root });
 *
 * Or standalone:
 *   node hooks/loop-tick-bridge.mjs tick <run_id> [root]
 *   node hooks/loop-tick-bridge.mjs done <run_id> [root]
 *   node hooks/loop-tick-bridge.mjs stop <run_id> [root]
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Locate the Craft MCP server that owns `craft_loop_tick`.
 *
 * `CRAFT_MCP_BIN` wins outright. Otherwise resolve from this file's own
 * location, not the caller's cwd: an installed plugin runs with the Host's
 * working directory, where `./craft/dist/bin/craft-mcp.js` does not exist.
 * The candidates cover the marketplace checkout, the per-Host plugin caches
 * (which insert a version directory), and the two dev-checkout layouts.
 */
function resolveCraftMcp() {
  if (process.env.CRAFT_MCP_BIN) return process.env.CRAFT_MCP_BIN;
  const here = path.dirname(fileURLToPath(import.meta.url)); // <plugin>/hooks
  const pluginRoot = path.resolve(here, "..");
  const candidates = [
    // Marketplace checkout / Antigravity: all plugins are direct siblings.
    path.join(pluginRoot, "..", "craft-context", "dist", "plugin", "craft-mcp.cjs"),
    // Claude/Codex plugin caches: <root>/<plugin>/<version>/dist/plugin/...
    ...versionedSiblingCandidates(pluginRoot),
    // Dev checkout: craft/plugins/craft-super-code -> craft/dist/bin for the
    // in-repo plugin, or craft-capability/craft-super-code -> ../craft for the
    // authored pack.
    path.join(pluginRoot, "..", "..", "dist", "bin", "craft-mcp.js"),
    path.join(pluginRoot, "..", "..", "craft", "dist", "bin", "craft-mcp.js"),
    // Last resort: the historical cwd-relative layout.
    path.join(process.cwd(), "craft", "dist", "bin", "craft-mcp.js"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function versionedSiblingCandidates(pluginRoot) {
  // pluginRoot = <marketplace>/<plugin>/<version>; siblings share the version dir's parent.
  const marketplaceRoot = path.resolve(pluginRoot, "..", "..");
  const contextRoot = path.join(marketplaceRoot, "craft-context");
  if (!existsSync(contextRoot)) return [];
  try {
    return readdirSync(contextRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(contextRoot, entry.name, "dist", "plugin", "craft-mcp.cjs"));
  } catch {
    return [];
  }
}

const CRAFT_MCP = path.resolve(resolveCraftMcp());

const SURFACE = process.env.CRAFT_MCP_SURFACE ?? "full";

/** One MCP session. Lazily spawned on first use. */
class McpSession {
  #proc = null;
  #pending = new Map();
  #buffer = "";
  #id = 0;
  #started = null;

  #ensure() {
    if (this.#started) return this.#started;
    this.#started = (async () => {
      const proc = spawn(process.execPath, [CRAFT_MCP, "--surface", SURFACE], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CRAFT_STORAGE_OWNER: "runtime" },
      });
      this.#proc = proc;

      let stderrBuf = "";
      proc.stderr?.on("data", (d) => { stderrBuf += d.toString(); });
      proc.stdout?.on("data", (d) => {
        this.#buffer += d.toString();
        this.#drain();
      });
      proc.on("error", (e) => {
        for (const item of this.#pending.values()) item.reject(e);
        this.#pending.clear();
      });
      proc.on("exit", (code) => {
        const msg = `craft-mcp exited with code ${code}${stderrBuf ? ": " + stderrBuf.trim() : ""}`;
        for (const item of this.#pending.values()) item.reject(new Error(msg));
        this.#pending.clear();
      });

      await this.#request("initialize", { protocolVersion: "2025-11-25" });
    })();
    return this.#started;
  }

  #drain() {
    while (true) {
      const nl = this.#buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.#buffer.slice(0, nl);
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      const msg = parsed;
      if (typeof msg?.id !== "number") continue;
      const item = this.#pending.get(msg.id);
      if (!item) continue;
      this.#pending.delete(msg.id);
      if (msg.error) item.reject(new Error(String(msg.error?.message ?? msg.error)));
      else item.resolve(msg.result);
    }
  }

  #request(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.#id++;
      this.#pending.set(id, { resolve, reject });
      const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      if (!this.#proc?.stdin) {
        this.#pending.delete(id);
        reject(new Error("craft-mcp process has no stdin"));
        return;
      }
      this.#proc.stdin.write(line);
    });
  }

  async loopTick({ runId, action, root }) {
    await this.#ensure();
    const args = { run_id: runId, action };
    if (root !== undefined) args.root = root;
    return this.#request("tools/call", { name: "craft_loop_tick", arguments: args });
  }

  /** Create the loop graph and start a run with the given deterministic id.
   *  Idempotent: saving an identical graph under the same workflow_id is a no-op.
   */
  async loopStart({ runId, workflowId, maxIterations, root }) {
    await this.#ensure();
    const graph = {
      nodes: [
        { id: "body", type: "action", depends_on: [], side_effect: "read_only", max_iterations: maxIterations },
        { id: "finish", type: "action", depends_on: ["body"], side_effect: "read_only" },
        { id: "discard", type: "action", depends_on: ["body"], side_effect: "read_only" },
      ],
      edges: [
        { id: "again", from: "body", to: "body", kind: "loop", max_attempts: Math.max(1, maxIterations - 1), on_reason: "continue" },
        { id: "complete", from: "body", to: "finish", kind: "condition", predicate_ref: "completion" },
        { id: "incomplete", from: "body", to: "discard", kind: "condition", predicate_ref: "incomplete" },
      ],
      inputs: { root, max_iterations: maxIterations },
    };
    await this.#request("tools/call", {
      name: "craft_workflow_graph_save",
      arguments: { workflow_id: workflowId, name: workflowId, graph },
    });
    return this.#request("tools/call", {
      name: "craft_workflow_graph_start",
      arguments: { workflow_id: workflowId, run_id: runId },
    });
  }

  async close() {
    this.#proc?.stdin?.end();
    await new Promise((r) => setTimeout(r, 50));
    this.#proc?.kill();
  }
}

const session = new McpSession();

export async function loopTick(args) {
  return session.loopTick(args);
}

export async function loopStart(args) {
  return session.loopStart(args);
}

export async function closeMcp() {
  await session.close();
}

/** Standalone CLI entry. */
if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, runId, root] = process.argv.slice(2);
  if (!action || !runId || !["tick", "done", "stop"].includes(action)) {
    console.error("Usage: node hooks/loop-tick-bridge.mjs <tick|done|stop> <run_id> [root]");
    process.exitCode = 2;
    process.exit(process.exitCode);
  }
  void (async () => {
    try {
      const result = await loopTick({ runId, action, root });
      console.log(JSON.stringify(result));
    } catch (e) {
      console.error(`loop-tick-bridge: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    } finally {
      await closeMcp();
    }
  })();
}
