import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listIndexedMarkdownPages } from "../index-provider.ts";
import { runCraftCtxAsync } from "../cli.ts";

function withPrivateConfig(t: test.TestContext, sourcesList: unknown[]) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-index-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const dataDir = path.join(tmp, "craft-data");
  const project = path.join(tmp, "project");
  fs.mkdirSync(path.join(dataDir, "config"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true });
  const cfgPath = path.join(dataDir, "config", "context-sources.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ sources: sourcesList }, null, 2), { mode: 0o600 });
  const prevDataDir = process.env.CRAFT_DATA_DIR;
  process.env.CRAFT_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.CRAFT_DATA_DIR;
    else process.env.CRAFT_DATA_DIR = prevDataDir;
  });
  return { tmp, dataDir, project, cfgPath };
}

test("R2: index_dir searches only Markdown pages explicitly linked from index.md and blocks traversal/symlinks/comments", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "craft-index-md-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kb = path.join(dir, "kb");
  fs.mkdirSync(path.join(kb, "notes"), { recursive: true });
  fs.writeFileSync(path.join(dir, "outside.md"), "# Secret outside\n");
  fs.writeFileSync(path.join(kb, "notes", "real.md"), "# 限流排查指南\n遇到 429 限流先查网关。\n");
  fs.writeFileSync(path.join(kb, "notes", "unlinked.md"), "# 未索引文件\n不应被召回。\n");
  fs.writeFileSync(path.join(kb, "notes", "commented.md"), "# 注释中的链接\n");
  fs.symlinkSync(path.join(dir, "outside.md"), path.join(kb, "notes", "linked.md"));
  fs.writeFileSync(
    path.join(kb, "index.md"),
    [
      "---",
      "title: KB Index",
      "---",
      "# Index",
      "- [Real](notes/real.md)",
      "- [Traversal](../outside.md)",
      "- [Symlink](notes/linked.md)",
      "- [External](https://example.com/a.md)",
      "<!-- [Commented](notes/commented.md) -->",
      "```md",
      "[Fenced](notes/unlinked.md)",
      "```",
    ].join("\n"),
  );
  const pages = listIndexedMarkdownPages(kb);
  assert.deepEqual(pages, ["notes/real.md"]);
});

test("R4 + R11: index_dir resolves Obsidian [[slug]] wiki links with portable ${ENV} paths via craft-ctx search", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "craft-wiki-portable-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wiki = path.join(root, "wiki");
  fs.mkdirSync(path.join(wiki, "troubleshooting"), { recursive: true });
  fs.mkdirSync(path.join(wiki, "decisions"), { recursive: true });
  fs.writeFileSync(path.join(wiki, "troubleshooting", "rate-limit-429.md"), "# 模型路由限流致合成失败\n排查 429 限流配额。\n");
  fs.writeFileSync(path.join(wiki, "decisions", "eval-plan.md"), "# 新资产评测方案\n走线上链路。\n");
  fs.writeFileSync(path.join(wiki, "troubleshooting", "orphan.md"), "# 孤儿页面 429 限流\n不在 index.md。\n");
  fs.writeFileSync(
    path.join(wiki, "index.md"),
    "# Wiki\n\n## Troubleshooting\n- [[rate-limit-429]] — 模型路由限流致合成失败\n\n## Decisions\n- [[eval-plan]] — 新资产评测方案\n",
  );

  const prevEnv = process.env.CRAFT_TEST_WIKI_ROOT;
  process.env.CRAFT_TEST_WIKI_ROOT = root;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.CRAFT_TEST_WIKI_ROOT;
    else process.env.CRAFT_TEST_WIKI_ROOT = prevEnv;
  });

  const { project, cfgPath } = withPrivateConfig(t, [
    {
      id: "work-wiki",
      provider: "index_dir",
      mode: "read_only",
      scope: "global",
      tier: "company",
      root: "${CRAFT_TEST_WIKI_ROOT}",
      folder: "wiki",
    },
  ]);

  const denied = await runCraftCtxAsync(["search", "限流", "--source", "work-wiki"], project);
  assert.match(denied.output, /project_binding_required/);
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.sources[0].projectRoot = project;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const tmpOther = fs.mkdtempSync(path.join(path.dirname(project), "other-"));
  const wrong = await runCraftCtxAsync(["search", "限流", "--source", "work-wiki"], tmpOther);
  assert.match(wrong.output, /wrong_project/);
  const docRes = await runCraftCtxAsync(["sources", "doctor", "--source", "work-wiki"], project);
  assert.equal(docRes.exitCode, 0, docRes.output);
  assert.equal(JSON.parse(docRes.output).sources[0].status, "ready");
  assert.equal(JSON.parse(docRes.output).sources[0].tier, "company");

  const searchRes = await runCraftCtxAsync(["search", "限流", "--source", "work-wiki", "--json"], project);
  assert.equal(searchRes.exitCode, 0, searchRes.output);
  const parsed = JSON.parse(searchRes.output);
  assert.equal(parsed.scanned, 2);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].document, "troubleshooting/rate-limit-429.md");
});

