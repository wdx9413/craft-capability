// A matching literal is navigation evidence only. Keep source text out of the result.
const patterns = {
  api: /(?:\b(?:fetch|get|put|post|patch|delete)|@\w*Mapping)\s*\(\s*["'](\/[\w./:{}-]{1,150})["']/giu,
  message: /\b(?:publish|subscribe|emit|send|on|consume|enqueue)\s*\(\s*["']([\w.:-]{1,120})["']/gu,
  storage: /\b(?:from|update|insert\s+into|join|create\s+table|alter\s+table)\s+([a-z_][\w.]{0,90})\b/giu,
  field: /(?:@JsonProperty\s*\(\s*|json:|alias\s*=\s*)["']([\w-]{1,80})["',]|^\s*([a-z_]\w{0,79})\??\s*:/giu,
  rule: /\b([a-z_]\w{0,79})\s*===?\s*["']([\w-]{1,80})["']/giu,
};

type File = { source: string; changed: boolean; index: number; repo: number };
export function contractGroups<T extends File>(files: T[], { memberAccess = false } = {}) {
  const matchers = Object.entries(memberAccess ? { ...patterns, member: /\b[\w$]+\.([a-zA-Z_$][\w$]{0,79})\b(?!\s*\()/gu } : patterns);
  const groups = new Map<string, { kind: string; name: string; refs: Array<Omit<T, 'source'> & { line: number }> }>();
  let partial = false;
  for (const { source, ...location } of files) {
    const lines = source.split('\n', 2049);
    if (lines.length > 2048) partial = true;
    for (const [i, text] of lines.slice(0, 2048).entries()) {
      if (/^\s*(?:\/\/|#|--)/u.test(text)) continue;
      for (const [kind, pattern] of matchers) {
        for (const match of text.matchAll(pattern)) {
          const key = [kind, ...match.slice(1).filter(Boolean)].join('\0');
          if (!groups.has(key)) {
            if (groups.size >= 512) { partial = true; continue; }
            groups.set(key, { kind, name: match[1] || match[2], refs: [] });
          }
          const { refs } = groups.get(key)!;
          if (refs.length === 32) partial = true;
          else refs.push({ ...location, line: i + 1 });
        }
      }
    }
  }
  return { groups: [...groups.values()], partial };
}
