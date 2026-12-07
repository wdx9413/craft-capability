/**
 * Codex-side rollout fixtures: one JSON object per line.
 */
export function codexTurnContext(timestamp: string, turnId: string, model: string): string {
  return JSON.stringify({
    timestamp,
    type: "turn_context",
    payload: { turn_id: turnId, model },
  });
}

export function codexTokenUsageRecord(
  timestamp: string,
  fields: {
    readonly responseId: string;
    readonly turnId: string;
    readonly usage?: Record<string, unknown>;
    readonly turnUsage?: Record<string, unknown>;
    readonly threadUsage?: Record<string, unknown>;
    readonly model?: string;
  },
): string {
  const usage = fields.usage ?? { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 20, total_tokens: 1050 };
  return JSON.stringify({
    timestamp,
    type: "token_usage_record",
    payload: {
      thread_id: "thread-1",
      turn_id: fields.turnId,
      response_id: fields.responseId,
      model: fields.model,
      usage,
      turn_token_usage: fields.turnUsage,
      thread_token_usage: fields.threadUsage,
    },
  });
}

export function codexFunctionCall(timestamp: string, name: string, callId: string, turnId: string): string {
  return JSON.stringify({
    timestamp,
    type: "response_item",
    payload: {
      type: "function_call",
      id: `fc_${callId}`,
      call_id: callId,
      name,
      arguments: "{}",
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
  });
}

export function codexDeveloperMessage(timestamp: string, text: string, turnId: string): string {
  return JSON.stringify({
    timestamp,
    type: "response_item",
    payload: {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
  });
}

export function codexUserMessage(timestamp: string, text: string): string {
  return JSON.stringify({
    timestamp,
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });
}

export function codexSessionMeta(timestamp: string, baseInstructions: string): string {
  return JSON.stringify({
    timestamp,
    type: "session_meta",
    payload: { session_id: "thread-1", base_instructions: { text: baseInstructions } },
  });
}

export function codexMcpToolCall(timestamp: string, turnId: string, callId: string, resultText: string): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "item_completed",
      turn_id: turnId,
      item: {
        type: "McpToolCall",
        id: callId,
        server: "craft-context",
        tool: "craft_context_open",
        status: "completed",
        result: { content: [{ type: "text", text: resultText }] },
      },
    },
  });
}
