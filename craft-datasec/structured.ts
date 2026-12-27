import type { HookInput } from './hook.ts';
import type { Json, Sanitizer } from './rules.ts';

// A preceding hook may have replaced a value even when its decision envelope is absent.
export function containsRedaction(text: string): boolean {
  return /\[CRAFT_|\[REDACTED\]|[a-z0-9]\*@[a-z0-9.-]+\.[a-z]{2,}/iu.test(text);
}

export function opaqueAttachments(payload: HookInput) {
  // Inspect the JSON envelope only. Opaque bytes must never enter the vault.
  let remaining = 4096;
  function inspect(value: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 24) return true;
    if (typeof value === 'string') return /\bdata:(?:(?:image|audio|video)\/|application\/(?:pdf|octet-stream|zip|gzip|x-7z-compressed|vnd\.|msword)|[^,\s]{0,128};base64,)/iu.test(value);
    if (!value || typeof value !== 'object') return false;
    const envelope = value as Record<string, unknown>;
    if (typeof envelope.type === 'string' && /^(?:(?:input|output)_)?(?:image|audio|video|document|file|image_url|base64)$/iu.test(envelope.type) &&
        ['data', 'source', 'url', 'file_id', 'file_url', 'image_url', 'bytes'].some((key) => key in envelope)) return true;
    const mime = envelope.mimeType ?? envelope.mime_type;
    if (typeof mime === 'string' && /^(?:(?:audio|video|image)\/|application\/(?:pdf|octet-stream|zip|gzip|x-7z-compressed|vnd\.|msword))/iu.test(mime)
      && ['bytes', 'data', 'blob', 'base64'].some((key) => key in envelope)) return true;
    if ('blob' in envelope && ('mimeType' in envelope || 'uri' in envelope)) return true;
    for (const key of Object.keys(envelope)) {
      const child = envelope[key];
      if (/^(?:attachments?|image_url|input_audio|file_data|fileData|inlineData|inline_data)$/iu.test(key) ||
          (depth === 0 && ['images', 'files'].includes(key))) {
        if (child != null && (!Array.isArray(child) || child.length)) return true;
      }
      if (inspect(child, depth + 1)) return true;
    }
    return false;
  }
  return payload.tool_name === 'view_image' || inspect(payload, 0);
}

export function inspectStructured(raw: string, scan: Sanitizer, protectMedia = false) {
  // Inspect the wire representation and decoded keys, including JSON embedded in strings.
  function decode(text: string, depth: number): Json {
    if (!/^\s*[[{"]/u.test(text)) return text;
    if (depth > 4) throw Error('Nested encoding limit');
    return JSON.parse(text, (_, value) => (typeof value === 'string' ? decode(value, depth + 1) : value));
  }
  const content = decode(raw, 0);
  if (protectMedia && opaqueAttachments({ content })) throw new Error('Opaque content');
  scan.value(content);
}