test("R5: boundary-check enforces personal/work/company isolation and blocks cross-tier overlap", async (t) => {
  const dirs = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "craft-r5-")));
  t.after(() => fs.rmSync(dirs, { recursive: true, force: true }));
  const personalDir = path.join(dirs, "personal-brain");
  const companyDir = path.join(dirs, "company-wiki");
  fs.mkdirSync(path.join(personalDir, "notes"), { recursive: true });
  fs.mkdirSync(path.join(companyDir, "wiki"), { recursive: true });

  // 1) Clean separation passes boundary-check
  const clean = withPrivateConfig(t, [
    { id: "personal-notes", provider: "local_dir", mode: "read_only", scope: "global", tier: "personal", root: personalDir, folder: "notes" },
    { id: "company-wiki", provider: "index_dir", mode: "read_only", scope: "global", tier: "company", root: companyDir, folder: "wiki" },
  ]);
  const okRes = await runCraftCtxAsync(["sources", "boundary-check"], clean.project);
  assert.equal(okRes.exitCode, 0, okRes.output);
  assert.equal(JSON.parse(okRes.output).ok, true);

  // 2) Overlapping personal & company paths fail boundary-check
  fs.writeFileSync(
    clean.cfgPath,
    JSON.stringify({
      sources: [
        { id: "personal-notes", provider: "local_dir", mode: "read_only", scope: "global", tier: "personal", root: personalDir, folder: "notes" },
        { id: "leaked-company", provider: "index_dir", mode: "read_only", scope: "global", tier: "company", root: personalDir, folder: "notes" },
      ],
    }),
    { mode: 0o600 },
  );
  const badOverlap = await runCraftCtxAsync(["sources", "boundary-check"], clean.project);
  assert.equal(badOverlap.exitCode, 1);
  const blocked = await runCraftCtxAsync(["search","private","--source","personal-notes"],clean.project);
  assert.match(blocked.output,/company_isolation_violation/);
  assert.equal(JSON.parse(badOverlap.output).ok, false);
  assert.equal(JSON.parse(badOverlap.output).violations[0].code, "cross_tier_path_overlap");

  // 3) Company source trying to curate into personal_brain is rejected at load time
  fs.writeFileSync(
    clean.cfgPath,
    JSON.stringify({
      sources: [
        {
          id: "illegal-export",
          provider: "git",
          mode: "curate",
          scope: "global",
          tier: "company",
          format: "personal_brain",
          root: personalDir,
          folder: "local/craft",
          include: ["knowledge"],
        },
      ],
    }),
    { mode: 0o600 },
  );
  const badExport = await runCraftCtxAsync(["sources", "list"], clean.project);
  assert.equal(badExport.exitCode, 1);
  assert.equal(JSON.parse(badExport.output).reason, "company_isolation_violation");

  // 4) M3 regression: one source with an unset ${ENV} must not break other valid sources in list/doctor
  fs.writeFileSync(
    clean.cfgPath,
    JSON.stringify({
      sources: [
        { id: "personal-notes", provider: "local_dir", mode: "read_only", scope: "global", tier: "personal", root: personalDir, folder: "notes" },
        { id: "unconfigured-env", provider: "index_dir", mode: "read_only", scope: "global", tier: "company", projectRoot: clean.project, root: "${CRAFT_UNSET_ENV_VAR_XYZ}", folder: "wiki" },
      ],
    }),
    { mode: 0o600 },
  );
  const listWithUnset = await runCraftCtxAsync(["sources", "list"], clean.project);
  assert.equal(listWithUnset.exitCode, 0, listWithUnset.output);
  assert.equal(JSON.parse(listWithUnset.output).sources.length, 2);
  const docPersonal = await runCraftCtxAsync(["sources", "doctor", "--source", "personal-notes"], clean.project);
  assert.equal(docPersonal.exitCode, 0, docPersonal.output);
  const docUnset = await runCraftCtxAsync(["sources", "doctor", "--source", "unconfigured-env"], clean.project);
  assert.equal(docUnset.exitCode, 1);
  assert.equal(JSON.parse(docUnset.output).sources[0].reason, "unresolved_portable_path_env");
});

