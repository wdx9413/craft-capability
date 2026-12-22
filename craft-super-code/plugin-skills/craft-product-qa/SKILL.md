# craft-product-qa

由独立验收人或隔离代理执行。开发者不能换标签自验。先读 ../../bin/craft-delivery.mjs status --json 的逐项预期和测试状态，核对当前工作树。通过真实入口在授权的隔离环境操作，检查用户可见结果与关键失败路径。缺凭据、权限或环境记 blocked，不代替用户批准或发布。
验收会话须独立于实现者和代码评审者。用自己的会话身份运行 node ../../bin/craft-delivery.mjs qa --root DIR --task-id ID --actor SESSION --data JSON 登记全部条目。每项包含 item、result（pass、fail 或 blocked）、observed 和 evidence（可复核的脱敏记录或路径）。回读 status。代码或验证变化后重新验收。路径相对本技能目录，始终指定项目根目录。
