/**
 * lexical.mjs — shared zero-dependency lexical router for the Super Code pack.
 *
 * This is the single implementation of the tokenizer, vector builder, cosine
 * similarity, and skill loader used by both run-evals.mjs (Tier 2 train set)
 * and run-holdout.mjs (held-out confirmation set). Keeping one copy matters:
 * a train/holdout split measured with two different tokenizers measures
 * nothing.
 *
 * The proxy is deliberately lexical, not semantic. It is a cheap regression
 * guard on descriptions, not a model judge. Real trigger behavior is Tier 2.5
 * (nightly, real agent) and output quality is Tier 3.
 */

import fs from 'node:fs';
import path from 'node:path';

export const STOPWORDS = new Set(
  (
    'a an and are as at be been being but by can could did do does doing for from had has ' +
    'have having how if in into is it its just like may might more most must no not of on or ' +
    'our out over shall should so some such than that the their them then there these they ' +
    'this those to too under up us use used uses using was we were what when where which while ' +
    'who why will with would you your skill skills pack part super code sc'
  ).split(/\s+/),
);

// Common Chinese bigrams that carry no routing signal. Kept separate from the
// English list so the mixed-language tokenizer stays readable.
export const CJK_STOPWORDS = new Set(
  (
    '这个 那个 这些 那些 一个 一下 一些 一种 可以 可能 不能 不会 不是 不要 没有 就是 还是 ' +
    '或者 以及 对于 关于 通过 进行 使用 需要 应该 必须 已经 因为 所以 但是 然后 如果 时候 ' +
    '问题 方式 东西 地方 我们 你们 他们 自己 什么 怎么 为什么 这样 那样 这里 那里 现在 ' +
    '目前 之后 之前 之间 其中 其他 任何 每个 非常 比较 更加 直接 具体 相关 对应 所有 全部 ' +
    '一起 同时 而且 并且 只有 只要 虽然 因此 于是 例如 比如 包括 等等'
  ).split(/\s+/),
);

/** Remove a YAML comment, respecting quoted scalars. */
export function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }

  return line;
}

/** Strip matching YAML quotes from a scalar. */
export function unquoteScalar(value) {
  const s = value.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Read name + description from a SKILL.md frontmatter without a YAML library.
 * Only these two scalars matter for lexical routing.
 */
export function readSkillMeta(filePath) {
  const text = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/);
  const meta = { name: null, description: '' };

  if (!lines.length || lines[0].trim() !== '---') return meta;

  for (let i = 1; i < lines.length; i += 1) {
    const line = stripComment(lines[i]);
    if (line.trim() === '---') break;

    const match = line.match(/^(name|description)\s*:\s*(.*)$/);
    if (!match) continue;

    const key = match[1];
    let value = match[2].trim();

    if (/^[|>][-+]?$/.test(value)) {
      const parts = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        if (lines[j].trim() === '---') break;
        if (lines[j].trim() === '') {
          parts.push('');
          continue;
        }
        if (!/^[ \t]/.test(lines[j])) break;
        parts.push(lines[j].replace(/^[ \t]+/, ''));
      }
      value = parts.join(value.startsWith('|') ? '\n' : ' ');
      i = j - 1;
    } else {
      value = unquoteScalar(value);
    }

    meta[key] = value;
  }

  return meta;
}

/**
 * 领域同义词规范化（词法增强，不改任何 SKILL description）。
 *
 * 中文短查询常用与 description 不同的词表达同一概念（说法/术语、记下/记录、
 * 出处/证据、落成/综合…）。这是一层保守的领域词表：把 token 映射到描述里
 * 更可能出现的规范词。不是语义模型；只收本领域通用近义词。
 */
export const DOMAIN_SYNONYMS = new Map([
  ['zh:说法', ['zh:术语']],
  ['zh:记下', ['zh:记录']],
  ['zh:出处', ['zh:证据']],
  ['zh:落成', ['zh:综合']],
  ['zh:小改', ['zh:档位']],
  ['zh:大工', ['zh:档位']],
  ['zh:完整', ['zh:档位']],
  ['zh:列清', ['zh:验收']],
  ['zh:判断', ['zh:判定']],
  ['zh:谈好', ['zh:确认']],
  ['zh:统一', ['zh:对齐']],
  ['zh:走完', ['zh:阶段']],
  ['zh:工程', ['zh:规模']],
]);

/** 为 token 补上规范词（保留原词，追加别名）。 */
export function expandSynonyms(tokens) {
  const out = [];
  for (const token of tokens) {
    out.push(token);
    const aliases = DOMAIN_SYNONYMS.get(token);
    if (aliases) for (const alias of aliases) out.push(alias);
  }
  return out;
}

/**
 * Tokenize mixed English/CJK text.
 * - English words: lowercase alphanumerics, stopwords removed.
 * - CJK runs: character bigrams (single char for a 1-char run). Bigrams are a
 *   dependency-free proxy for Chinese word segmentation.
 * - Domain synonyms are appended as extra tokens (see DOMAIN_SYNONYMS).
 */
export function tokenize(text) {
  const tokens = [];
  const lower = String(text || '').toLowerCase();

  const latin = lower.match(/[a-z0-9]+(?:['’-][a-z0-9]+)*/g) || [];
  for (const raw of latin) {
    const word = raw.replace(/['’]/g, '');
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    tokens.push(word);
  }

  const cjkRuns = lower.match(/[㐀-鿿]+/g) || [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      if (!CJK_STOPWORDS.has(chars[0])) tokens.push(`zh:${chars[0]}`);
    } else {
      for (let i = 0; i + 1 < chars.length; i += 1) {
        const bigram = chars[i] + chars[i + 1];
        if (!CJK_STOPWORDS.has(bigram)) tokens.push(`zh:${bigram}`);
      }
    }
  }

  return expandSynonyms(tokens);
}

export function makeVector(text, nameText = '') {
  const counts = new Map();

  for (const token of tokenize(text)) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }

  // The name is a strong routing signal; weight it 3x.
  for (const token of tokenize(nameText)) {
    counts.set(token, (counts.get(token) || 0) + 3);
  }

  let sumSquares = 0;
  for (const value of counts.values()) sumSquares += value * value;

  return { counts, norm: Math.sqrt(sumSquares) };
}

export function cosine(a, b) {
  if (!a.counts.size || !b.counts.size || !a.norm || !b.norm) return 0;
  const [small, large] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [token, value] of small.counts) {
    const other = large.counts.get(token);
    if (other) dot += value * other;
  }
  return dot / (a.norm * b.norm);
}

export function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function loadSkills(root) {
  const skillsDir = path.join(root, 'skills');
  if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) {
    throw new Error(`skills directory not found: ${skillsDir}`);
  }

  const skills = [];
  const byName = new Map();
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const filePath = path.join(skillsDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(filePath)) continue;

    const meta = readSkillMeta(filePath);
    const name = (meta.name && meta.name.trim()) || entry.name;
    const skill = {
      name,
      dirName: entry.name,
      path: filePath,
      description: meta.description || '',
      vector: makeVector(meta.description || '', name),
      descriptionVector: makeVector(meta.description || ''),
    };

    skills.push(skill);
    byName.set(name, skill);
    if (!byName.has(entry.name)) byName.set(entry.name, skill);
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { skills, byName, skillsDir };
}

/** Rank every loaded skill against a prompt. Stable on ties by skill name. */
export function rankSkills(prompt, skills) {
  const promptVector = makeVector(prompt);
  return skills
    .map((skill) => ({ skill, score: cosine(promptVector, skill.vector) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.skill.name.localeCompare(b.skill.name);
    });
}
