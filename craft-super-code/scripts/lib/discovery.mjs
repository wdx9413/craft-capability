// Prompt text is only a selector. Never interpolate it into tool arguments or guidance.
const requests = /修复|重构|排查|调试|改造|修改|优化|实现|检查|分析|评审|定位|开发|\b(?:fix|debug|refactor|investigate|implement|review|analy[sz]e|optimi[sz]e)\b/iu;
const avoid = /不要|不需要|禁止|别动|仅讨论|只解释|\b(?:avoid|never|do not|don't|explain only)\b/iu;
const targets = [
  ['protection', /敏感|脱敏|泄漏|隐私|\b(?:pii|redact|sensitive|privacy)\b/iu, 'craft-doctor 核对 craft-datasec 当前保护'],
  ['usage', /用量|成本|预算|\b(?:tokens?|usage|costs?)\b/iu, 'craft-usage trace --focus 看当前目录、summary 看用量'],
  ['compression', /日志|堆栈|长输出|\b(?:logs?|stacktrace|traceback)\b/iu, 'craft-slim 保留失败行，按需展开'],
  ['recall', /之前|历史|上次|复发|再次|\b(?:previous|again|regression)\b/iu, 'craft-ctx 核对项目经验，采用才绑定 useId'],
  ['impact', /代码|接口|调用|模块|字段|函数|跨仓|测试|\b(?:code|api|function|tests?|callers?)\b/iu, 'craft-cb outline 或 impact 查影响范围，先看相关符号'],
  ['verification', /这个问题|报错|缺陷|构建|编译|\b(?:bugs?|build|compile)\b/iu, 'craft-verify 核对失败用例'],
];

export function discover(prompt, signals = {}, env = process.env) {
  if (env.SC_DISCOVERY === 'off' || typeof prompt !== 'string' || prompt.length > 8192 ||
    avoid.test(prompt) || !requests.test(prompt)) return '';
  const route = targets.find(([, pattern]) => pattern.test(prompt));
  if (!route) return '';
  const [role, , hint] = route;
  const counts = signals.protection?.counts;
  if (counts?.denials || counts?.stopRequests || env.CRAFT_DATASEC_BLOCK_SHELL === '1') {
    return '先用 craft-doctor 核对保护限制，未确认前停止相关操作，不要重试被阻断的命令。';
  }
  const source = signals[role]?.source;
  if (source === 'external') return '先核对已选外部工具的任务证据，缺失时手动复核，不自动切换。';
  if (source === 'disabled' || source === 'unavailable' || (role === 'compression' && env.CRAFT_SLIM === 'off')) {
    return '相关工具已禁用或不可用，手动核对当前任务，不自动安装。';
  }
  if (role === 'compression' && env.CRAFT_SHELL_REWRITER && env.CRAFT_SHELL_REWRITER !== 'craft-slim') {
    return '已有命令改写器，避免冲突，不叠加 craft-slim 自动改写。';
  }
  return `已安装且获授权时用 ${hint}。不可用时手动核对。`;
}
