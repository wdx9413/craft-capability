#!/usr/bin/env node
// Opt-in stdio bridge. Only a user-specified absolute Node entry is executable.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
      const bin = process.env.CRAFT_MCP_BIN;
      if (!bin || !path.isAbsolute(bin) || !existsSync(bin)) throw Error('Set CRAFT_MCP_BIN to an absolute, installed craft-mcp script');
      const proc = spawn(process.execPath, [bin, "--surface", SURFACE], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CRAFT_STORAGE_OWNER: "runtime" },
      });
      this.#proc = proc;

      proc.stderr.resume();
      proc.stdout?.on("data", (d) => {
        this.#buffer += d.toString();
        this.#drain();
      });
      proc.on("error", (e) => {
        for (const item of this.#pending.values()) item.reject(e);
        this.#pending.clear();
      });
      proc.on("exit", (code) => {
        const msg = `craft-mcp exited with code ${code}`;
        for (const item of this.#pending.values()) item.reject(new Error(msg));
        this.#pending.clear();
      });

      await this.#request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'craft-loop', version: '1' } });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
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
      if (msg.error || msg.result?.isError) item.reject(new Error('MCP request failed'));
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
  const [action, runId, root, max] = process.argv.slice(2);
  if (!action || !runId || !["start", "tick", "done", "stop"].includes(action)) {
    console.error("Usage: node hooks/loop-tick-bridge.mjs <start|tick|done|stop> <run_id> [root] [max]");
    process.exitCode = 2;
    process.exit(process.exitCode);
  }
  void (async () => {
    try {
      const result = action === 'start'
        ? await loopStart({ runId, workflowId: `loop_graph_${runId.slice(7, 19)}`, maxIterations: Number(max), root })
        : await loopTick({ runId, action, root });
      console.log(JSON.stringify(result));
    } catch (e) {
      console.error(`loop-tick-bridge: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    } finally {
      await closeMcp();
    }
  })();
}
