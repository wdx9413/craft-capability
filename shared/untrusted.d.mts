export const UNTRUSTED_DIRECTIVE: string;
export function sanitizeBodyForContext(body: string, maxChars?: number): string;
export function wrapUntrustedBlock(label: string, body: string, provenance?: Record<string, unknown>, maxChars?: number): string;
export function wrapUntrustedDocument(blocks: readonly string[], maxTotalChars?: number): string;
