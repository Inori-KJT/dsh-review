# S6 测试仓端到端验收记录

**进度。** 已在真实 GitCode 跑通人类作者角色和 SuperAgent 工单角色的合成场景。补齐了待确认项、面板权限和推送来源识别。真实模型驱动的 SuperAgent、团队操作员独立裁决和平台强制阻断仍待验收。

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

- `npm test` 通过 211 项。两个 TypeScript 配置均通过。导师版 SuperAgent 在独立环境用 `vitest run tests/pr-workflow.spec.ts tests/github-read.spec.ts tests/github-pr-verify.spec.ts` 复核了 39 项，这些测试使用平台替身。
- 已在真实平台验证旧版结论拒绝、服务停机拒绝、待人工确认项摘要、面板裁决、机器人无权合并和指定人合并。PR #7 使用当时的旧摘要。本地发布回放确认新摘要逐条显示待确认的类型和编号，面板可用相同编号查找，敏感详情留在面板。
- 启用评论或门禁的实例要求独立的面板操作员凭据。回环 HTTP 实测含权限验证，CI 查询凭据无法作为操作员裁决。可执行任意代码的 worker 需要独立的系统账号或容器，以保护评审服务的凭据。
- 本地回放使用真实 Git、轮询器、SQLite 和 HTTP 门禁，替身平台显式给出机器人推送来源。真实平台的自动归因结果见下节。容器已有 DSH `0.2.2-alpha.3` 和 SuperAgent 快照。人工验收仍需实际操作员独立完成审批和裁决。
- 本次验证指定人员遵循实时检查后手动合并。S5 报告中「GitCode 合并入口强制使用当前结论」仍待验收，S6 暂缓完成标签。本轮提交保留在本地，未使用付费模型。

补齐后的本地回放选定输出如下。

```jsonl
{"startMissingOperator":"rejected","startIdenticalCredentials":"rejected","anonymousPanel":401,"operatorPanel":200,"ciBearerOnPanel":401}
{"step":"bot","requested":3,"recorded":3,"status":"done","conclusion":"needs_human","allowed":false}
{"step":"bot","requested":4,"recorded":3,"status":"needs_human","conclusion":"needs_human","allowed":false}
{"step":"human","afterFix":"pass","reopened":true,"manualAttempt":2,"writes":0}
```

## SuperAgent 工单与真实推送归因

