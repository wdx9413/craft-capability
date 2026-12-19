import { accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

const catalog = {
  browser: ['playwright', 'chromium', 'google-chrome'],
  api: ['curl', 'http'],
  logs: ['rg', 'jq', 'loginsight'],
  repository: ['git', 'gh', 'glab'],
  knowledge: ['dknow', 'smartwork'],
  database: ['sqlite3', 'psql', 'mysql'],
};
const hints = {
  browser: /浏览器|页面|browser|playwright/iu,
  api: /接口|api|http/iu,
  logs: /日志|log|trace/iu,
  repository: /仓库|合并|git|pull request/iu,
  knowledge: /知识|文档|wiki/iu,
  database: /数据库|sql|database/iu,
};
const [command, category, task] = process.argv.slice(2);
const byTask = category === '--task' && Boolean(task?.trim());
if (command !== 'discover' || (category && !byTask && !Object.hasOwn(catalog, category))) {
  console.error('Usage: craft-tools discover [category | --task TEXT]');
  process.exitCode = 2;
} else {
  const dirs = (process.env.PATH || '').split(delimiter).filter(isAbsolute);
  const available = (name) => dirs.some((dir) => {
    try { accessSync(join(dir, name), constants.X_OK); return true; } catch { return false; }
  });
  console.log(JSON.stringify(Object.fromEntries(Object.entries(catalog)
    .filter(([key]) => (byTask ? hints[key].test(task) : !category || category === key))
    .map(([key, tools]) => [key, tools.filter(available)]))));
}
