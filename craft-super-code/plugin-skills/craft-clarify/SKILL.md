# craft-clarify

Brainstorming + grill-with-docs clarification skill. Use manually to stress-test fuzzy ideas, compare options, and align domain terminology/models, or automatically inside `craft-super-code` before the `plan` gate. Read `references/clarify.md` for full templates and rules.

## Modes
- **Manual interactive mode** (user invokes `craft-clarify` or asks to brainstorm / grill / clarify first): work the design tree in rounds until the frontier is empty and the user confirms shared understanding. Never edit implementation code or answer decisions for the user. End with a concise decision handoff (goal, non-goals, confirmed decisions, acceptance scenarios with counterexamples, doc increments) ready for `craft-super-code`.
- **Automatic pre-plan mode** (embedded in `craft-super-code` before `plan`): silently verify facts from the repo and check for decision gaps first.
  - **Clear (no material decision gap)**: do NOT interrupt the user; pass verified facts, aligned terms, and explicit assumptions straight into `plan` and `requirements` evidence and continue.
  - **Ambiguous (material gap)**: stop and ask the user in BOTH `auto` and `manual` modes when goal/acceptance is vague, a concrete counterexample admits >=2 reasonable business interpretations, terminology/model/contract boundaries conflict, or a hard-to-reverse trade-off is unsettled.

## Workflow
1. **Verify facts first (never ask what you can look up)**: read scoped rules, `CONTEXT.md` / `GLOSSARY.md`, `docs/domain/`, `docs/data/`, `docs/adr/`, API contracts, source/schema, and `craft-context`. Dispatch read-only subagents for parallel fact-finding when needed without blocking already-settled frontier questions.
2. **Brainstorm options when open-ended**: propose 2-3 materially different approaches with trade-offs, non-goals, and a recommendation; offer a throwaway prototype when design trade-offs are uncertain.
3. **Grill the design frontier in rounds**:
   - Ask **all mutually independent frontier questions in one round** (minimize back-and-forth); defer downstream questions that depend on unsettled answers to the next round.
   - Number each question (`Q1`, `Q2`...) and include a fact-backed **recommended answer** clearly marked for user decision.
   - For unfamiliar domains, bundle candidate jargon + sources into one confirmation item before naming entities.
   - Validate with a concrete happy path plus a sharp **counterexample** (and separate business-event time vs system-recorded time when late/reversal flows apply).
4. **Update docs incrementally (with-docs, lightweight)**:
   - Update existing `CONTEXT.md` / `GLOSSARY.md` with vocabulary only (never field/table/API implementation details).
   - Update existing domain/state/logical-ER docs only when entities, lifecycles, or persistence boundaries change; never hand-edit generated physical ERDs.
   - Write an ADR only when a choice is hard to reverse, non-obvious without context, and involves a real trade-off.
