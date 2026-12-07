import { decideFrozenFloorWrite, DEFAULT_FROZEN_FLOOR_RULES, type FrozenFloorRules } from "./permission-boundary.ts";
import type { EvolutionValueDecision } from "craft-common-ontology";

export interface RouteValueGateDecisionInput {
  readonly decision: EvolutionValueDecision;
  readonly scenarioDomain: "knowledge" | "memory" | "experience";
  readonly writePath: string;
  readonly frozen?: FrozenFloorRules;
}

export interface RouteValueGateDecisionResult {
  readonly allowed: boolean;
  readonly domain: "knowledge" | "memory" | "experience" | null;
  readonly reason: string;
}

/** Decide which ledger receives a Value Gate outcome, after frozen-floor write gating. */
export function routeValueGateDecision(input: RouteValueGateDecisionInput): RouteValueGateDecisionResult {
  const frozen = input.frozen ?? DEFAULT_FROZEN_FLOOR_RULES;
  const frozenDecision = decideFrozenFloorWrite(frozen, input.writePath);
  if (!frozenDecision.allowed) {
    return { allowed: false, domain: null, reason: `frozen floor denied write: ${frozenDecision.reason}` };
  }
  if (input.decision.action === "ignore" || input.decision.action === "needs_review") {
    return { allowed: true, domain: null, reason: "no ledger write" };
  }
  const routedDomain = input.decision.action === "store_as_preference"
    ? "memory"
    : input.decision.action === "store_as_fact"
      ? "knowledge"
      : "experience";
  if (routedDomain !== input.scenarioDomain) {
    return {
      allowed: false,
      domain: null,
      reason: `scenario domain mismatch: decision routes to ${routedDomain}, scenario declares ${input.scenarioDomain}`,
    };
  }
  return { allowed: true, domain: routedDomain, reason: `routed to ${routedDomain} ledger` };
}
