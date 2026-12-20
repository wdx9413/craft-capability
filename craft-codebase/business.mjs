// Join explicit literals only. A shared literal is a review lead, never proof of a runtime call.
const contracts = {
  api: /(?:\b(?:fetch|get|put|post|patch|delete)|@\w*Mapping)\s*\(\s*["'](\/[\w./:{}-]{1,150})["']/giu,
  message: /\b(?:publish|subscribe|emit|send|on)\s*\(\s*["']([\w.:-]{1,120})["']/gu,
  storage: /\b(?:from|update|insert\s+into|join)\s+([a-z_][\w.]{0,90})\b/giu,
  field: /(?:@JsonProperty\s*\(\s*|json:|alias\s*=\s*)["']([\w-]{1,80})["',]|^\s*([a-z_]\w{0,79})\??\s*:/giu,
  rule: /\b([a-z_]\w{0,79})\s*===?\s*["']([\w-]{1,80})["']/giu,
};

export function findContracts(files) {
  const groups = new Map();
  let partial = false;
  for (const { source, ...location } of files) {
    const lines = source.split('\n', 2049);
    if (lines.length > 2048) partial = true;
    for (const [i, text] of lines.slice(0, 2048).entries()) {
      if (/^\s*(?:\/\/|#|--)/u.test(text)) continue;
      for (const [kind, pattern] of Object.entries(contracts)) {
        for (const match of text.matchAll(pattern)) {
          const key = [kind, ...match.slice(1).filter(Boolean)].join('\0');
          if (!groups.has(key)) {
            if (groups.size >= 512) {
              partial = true;
              continue;
            }
            groups.set(key, { kind, refs: [] });
          }
          const { refs } = groups.get(key);
          if (refs.length === 32) partial = true;
          else refs.push({ ...location, line: i + 1 });
        }
      }
    }
  }
  const links = [...groups.values()].filter(({ refs }) =>
    refs.some((row) => row.changed) &&
    refs.some((row) => row.repo !== refs[0].repo || row.index !== refs[0].index));
  return { links, partial };
}
