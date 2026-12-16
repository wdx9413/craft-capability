/**
 * The one switch for local weak trust in Experience.
 *
 * A configured trust root always wins: the local evaluator exists for a single
 * developer machine, never for a shared or published deployment.
 */
export function localSelfAttestedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CRAFT_LOCAL_SELF_ATTESTED === "1" && !env.CRAFT_TRUSTED_EVALUATORS;
}
