# 仓库分支角色

先在目标仓根目录运行 `node <plugin_root>/bin/craft-worktree.mjs topology --json`。检查 `branchRoles`、`protectedBranches` 和 `workflows`。不同仓库分别确认。分支用途和发布顺序可以指导规划，推送、合并、部署或清理权限须另外核对。

团队可在仓库根目录的 `craft-branches.yaml` 维护角色和推广目标，避免 `.craft/` 被忽略时无法共享。新文件只接收 `git.branchRoles` 和 `git.workflows.<type>.promote`。先用 `git check-ignore -v craft-branches.yaml` 核对仓库忽略规则。若已有团队 `.craft/config.yaml`，可直接在其中写入同样的配置。个人差异写入当前工作树的 `.craft/config.local.yaml`。下面使用示例名称，按仓库实际情况填写。purpose 和 evidence 可选，只写简短用途和非敏感文档索引。不要在这些字段放命令或授权。

```yaml
git:
  branchRoles:
    trunk:
      branch: stable
      purpose: 接收已审核的修改
      evidence: docs/delivery.md
    test:
      branch: integration
      purpose: 联调
    staging:
      branch: deploy/candidate
      purpose: 预发验收
    sandbox:
      branch: demo
      purpose: 内部演示
  workflows:
    hotfix:
      promote: [deploy/candidate, stable]
```

- `trunk` 指主干，`test` 指测试，`staging` 指预发。其他共享用途可自定义小写英文角色名，支持数字、下划线和短横线。每层最多 32 个角色，分支名填确切短名。角色按名称整条覆盖，输出 source 标注来源。
- 主干优先用当前工作树的本地配置、团队 .craft/config.yaml、craft-branches.yaml，随后读取主工作树的团队分支配置（不读取其个人配置），再查带 git-topology 或 workflow 标签的仓库级 Context 记录中的 mainBranch。均未设置时读取本地缓存的 origin/HEAD，最后才兼容已有 main 或 master。没有依据时 mainBranch 为 null，普通分支自动决策返回 choose，先确认主干。不会联网刷新远端。
- 旧 mainBranch、envBranches 仍可用。同层 trunk 优先于 mainBranch。显式 workflows 的 promote 写实际分支名。自定义 base、prefix 等仅可在当前工作树的 .craft 配置中设置。默认功能、修复和重构顺序为测试、预发、主干；热修复为主干、预发；文档只进主干。未声明的环境会略过。旧 envBranches 里显式声明的 test、pre 可分别作为测试、预发。没写环境时，旧输出中的 test、pre 只是兼容保护项。
- 受保护范围取各层已知主干、环境、角色、各层显式推广目标和兼容保护项的并集，另含 release/ 前缀。个人覆盖不会解除团队分支保护。解析失败先修复配置。主工作树未提交的团队文件仅在本机关联工作树可见，跨机器共享仍需确认配置已纳入仓库。执行前核实分支存在、来源和对应环境，配置本身不证明部署已完成。
