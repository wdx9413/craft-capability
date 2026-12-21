import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const rules = [
  [/domain|business|rules?|workflow|pricing|payment|业务|行为/i,['domain','requirements','testing']],
  [/(?:^|[^a-z])api(?:[^a-z]|$)|contract|openapi|event|\.proto$|接口|事件/i,['contracts']],
  [/schema|migration|\.sql$|数据结构/i,['contracts','data','runbooks']],
  [/architecture|module|架构|决策/i,['architecture','adr']],
  [/docker|deploy|cron|monitor|发布|监控/i,['runbooks']],
  [/package\.json|pom\.xml|pyproject|build|构建/i,['README.md','AGENTS.md']],
  [/bugfix|修复|缺陷/i,['testing','runbooks']],
  [/refactor|重构/i,['architecture']],
];
export function documentImpact(files, goal = '') {
  const sources = files.filter(f => !/\.(?:mdx?|txt|rst|adoc|css|scss)$|(?:^|\/)(?:tests?|__tests__)\/|[.-]test\./i.test(f));
  const targets = new Set();
  for (const file of sources) {
    for (const [pattern, keys] of rules) if (pattern.test(file) || pattern.test(goal)) keys.forEach(k=>targets.add(k));
  }
  return {sources,targets:[...targets]};
}

export function substantive(root,file,base) {
  const normalize = text => text.replace(/^\s*(?:\*\*)?(?:last verified|updated|最后验证|更新时间)[:：].*$/gim,'').replace(/\s+/g,'');
  const current = normalize(fs.readFileSync(path.join(root,file),'utf8'));
  if (current.length < 4) return false;
  const git = (...args) => execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']});
  const ref = base || 'HEAD';
  if (!git('ls-tree','-z',ref,'--',file)) return true;
  return current !== normalize(git('show',ref+':'+file));
}

export function relevantDocument(file, impact, paths, authoritative = []) {
  const required = impact.targets.filter(key=>authoritative.includes(key));
  if (!impact.targets.length || (file === 'README.md' && !required.length)) return true;
  return (required.length ? required : impact.targets).some(key => {
    const dir = paths?.[key] || key;
    return file === dir || file.startsWith(dir + '/');
  });
}

export function missingDocuments(files, impact, paths, authoritative = []) {
  return impact.targets.filter(key => authoritative.includes(key) &&
    !files.some(file => relevantDocument(file, impact, paths, [key])));
}
