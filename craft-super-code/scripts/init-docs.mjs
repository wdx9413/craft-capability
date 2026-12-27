#!/usr/bin/env node
/**
 * init-docs.mjs — scaffold the durable documentation tree.
 *
 * Creates the directories and the two human-owned entry files, and nothing
 * else. Generated artifacts (physical ERD, data dictionary structural block)
 * are created by generate-docs.mjs; synthesis artifacts (aggregates, logical
 * ER, ADRs) are drafted by the skills. A scaffold that pre-creates empty
 * synthesis files would make "the file exists" look like "the model is done".
 *
 * Defaults to the layout in references/documentation.md. If
 * .super-code/policy.json exists, its docs.* paths win.
 *
 * Usage:
 *   node scripts/init-docs.mjs [--root DIR] [--dry-run] [--force] [--json] [--help]
 *
 * Exit codes: 0 = created or dry-run, 1 = refused, 2 = usage/IO error.
 */

import fs from 'node:fs';
import path from 'node:path';

class UsageError extends Error {}

function usage() {
  return `init-docs.mjs — scaffold the durable documentation tree

Usage:
  node scripts/init-docs.mjs [options]

Options:
  --root DIR   Project root (default: current working directory)
  --lang LANG  Document language (default: policy.docs.language / SC_DOCS_LANGUAGE / zh-CN)
  --dry-run    Print what would be created; write nothing
  --force      Overwrite existing CONTEXT.md / CONSTRAINTS.md / docs/README.md
  --json       Machine-readable output
  --help       Show this help and exit 0

Creates:
  docs/domain, docs/data, docs/architecture, docs/adr, docs/runbooks
  CONTEXT.md, CONSTRAINTS.md, docs/README.md (only when missing)

Never creates generated or synthesis artifacts (physical ERD, aggregates,
logical ER...). Those have owners and generators; empty files would be lies.

Exit codes: 0 created or dry-run, 1 refused, 2 usage/IO error.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), lang: null, dryRun: false, force: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--lang':
        args.lang = argv[++i];
        if (!args.lang) throw new UsageError('--lang requires a value');
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--force':
        args.force = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function readPolicy(root) {
  const p = path.join(root, '.super-code', 'policy.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function resolvePaths(root, cliLang = null) {
  const policy = readPolicy(root);
  const docs = policy && policy.docs ? policy.docs : {};
  const language = String(cliLang || process.env.SC_DOCS_LANGUAGE || docs.language || 'zh-CN').trim() || 'zh-CN';
  return {
    language,
    glossary: docs.glossary || 'CONTEXT.md',
    domain: docs.domain || 'docs/domain',
    data: docs.data || 'docs/data',
    architecture: docs.architecture || 'docs/architecture',
    adr: docs.adr || 'docs/adr',
    runbooks: 'docs/runbooks',
    docsIndex: 'docs/README.md',
  };
}

function isEnglish(language) {
  return /^en(?:$|[-_])/iu.test(String(language || ''));
}

function contextTemplate(language = 'zh-CN') {
  if (isEnglish(language)) {
    return [
      '# Glossary',
      '',
      'Status: current',
      'Last verified: ' + new Date().toISOString().slice(0, 10),
      'Owner: @unassigned',
      '',
      '> One term per section. Keep domain meaning only; omit implementation details. State "not X" when ambiguous.',
      '> Replace Owner with a real owner and update Last verified once filled.',
      '',
      '## <Term>',
      '<One-sentence definition.>',
      '',
    ].join('\n');
  }
  return [
    '# 术语表',
    '',
    'Status: current',
    'Last verified: ' + new Date().toISOString().slice(0, 10),
    'Owner: @unassigned',
    '',
    '> 一个术语一条。只放含义，不放实现。有歧义时写「不是 X」。',
    '> 填完后把 Owner 改成具体的人，并更新 Last verified。',
    '',
    '## <术语>',
    '<一句话定义。>',
    '',
  ].join('\n');
}

function constraintsTemplate(language = 'zh-CN') {
  if (isEnglish(language)) {
    return [
      '# Constraints',
      '',
      'Status: current',
      'Last verified: ' + new Date().toISOString().slice(0, 10),
      'Owner: @unassigned',
      '',
      '## Floor (always enforced, no config required)',
      '- No new `@ts-ignore` / `eslint-disable` / `# noqa`',
      '- No unimplemented stubs (`throw new Error("Not implemented")`, empty `catch`)',
      '- Do not delete or skip tests without stating why in the commit message',
      '- Never commit secrets',
      '- Never weaken this file to make a change pass',
      '',
      '## Measured Checks',
      '| Dimension | Rule | Command | When |',
      '| --- | --- | --- | --- |',
      '| Types | Zero type errors | <!-- TODO --> | On edit |',
      '| Lint | Zero errors | <!-- TODO --> | On edit |',
      '| Coverage | Incremental line & branch thresholds | <!-- TODO --> | Before delivery, CI |',
      '| Docs | Derived docs match schema | `node <plugin>/scripts/generate-docs.mjs --root . --check` | Before delivery, CI |',
      '',
      '## Exceptions',
      '| ID | Rule | Path | Reason | Owner | Expires |',
      '| --- | --- | --- | --- | --- | --- |',
      '',
    ].join('\n');
  }
  return [
    '# 约束',
    '',
    'Status: current',
    'Last verified: ' + new Date().toISOString().slice(0, 10),
    'Owner: @unassigned',
    '',
    '## 地板（永远生效，无需配置）',
    '- 不新增 `@ts-ignore` / `eslint-disable` / `# noqa`',
    '- 不留未实现 stub（`throw new Error("Not implemented")`、空 `catch`）',
    '- 不删除或跳过测试而不在 commit message 说明',
    '- 不提交 secret',
    '- 不得为了让改动通过而放宽本文件',
    '',
    '## 有数字的执行项',
    '| 维度 | 规则 | 检查命令 | 运行时机 |',
    '| --- | --- | --- | --- |',
    '| 类型 | 零类型错误 | <!-- TODO --> | 每次编辑 |',
    '| Lint | 零 error | <!-- TODO --> | 每次编辑 |',
    '| 覆盖率 | 增量行与分支按风险分级分别核算，遵守项目和 CI 下限 | <!-- TODO --> | 任务结束、CI |',
    '| 文档 | 派生件与 schema 一致 | `node <plugin>/scripts/generate-docs.mjs --root . --check` | 任务结束、CI |',
    '',
    '## 观察中，尚未强制执行',
    '| 指标 | 今天 | 方向 |',
    '| --- | --- | --- |',
    '',
    '## 例外',
    '| ID | 规则 | 路径 | 原因 | Owner | 到期 |',
    '| --- | --- | --- | --- | --- | --- |',
    '',
  ].join('\n');
}

