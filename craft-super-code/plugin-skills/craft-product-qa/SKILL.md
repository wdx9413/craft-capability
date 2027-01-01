# craft-product-qa

只处理独立产品验收。通用结果核对、工作台复核和自测都不能替代本阶段。由独立验收人或隔离代理执行，无法取得独立身份时报告阻塞，不再派发验收。开发者不能换标签自验。先读 ../../bin/craft-delivery.mjs status --json 的逐项预期和测试状态，核对当前工作树。通过真实入口在授权的隔离环境操作，检查用户可见结果与关键失败路径。缺凭据、权限或环境记 blocked，不代替用户批准或发布。
验收会话须独立于实现者和代码评审者。用自己的会话身份运行 node ../../bin/craft-delivery.mjs qa --root DIR --task-id ID --actor SESSION --data JSON 登记全部条目。每项包含 item、result（pass、fail 或 blocked）、observed 和 evidence（可复核的脱敏记录或路径）。回读 status。代码或验证变化后重新验收。路径相对本技能目录，始终指定项目根目录。

从原需求提取入口、动作、预期和不适用反例。验证原入口能完成原动作，避免把跳转、模拟响应当作真实业务成功。验收项以 [L0] 到 [L5] 开头时，pass 必须填 level 并满足最低等级。等级依次为静态检查、单测、组合回放、安装包调用、真实宿主或业务、独立长期观察。等级由验收者声明，须核实证据。

## 页面验收

用户或项目未指定其他入口时默认用 ego-lite。先读 ego-browser Skill 并运行 `ego-browser skill`，在同一任务空间复用现有登录态。CLI 受阻只回退 ego-browser MCP。通道不可用记工具阻塞，不判登录失效或业务失败。登录、权限与页面未就绪分别核实，写入必须回读同一对象，结果不明时先核对，禁止盲目重放。隔离 E2E 测试不证明已登录业务页面可用。

受管任务允许记录时用 `craft-delivery browser --task-id TASK --data JSON` 登记观测。按主技能的 references/checks.md 选择枚举，不填地址、正文、凭据或账号。观测回执不替代独立 qa。
