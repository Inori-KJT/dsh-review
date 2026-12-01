# S7 接入 SuperAgent

## 第 2 轮 · W2 发现查询

**结论。** 已验证 DR 的只读服务能向获授权的调用方返回当前 PR 的结构化发现。真实 Worker 的绑定、送达及自动处理属于后续轮次。

### 做了什么

- `src/app/findings.ts` 与 `src/app/http.ts` 提供 `GET /review/api/findings?repo=<属主/仓库>&pr=<正整数>&head=<完整提交号>`。客户端在 Authorization 请求头中使用 Bearer 身份。仓库名和版本同时受校验，响应禁止缓存。源提交由调用方指定，目标提交取自平台。查询期间平台前后两次返回的代码版本及 PR 需求说明须一致，且 PR 必须处于开放状态。
- `src/app/scheduler.ts` 按当前运行与已审依据取本地结果，同一提交被重新评审时拒绝交付过期运行。普通建议和阻断项提供编号、状态、标题、触发条件、后果、位置与证据位置。待人工处理及已裁决项只交付编号和状态。未核实的候选不交付。
- `src/index.ts` 增加可选的 `findingsRepos` 仓库授权名单，`src/app/gate.ts` 共用 Bearer 校验。默认关闭。启用时宿主从环境读取 `DSH_REVIEW_FINDINGS_TOKEN`，面板另需 `DSH_REVIEW_OPERATOR_TOKEN`。Worker、面板、CI 的凭据必须独立。此权限授予服务读取名单内仓库的能力，某个具体工单是否受委派处理某个 PR 仍由 SA 接入环节判定。
- `src/stages/agents.ts` 补充发现提交工具的证据字段。原有存储支持代码位置，但此前宿主提供给模型的工具参数没有声明这项。字段可选，历史结果缺证据时返回空列表。

| 响应 | 调用方如何处理 |
|---|---|
| 200 | 已完成。读取 `runId`、`base`、`head`、`partial` 与 `findings`。空列表表示无可交付的发现。合并判定仍由门禁查询负责。 |
| 202 | 当前版本没有结果，或运行仍在等待完成。稍后补读。 |
| 400 / 401 / 403 / 404 | 依次表示请求格式有误、身份无效、仓库未授权、接口尚未启用。 |
| 409 | PR 关闭、代码或需求已变、运行已替换或当前运行无法交付。按错误码重新同步或请人检查，不沿用上次意见。 |
| 503 | 平台或本地结果读取失败。稍后查询。 |

### 测试结果

初次运行三条 W2 用例均失败，Worker 请求误入面板鉴权，旧提交用例的实际结果为 401，期望为 409。额外的并发处置用例发现，查询期间人工驳回意见时客户端仍能拿到处置前的正文。修复后，服务在最后一次平台核对后读取与裁决串行的本地快照。

在仓库根目录运行以下命令。新增六条 W2 测试，另在原有真实 Git 回放中检查 Worker 所收到的证据。

```bash
node --test tests/s7-findings.test.ts tests/s5-gate.test.ts
npm test
./node_modules/.bin/tsc -p tsconfig.json
./node_modules/.bin/tsc -p tsconfig.pure.json
```

全量测试原始输出摘录如下。两次类型检查均以 0 退出。

```text
ℹ tests 217
ℹ pass 217
ℹ fail 0
ℹ skipped 0
```

### 注入缺陷回放

`tests/s5-gate.test.ts` 在临时 Git 仓库中把边界判断从大于等于改为大于。Git、HTTP 和 SQLite 使用实际实现，平台和评审模型使用受控替身。全量测试的输出如下。

```json
{"case":"S7-W2","old":409,"current":200,"findings":[{"id":"run-37e0388f-3045-4181-a59a-cc6a7fb82826:f-df70610915d8066373598211b00b7dee3c9b0e63","status":"blocking","severity":"important","title":"Exact minimum is rejected","trigger":"输入恰好等于门槛","outcome":"函数错误地返回 false","location":{"path":"threshold.js","startLine":2,"endLine":2},"evidence":[{"path":"threshold.js","startLine":2,"endLine":2}]}]}
```

### 待验证与下一步

本轮验证服务端读取，未调用付费模型。Worker 在何时补读、如何确认工单委派，以及只在群聊或 Issue 里出现的任务意图如何交接，仍待开发。下一轮从一个 PR 描述为空、工单已有经确认验收条件的场景开始。S7 完成标签待整步验收。
