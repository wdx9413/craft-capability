#!/usr/bin/env node
/**
 * Super Code bootstrap hook (SessionStart, matcher "compact").
 *
 * Why this exists: SKILL.md bodies are loaded into the conversation when a
 * skill is triggered. After a context compaction those bodies can be dropped,
 * and the agent silently stops following the flow. The skill *list* stays in
 * the system prompt, so routing still works — what is lost is the reminder
 * that this pack has gates at all.
 *
 * Design choice: register on "compact" only, not on every SessionStart. A
 * bootstrap line costs tokens in every session it runs in; running it on
 * startup as well would pay that cost for users who never invoke Super Code.
 * Compaction is the one moment the reminder is worth its tokens.
 *
 * Output: one compact line of additionalContext. Fails open and silent.
 */

const MESSAGE =
  "Super Code is installed. Route with /super-code; stages: sc-classify, sc-grill, " +
  "sc-model, sc-spec, sc-tickets, sc-tdd, sc-review, sc-retro, sc-learn. " +
  "Human gates: model confirmation (L2+), seam confirmation, ticket approval, merge. " +
  "Do not skip a stage without recording it in spec.md -> Skipped stages.";

function emit(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // stdout closed: nothing useful to do
  }
}

emit({
  hookSpecificOutput: {
    hookEventName: "SessionStart",
    additionalContext: MESSAGE,
  },
});
