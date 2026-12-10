/**
 * Claude-side transcript fixtures: one JSON object per line.
 */
export function claudeAssistantLine(overrides: {
  readonly requestRef: string;
  readonly uuid?: string;
  readonly timestamp: string;
  readonly model?: string;
  readonly usage?: Record<string, unknown>;
  readonly attributionPlugin?: string;
  readonly attributionSkill?: string;
  readonly attributionMcpServer?: string;
  readonly toolUseId?: string;
}): string {
  const content: Record<string, unknown>[] = [];
  if (overrides.toolUseId !== undefined) {
    content.push({ type: "tool_use", id: overrides.toolUseId, name: "mcp__plugin_craft-context_craft-context__craft_context_open", input: {} });
  }
  return JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    type: "assistant",
    requestRef: overrides.requestRef,
    uuid: overrides.uuid ?? `uuid-${overrides.requestRef}`,
    timestamp: overrides.timestamp,
    attributionPlugin: overrides.attributionPlugin,
    attributionSkill: overrides.attributionSkill,
    attributionMcpServer: overrides.attributionMcpServer,
    sessionId: "sess-1",
    message: {
      id: `msg_${overrides.requestRef}`,
      model: overrides.model ?? "group/free[1m]",
      role: "assistant",
      content,
      usage: overrides.usage ?? {
        input_tokens: 100,
        output_tokens: 10,
        cache_creation_input_tokens: 5,
        cache_read_input_tokens: 500,
        output_tokens_details: { thinking_tokens: 4 },
      },
    },
  });
}

export function claudeInstructionsLine(timestamp: string, files: { path: string; type: string; content: string }[]): string {
  return JSON.stringify({
    parentUuid: null,
    type: "attachment",
    attachment: { type: "instructions", files },
    timestamp,
    sessionId: "sess-1",
  });
}

export function claudeHookContextLine(timestamp: string, source: string, payloadText: string): string {
  return JSON.stringify({
    parentUuid: null,
    type: "attachment",
    attachment: { type: "hook_additional_context", content: [payloadText], hookName: "UserPromptSubmit" },
    timestamp,
    sessionId: "sess-1",
    source,
  });
}

export function claudeToolResultLine(timestamp: string, toolUseId: string, text: string, server: string): string {
  return JSON.stringify({
    parentUuid: null,
    type: "user",
    timestamp,
    sessionId: "sess-1",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: text, _meta: { mcp_server: server } }],
    },
  });
}
