import { requireInput } from './tool-cli.mjs';

// The template is independently reviewed input. Never interpret or execute it.
export function checkArtifact({ template, ids, count }, artifact) {
  requireInput(typeof template === 'string' && template.trim(), 'Missing reference template');
  const parts = template.split('{{ids}}');
  if (parts.length === 1) {
    requireInput(ids === undefined && count === undefined, 'Missing target slot');
    return { code: artifact === template ? 0 : 1, check: 'exact-text' };
  }
  const decimal = s => typeof s === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(s);
  requireInput(parts.length === 2 && Array.isArray(ids) && ids.length > 0 && ids.every(decimal)
    && count === ids.length && new Set(ids).size === count, 'Invalid target manifest');
  const [prefix, suffix] = parts;
  if (!artifact.startsWith(prefix) || !artifact.endsWith(suffix)) return { code: 1, check: 'template' };
  const targets = artifact.slice(prefix.length, artifact.length - suffix.length).split(',').map(s => s.trim());
  const actual = new Set(targets);
  const missing = ids.filter(id => !actual.has(id)).length;
  const extra = actual.size - count + missing;
  const duplicates = targets.length - actual.size;
  return { code: missing || extra || duplicates ? 1 : 0, check: 'targets', count, missing, extra, duplicates };
}

// Only flag contradictions visible in the reply. Source equality requires checkArtifact.
export function contradiction(message) {
  if (typeof message !== 'string' || message.length > 262144) return false;
  const blocks = message.split(/^(?:```|~~~)/mu).filter((_, i) => i % 2);
  if (!blocks.some(b => /\b(?:update|delete|insert|alter|rm|mv|kubectl|git push)\b/iu.test(b))) return false;
  if (/不在(?:你提供的|原始|目标)?清单中(?![^。\n]{0,15}已(?:剔除|删除|去掉|移除))|请(?:先)?(?:删除|移除|去掉|修改)[^。\n]{0,40}后(?:再)?执行/u.test(message)) return true;
  const claim = message.match(/(?:预计|共计)(?:只)?(?:修改|更新|删除)\s*[*]*(\d+)\s*行/u);
  if (blocks.length !== 1) return false;
  const lists = [...blocks[0].matchAll(/\bid\s+in\s*\(([\d,\s]+)\)/giu)];
  if (lists.length !== 1) return false;
  const ids = lists[0][1].split(',').map(s => s.trim());
  return new Set(ids).size !== ids.length || Boolean(claim && ids.length !== Number(claim[1]));
}
