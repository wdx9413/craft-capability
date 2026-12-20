import { enabledBuiltinRules, Sanitizer } from './rules.ts';
import { inspectStructured } from './structured.ts';

// No vault, replacements or original text leave this process.
export function inspectArtifact(text, file) {
  if (text.includes('\0')) throw new Error('Opaque data');
  const rules = enabledBuiltinRules(process.env.CRAFT_DATASEC_RULES, process.env.CRAFT_DATASEC_PROFILE === 'strict');
  const scanner = new Sanitizer(rules, () => '', () => false);
  scanner.text(text);
  if (/\.jsonl$/iu.test(file)) {
    for (const line of text.split('\n')) inspectStructured(line, scanner, true);
  } else inspectStructured(text, scanner, true);
  return scanner.count ? 'detected' : 'clear';
}
