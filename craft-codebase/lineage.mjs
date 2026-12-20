// Join explicitly serialized field names from the approved source slice only.
// Positions are references into the caller's scope, never file bodies or business values.
const alias = /(?:@JsonProperty\s*\(\s*|json:|alias\s*=\s*|\[\s*|^\s*)["']([A-Za-z_][\w-]{0,79})(?:,[^"']*)?["']/gu;
const property = /^\s*([A-Za-z_]\w{0,79})\??\s*:/u;

export function lineage(files) {
  const fields = new Map();
  let truncated = false;
  for (const { index, source, changed } of files) {
    const lines = source.split('\n', 2049);
    if (lines.length > 2048) truncated = true;
    for (const [offset, line] of lines.slice(0, 2048).entries()) {
      const names = [...line.matchAll(alias)].map((match) => match[1]);
      const member = line.match(property);
      if (member) names.push(member[1]);
      for (const name of names) {
        if (!fields.has(name) && fields.size >= 512) {
          truncated = true;
          continue;
        }
        const items = fields.get(name) ?? [];
        if (items.length < 32) items.push({ index, line: offset + 1, changed });
        else truncated = true;
        fields.set(name, items);
      }
    }
  }
  const consumers = [...fields.values()].filter((items) =>
    items.some((item) => item.changed) && items.some((item) => !item.changed));
  return { consumers, truncated, confidence: 'candidate' };
}
