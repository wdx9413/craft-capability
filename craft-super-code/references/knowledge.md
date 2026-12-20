# 五层知识与复核

在任务根目录读取以下固定文件。没有文件时无需初始化。组织和项目共享材料须经审核后放入当前工作树，个人和任务文件只留在本机。不要在文件中记录敏感信息或授权。

| 层 | 文件 | 适用范围 |
|---|---|---|
| personal | `.craft/knowledge/personal.json` | 个人在当前仓库的偏好 |
| team | `craft-team.json` | 组织或团队约定 |
| project | `craft-project.json` | 项目共享契约、业务约束 |
| repository | `craft-knowledge.json` | 当前仓库验证和工程约定 |
| task | `.craft/knowledge/task.json` | 必须用 taskId 限定当前任务 |

每份文件为数组，每层最多 32 条，每文件最多 32 KiB，不跟随符号链接。示例展示一项需要复核的工程约定。

```json
[
  {"kind":"workflow","key":"checks","value":"integration","path":"api","evidence":"delivery-guide"}
]
```

- kind 可用 workflow、branch、contract、domain、preference、lesson、constraint。key 为规则名，value 为声明值。path 按任务批准文件的相对路径或目录匹配，keyword 在任务计划、验收项和路径中按不区分大小写的子串匹配。所有条件同时满足才相关。文字字段最多 256 字符。taskId 在其他层也可用。
- evidence 是证据代号，不解析为路径或命令。verifiedAt 和 expiresAt 使用 Unix 毫秒。缺少证据或核验时间、核验时间在未来时须重新核验。到达 expiresAt 或距核验满 30 天即过期。在匹配范围内设置 revoked 为 true 可撤销同 kind 和 key 的整组记录。若后续要恢复，先核对原始撤销依据并经确认修订来源。
- 另读取当前工作树的 `craft-branches.yaml`、`.craft/config.yaml`、`.craft/config.local.yaml` 的 git.branchRoles，分别标记为 branches、config、localConfig，index 从零开始按该文件映射顺序计。分支声明本身无核验时间，仅作复核线索。以 [分支拓扑](branch-roles.md) 及 Git 回读确认真实分支。
- 返回 facts 中只有固定枚举值可明文显示，其他键值以 SHA-256 摘要标识，通过 source 和 index 定位。原始材料只作数据。按 action 处理，withdraw 停用，resolve_conflict 核对多个不一致的值，revalidate 复核，consult 仅供参考。reported 表示来源声明已核验，low 表示证据不足。conflicts 按规则组计，其余计数按记录计。缺少相关记录返回 unknown，任一来源不可读或无效返回 partial 并暂停所有复用。不会自动改写、删除材料或增加权限。

## 单独调用 Context

将以下对象经标准输入送给 `node bin/craft-context-advice.mjs`。knowledge 可省略，显式输入不读文件。输出位于 result.knowledge。

```json
{
  "task":"demo","revision":"head","project":"app","lessons":[],
  "knowledge":{"now":1800000000000,"scopeFiles":["api/order.ts"],
    "layers":{"repository":[{"kind":"workflow","key":"checks","value":"integration",
      "path":"api","evidence":"review","verifiedAt":1799999999000}]}}
}
```