在隔离的 SuperAgent runtime 中，以合成请求触发工单和 worker，由脚本代替模型执行 worker 的命令。机器人凭据在 worker 目录推送改动并从 GitCode 创建 PR。`orchestrator_report` 读取真实 PR 元数据，验证仓库、作者和工作分支，将 PR 绑定到真实工单。`dsh-review` 使用真实 GitCode、Git、SQLite、HTTP 和生产轮询器，评审模型使用确定性替身。该回放验证了两套系统的工单和版本交接，模型选择和自动读取结构化评审意见没有进入此回放。[测试 PR #10](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/10)

GitCode 的 PR 列表提供了 head，推送者由仓库事件 API 提供。适配器接受实际返回的 `events` 包装和数组。生产轮询按同仓源分支和 head 匹配事件，对已有待修复或待人工确认结论的 PR，只有配置中的开发机器人实际推送才计入修复轮次。事件暂缺时延后一轮，仍缺时记录日志并走普通复审，避免因平台事件缺失而跳过代码检查。跨仓 PR 走普通复审。[GitCode 仓库推送事件接口](https://docs.gitcode.com/en/docs/repos/)

在 #10 的真实 GitCode 分支上，第一次与第二次机器人修复返回 `needs_fix`，第三次返回 `needs_human`。第四次机器人推送保持三轮并且评审调用为零。之后仓主身份在同一分支修复，轮次仍为三，门禁对该提交返回 `pass`。每次推送都用真实平台验证前一提交的查询返回 409。以下为选定回放输出。

```jsonl
{"pr":10,"ticket":"7c90eb2773b7fce6de0a33543eba4c7b","workerSession":"worker-7c90eb2773b7fce6de0a33543eba4c7b","bound":true}
{"actor":"tokenstest-bot","head":"37597bc0c03c2b5574328b4616c40e29f5659615","source":"bot_fix_push","round":3,"calls":3,"conclusion":"needs_human","allowed":false,"priorHttp":409}
{"actor":"tokenstest-bot","head":"662ac0de380607ef59ca0ff0d89e17d40fc393eb","source":"bot_fix_push","round":3,"stop":"repair_limit","calls":0,"conclusion":"needs_human","allowed":false,"priorHttp":409}
{"actor":"Inori-KJT","head":"ee87e348dee105ebd110e62c688620436167d687","source":"human_push","round":3,"calls":3,"conclusion":"pass","allowed":true,"priorHttp":409}
```

最终用隔离目标分支验证了合并权限。平台拒绝 `tokenstest-bot` 的普通合并请求并返回 HTTP 405，仓主身份普通合并成功。合并前核对 head、base 和验收描述与回放一致，合并后读回远端目标分支并确认临时保护规则已恢复。本场景使用仓主凭据模拟被授权合并人。

```jsonl
{"label":"PUT v5 /pulls/10/merge","http":405}
{"label":"s6 SuperAgent fixture merged by owner","pr":10,"head":"ee87e348dee105ebd110e62c688620436167d687","target":"s6/sa-base-1796030690993","merge":"e5ac6bd7ebc285ea038fb8621e1ffa0edd139868"}
{"label":"GET v5 /protect_branches","http":200,"result":[]}
```

## 第 5 轮 · 真实 Worker 的本地修复与平台准备

**结论。** 已验证 DeepSeek Flash 在原生 DSH 会话里，能接收导师版 SA 工单投递的阻断意见，核对提交、按发现编号改代码，随后由 DR 在新提交上独立复审。真实 GitCode 上的本轮新 PR、实际操作员裁决和平台审批仍待验收。

**约束与权衡。** 本次从已有工单开始，测试程序建立工单、运行中的任务和对应会话。SA 使用实际 SQLite、Engine、Effects、DshExecutor 和 Sessions，DR 使用实际 HTTP 查询、Git 只读副本、SQLite、调度器和门禁结论。两端通过本地合成 PR 关联。Worker 的读取和编辑工具只针对一个测试文件，实际执行工具的模型为官方 `deepseek-flash`。测试程序提交模型留下的文件，并对新提交发起复审。评审端用可执行的三个金额用例代替评审模型，因此此实验衡量工单处理与版本切换，不衡量模型找缺陷的准确率。

**必要的检查。** Worker 必须在同一会话中先读代码，再携带本次发现的完整编号和当前提交号作出修改。测试端独立计算金额比门槛小、相等和比门槛大的三个结果。只有提交后的代码同时满足这三个条件、旧版读取返回 409、DR 新版结论通过，本次运行才成功。

| 实测项 | 结果 |
| --- | --- |
| DSH 会话 | `worker-0ad7b491-b2aa-4307-be18-64978c037471`，1 次读文件、1 次成功修改 |
| 发现 | `run-1b8ce2f9-4540-40a3-a7f3-2a426cf72dde:f-0a0105901e1622a2ce33a0f017a14db74f3661dc` |
| 合成提交 | 修复前 `420d5d6e508f`，修复后 `2ada622dc627` |
| 低于、等于、高于门槛 | 修复前 `false false true`，修复后 `false true true` |
| DR | 旧评审 `needs_fix`，切换后按旧提交读取 HTTP 409。新评审 `run-da0f7f7a-5480-490e-b90f-26db406ccfa3` 得到 `pass` |
| 模型用量 | 3 次请求，4,786 输入、335 输出，合计 5,121 tokens |
| 开发回归 | DR 全量 221 项测试通过，两份 TypeScript 配置检查通过 |

首次接线时，Node 的默认模式无法加载导师版带参数属性的 TypeScript 源码，已给隔离的 DSH 子进程启用类型转换。第二个问题是测试程序读 Git 内容时去掉了末尾换行，已使合成代码校验支持两种结尾。第三个问题是测试评审器给不同核实调用复用了会话编号，DR 按一票计，未达到阻断条件。修正测试评审器的会话身份后，用同一判据得到上述结果。这些调试均发生在向模型发送消息之前。

在容器的 DR 仓库根目录，设置环境变量 `DEEPSEEK_API_KEY` 后可执行以下命令。启动器只把一次性回环凭据传入 Worker 宿主，将官方请求限制在 6 次以内，每次输入体最多 24,000 字节、输出最多 512 tokens。运行结束会清理临时工作区。环境有代理时使用 Node 25 的 `--use-env-proxy`。

```bash
node --use-env-proxy scripts/s6-worker-repair/run.mjs \
  ../dsh-smoke.x1a4xS/tools/node_modules/.bin/dsh \
  /tmp/dsh-s7-delivery.YBOCva/mentor
```

**平台进度。** 已从公开 GitCode 测试仓核对既有 PR #7 和 #10 的作者与已合并状态。另从真实 `main` 的 `05139a5` 克隆出本轮专用本地仓，位于 `/mnt/data/zhaochi/.dsh-review-s4/round5-live/checkout`。本地已准备测试基线 `394c579`、供人类作者场景使用的规则变更 `efa6a61`、供 SA 场景使用的门槛缺陷 `21656c0`。这三个提交均未推送。两份 GitCode 凭据的内存缓存均为空。授权恢复后，在该测试仓建立新 PR，再以新 PR 的真实编号和提交重走协作流程。独立操作员需要亲自完成裁决和审批。S6 完成标签继续待验。