function docsIndexTemplate(paths) {
  if (isEnglish(paths.language)) {
    return [
      '# Documentation Index',
      '',
      'Store **durable assets** here. Ephemeral task working docs belong in `.tmp/craft/<effort>/`.',
      '',
      '| Directory | Contents | Maintainer |',
      '| --- | --- | --- |',
      `| \`${paths.domain}/\` | Aggregates, domain events, state machines | Drafted with model, confirmed by owner |`,
      `| \`${paths.data}/\` | Logical ER, generated physical ERD, data dictionary, migration plans | Model + \`generate-docs\` |`,
      `| \`${paths.architecture}/\` | C4 context/container, context map | Architecture owner |`,
      `| \`${paths.adr}/\` | Architecture Decision Records (append-only) | Decision owner |`,
      `| \`${paths.runbooks}/\` | Rollout, rollback, incident playbooks | Service owner |`,
      '',
      '## Entry Files',
      '',
      `- \`${paths.glossary}\` — Glossary`,
      '- `CONSTRAINTS.md` — Floor constraints & checks',
      '',
      '## Generated Artifacts',
      '',
      '- `physical-er.md` and the generated section of `data-dictionary.md` are produced by `scripts/generate-docs.mjs`; **do not hand-edit**.',
      '',
    ].join('\n');
  }
  return [
    '# 文档索引',
    '',
    '本目录放**长期资产**（可被引用的事实）。单次需求的工作文档放 `.tmp/craft/<effort>/`，不要放这里。',
    '',
    '| 目录 | 放什么 | 谁维护 |',
    '| --- | --- | --- |',
    `| \`${paths.domain}/\` | 聚合目录、领域事件、状态机 | \`sc-model\` 起草，人确认 |`,
    `| \`${paths.data}/\` | 逻辑 ER、物理 ERD（生成）、数据字典（混合）、迁移计划 | \`sc-model\` + \`generate-docs\` |`,
    `| \`${paths.architecture}/\` | C4 context/container、上下文画布 | \`sc-model\` 起草，架构负责人确认 |`,
    `| \`${paths.adr}/\` | 架构决策记录（Nygard，append-only） | 人拍板 |`,
    `| \`${paths.runbooks}/\` | 上线、回滚、故障处理 | 人维护 |`,
    '',
    '## 入口文件',
    '',
    `- \`${paths.glossary}\` — 术语表（所有 skill 从这里读术语）`,
    '- `CONSTRAINTS.md` — 底线约束与执行项',
    '',
    '## 生成物',
    '',
    '- `physical-er.md`、`data-dictionary.md` 的结构区块由 `scripts/generate-docs.mjs` 生成，**不要手写**。',
    '- 改 schema 后跑 `generate-docs --check`，diff 即失败。',
    '',
  ].join('\n');
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`init-docs: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }

  const root = path.resolve(options.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`init-docs: project root not found: ${root}`);
    process.exit(2);
  }

  const paths = resolvePaths(root, options.lang);
  const directories = [paths.domain, paths.data, paths.architecture, paths.adr, paths.runbooks];
  const files = [
    { path: paths.glossary, content: contextTemplate(paths.language) },
    { path: 'CONSTRAINTS.md', content: constraintsTemplate(paths.language) },
    { path: paths.docsIndex, content: docsIndexTemplate(paths) },
  ];

  const created = [];
  const skipped = [];

  for (const dir of directories) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) {
      if (!options.dryRun) fs.mkdirSync(abs, { recursive: true });
      created.push(dir + '/');
    } else {
      skipped.push(dir + '/');
    }
  }

  for (const file of files) {
    const abs = path.join(root, file.path);
    if (fs.existsSync(abs) && !options.force) {
      skipped.push(file.path);
      continue;
    }
    if (!options.dryRun) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, file.content);
    }
    created.push(file.path);
  }

  const payload = { ok: true, root, dryRun: options.dryRun, created, skipped };
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`init-docs: ${root}${options.dryRun ? ' (dry-run, nothing written)' : ''}`);
    for (const item of created) console.log(`  create  ${item}`);
    for (const item of skipped) console.log(`  exists  ${item}`);
    console.log('\nNext: fill CONTEXT.md and CONSTRAINTS.md, then run sc-model or generate-docs.');
  }
}

try {
  main();
} catch (err) {
  console.error(`init-docs: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