test('personal recall filters trials, expired and malformed notes before ranking', async t => {
  const {project, tmp, cfgPath} = withPrivateConfig(t, []);
  const notes = path.join(tmp,'brain','notes');
  fs.mkdirSync(notes,{recursive:true});
  fs.writeFileSync(cfgPath,JSON.stringify({sources:[{id:'brain',provider:'local_dir',mode:'read_only',
    tier:'personal',scope:'global',root:path.dirname(notes),folder:'notes'}]}));
  for (const [key,due,status] of [
    ['current',null,'~~~md\n状态：待验证\n~~~\n状态：已验证\n状态：待验证'],
    ['comma',null,'状态：待验证，仍需复核'],['code',null,'状态：`待验证`'],
    ['list',null,'- **状态**：待验证（补样本）'],['indent',null,'  状态：待验证。'],['period',null,'状态：待验证.'],
    ['pending',null,'**状态　待验证。**'],['old','2001-01-01',''],['invalid','2031-02-29','']
  ]) fs.writeFileSync(path.join(notes,key+'.md'), '<!-- '+JSON.stringify({
    created:'2000-01-01',title:'check',tags:['实验'],due})+' -->\n'+status);
  fs.mkdirSync(path.join(notes,'archive'));
  fs.copyFileSync(path.join(notes,'current.md'),path.join(notes,'archive','old.md'));
  fs.writeFileSync(path.join(notes,'broken.md'),'check');
  const result = await runCraftCtxAsync(['search','check','--source','brain','--json'], project);
  assert.deepEqual(JSON.parse(result.output).items.map((item:{document:string})=>item.document),['current.md']);
});

test('implicit work sources require a project and cannot restore into global memory', async t => {
  const {project,tmp,cfgPath} = withPrivateConfig(t, []);
  const source = {id:'legacy', provider:'local_dir', scope:'global', root:tmp, folder:'legacy'};
  fs.mkdirSync(path.join(tmp,'legacy'));
  fs.writeFileSync(cfgPath,JSON.stringify({sources:[{...source,mode:'read_only'}]}));
  assert.match((await runCraftCtxAsync(['search','query','--source','legacy'],project)).output,/project_binding_required/);
  fs.writeFileSync(cfgPath,JSON.stringify({sources:[{...source,mode:'mirror',projectRoot:project,include:['knowledge']}]}));
  assert.match((await runCraftCtxAsync(['restore','plan','--source','legacy'],project)).output,/restricted_mirror_requires_local_scope/);
});
