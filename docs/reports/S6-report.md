# S6 测试仓端到端验收记录

**进度。** 已在 GitCode 测试仓跑完人类作者角色的合成场景。补齐了可公开的待确认项摘要及独立的面板权限。机器人三轮上限和人工接手已通过本地回放。SuperAgent 实际接单和开 PR、人工参与验收及平台强制阻断仍待验证。

## 人类作者角色的真实 GitCode 回放

[测试 PR #7](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/7) 由仓主身份创建。测试脚本生成合成改动，并用测试操作员在本机面板执行人工裁决流程。Git、GitCode、SQLite 和本机 HTTP 使用真实实现。模型使用受控替身，本场景的待确认项由引擎按确定性规则生成。

1. PR 改动 `REVIEW.md`，插件识别到评审规则被修改。GitCode 摘要显示一项待人工确认，面板显示对应文件。实时查询返回 `needs_human`。空理由的裁决返回 HTTP 400，测试操作员填写可审计的理由后，当前代码版本得到 `pass`。
2. 关闭本机评审服务后运行合并前检查，脚本退出 `1`，提示无法实时读取评审结论。
3. 推送一个只添加验收说明的新提交。旧版请求返回 HTTP 409，尚未审过的新提交返回 `missing`。复审后新版得到 `pass`。已经裁决的规则修改本轮没有再变更，增量评审保留原处置。
4. 目标分支的临时规则只允许仓主合并。发布评审的机器人尝试普通合并，平台返回 HTTP 405。仓主在实时查询新版通过后将其合并到隔离分支。读回远端提交核对一致，随后移除临时保护规则并确认保护列表已恢复。

选定原始输出如下。

```jsonl
{"label": "s6 dsh-review", "action": "initial", "runId": "run-7d7be6f0-ae85-46e4-b8f2-8c315d2dbf99", "head": "89724d9cbb5fa7cba6135a9465e08db7e23ed7d3", "finding": "review-config-change", "publishedSummaryId": "205377187", "before": "needs_human", "emptyReasonStatus": 400, "after": "pass", "role": "local test operator"}
{"label": "s6 dsh-review", "action": "outage", "exit": 1, "output": "无法实时读取评审结论"}
{"label": "s6 dsh-review", "action": "new-head-before-review", "old": {"status": 409, "allowed": false, "error": "stale_version"}, "updated": {"status": 200, "repo": "Inori-KJT/Review-Test-for-Codex-on-ttdev", "pr": 7, "base": "b3935af91776b4d3a40ad5e6bea039255f732f60", "head": "b03b8c45d7cea7bea81485416b9cc6248ae62642", "conclusion": "missing", "allowed": false}}
{"label": "PUT v5 /pulls/7/merge", "http": 405}
{"label": "s6 controlled human-role merge", "pr": 7, "target": "s6/human-base-1796029285", "head": "b03b8c45d7cea7bea81485416b9cc6248ae62642", "sha": "c8fbc9f4b4e5838895649a1e4e403dd7c886c8e9", "actor": "Inori-KJT"}
{"label": "GET v5 /protect_branches", "http": 200, "result": []}
```

## 复核结果与待验收项

- `npm test` 通过 209 项。两个 TypeScript 配置均通过。导师版 SuperAgent 在独立环境用 `vitest run tests/pr-workflow.spec.ts tests/github-read.spec.ts tests/github-pr-verify.spec.ts` 复核了 39 项，这些测试使用平台替身。
- 已在真实平台验证旧版结论拒绝、服务停机拒绝、待人工确认项摘要、面板裁决、机器人无权合并和指定人合并。PR #7 使用当时的旧摘要。本地发布回放确认新摘要逐条显示待确认的类型和编号，面板可用相同编号查找，敏感详情留在面板。
- 启用评论或门禁的实例要求独立的面板操作员凭据。回环 HTTP 实测含权限验证，CI 查询凭据无法作为操作员裁决。可执行任意代码的 worker 需要独立的系统账号或容器，以保护评审服务的凭据。
- SuperAgent 端到端要由真实 worker 接单、开 PR、推送修复。本地回放使用真实 Git、轮询器、SQLite 和 HTTP 门禁，替身平台显式给出机器人推送来源。第三轮仍有缺陷时转人工，第四次机器人提交不会调用模型，人提交修复后可以通过门禁。正式联调还需验证真实工单和推送来源。容器已有 DSH `0.2.2-alpha.3` 和 SuperAgent 快照。仓主缓存存在，`tokenstest-bot` 的 GitCode 授权缓存已失效，真实机器人链路待此身份恢复。人工验收仍需实际操作员独立完成审批和裁决。
- 本次验证指定人员遵循实时检查后手动合并。S5 报告中「GitCode 合并入口强制使用当前结论」仍待验收，S6 暂缓完成标签。本轮提交保留在本地，未使用付费模型。

补齐后的本地回放选定输出如下。

```jsonl
{"startMissingOperator":"rejected","startIdenticalCredentials":"rejected","anonymousPanel":401,"operatorPanel":200,"ciBearerOnPanel":401}
{"step":"bot","requested":3,"recorded":3,"status":"done","conclusion":"needs_human","allowed":false}
{"step":"bot","requested":4,"recorded":3,"status":"needs_human","conclusion":"needs_human","allowed":false}
{"step":"human","afterFix":"pass","reopened":true,"manualAttempt":2,"writes":0}
```
