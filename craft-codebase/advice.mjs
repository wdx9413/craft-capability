import { check, count, rows, token } from '../../craft-common/craft-common-base/advice.mjs';

// Join bounded craft-cb domain reports using explicit field bindings, never name similarity alone.
export function advise({ entities, links, changed, contractReview, revision }) {
  const reviewed = contractReview?.revision === revision && contractReview?.complete === true;
  const evolution = [];
  const index = new Map();
  const lifecycle = rows(entities).map((row) => {
    const id = token(row.id);
    check(!index.has(id));
    index.set(id, row);
    const { domain } = row;
    if (row.before) {
      const prior = rows(row.before.events);
      const rules = (events) => new Set(
        events.flatMap((event) => rows(event.rules ?? []).map(token)),
      );
      const previous = rules(prior);
      const current = rules(rows(domain.events));
      const added = [...current].filter((rule) => !previous.has(rule));
      const removed = [...previous].filter((rule) => !current.has(rule));
      const transitionsChanged = JSON.stringify(rows(row.before.transitions)) !==
        JSON.stringify(rows(domain.transitions));
      if (added.length || removed.length || transitionsChanged) {
        evolution.push({ id, added, removed, transitionsChanged });
      }
    }
    const events = rows(domain.events);
    const rules = events.flatMap((event, position) =>
      rows(event.rules ?? []).map((rule) =>
        ({ rule: token(rule), position, line: count(event.line) })));
    const transitions = rows(domain.transitions).map(({ line, from, to }) =>
      ({ line: count(line), from: from == null ? null : count(from), to: count(to) }));
    const incomplete = Boolean(domain.truncated || domain.omitted || domain.graph?.truncated ||
      domain.graph?.unresolved?.length || domain.graph?.boundaries?.length ||
      !events.length || domain.unsupported?.length);
    return { id,
      repo: token(row.repo),
      field: token(row.field),
      rules,
      transitions,
      incomplete,
      tests: rows(domain.tests).length };
  });
  const required = new Set(rows(changed).map(token));
  for (const change of evolution) required.add(change.id);
  for (const id of required) check(index.has(id));
  const lineage = rows(links).map(({ from, to, kind, evidence }) => {
    check(index.has(from) && index.has(to) && ['field', 'message', 'storage', 'api'].includes(kind));
    return { from, to, kind, evidence: token(evidence) };
  });
  for (const id of required) {
    for (const edge of lineage) if (edge.from === id) required.add(edge.to);
  }
  const partial = !reviewed || !lineage.length || !required.size ||
    lifecycle.some((item) => item.incomplete);
  const retest = lifecycle.filter((item) => partial || required.has(item.id));
  return { lifecycle,
    evolution,
    lineage,
    partial,
    retest: [...new Set(retest.map((row) => row.repo))],
    missingTests: retest.filter((row) => !row.tests).map((row) => row.id),
    confidence: 'candidate' };
}
