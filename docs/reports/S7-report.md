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

## 第 3 轮 · 工单意图与当前结论

**结论。** 已验证空 PR 描述可使用绑定工单内人确认的需求。两个服务在隔离环境中通过 HTTP 对接。相同代码提交上，确认内容改变、两处验收条件出现差异或来源离线，原有通过结论均不能放行。

**约束与权衡。** 工单页面会截短消息预览，因此 SA 侧补丁从工单关联的原始事件取依据。只投递指定人员显式确认的需求及引用。这个选择使依据可撤回、可追溯，代价是确认人需要发一条格式明确的消息，两个版本的表述不一致时也需要复核。DR 只认宿主为该仓配置的回环地址，同仓旧 PR 取自该仓的适配器。每次读当前 PR 会多一次 SA 请求及每个被引用旧 PR 的一次读取，延迟未测。

**改动。** 补丁与操作说明在 `docs/superagent-patch/`。DR 的 `src/adapters/task-basis.ts` 读取并校验来源，`guarded-forge.ts`、`cli.ts`、`index.ts` 负责接入。核心需求快照、评审输入、运行记录、发布前校验、查询门禁和 Worker 查询共用同一依据。引用包括工单、确认记录、确认人和旧 PR。模型收到同仓旧 PR 的标题和描述作为背景。需求快照变化可使旧评审失效，记录里保留审查当时的依据。

**验证。** 新增用例最初复现两个错误，空描述时没有验收依据、PR 与工单有分歧时仍判定有可用验收依据。修复后，DR 全量测试与两份类型检查均通过。导师版快照隔离副本通过补丁适用性检查、类型检查和三个相关测试文件。首次运行隔离用例时副本缺少打包资源，补齐原快照的 skills、prompts 与 locale 后完成测试。

```text
npm test
ℹ tests 221
ℹ pass 221
ℹ fail 0
ℹ skipped 0

node_modules/.bin/vitest run tests/http.spec.ts tests/pr-workflow.spec.ts tests/github-pr-verify.spec.ts
Test Files  3 passed (3)
Tests  39 passed (39)
```

运行 `scripts/s7-ticket-smoke.mjs`，使用实际 SA 工单库、两个真实 HTTP 服务、DR SQLite 和有两个提交的本地 Git。测试用程序写入合成工单与确认事件，代码平台和模型由替身提供。保留相同代码提交，只更新确认事件，再使 PR 条件与工单不同，最后关闭 SA 服务并重新进行代码评审。下列为原始输出。

```json
{"prDescriptionInitiallyEmpty":true,"initial":{"state":"confirmed","ticket":"T1","confirmation":"m1","confirmedBy":"chat:alice","relatedPRs":[12]},"initialAllowed":true,"sameHeadChange":"requirements_changed","conflict":"needs_confirmation","sourceOffline":"unavailable","platformWrites":0}
```

**待验证。** 实际群聊的消息投递、真实模型按需求判定代码、原版 SA 的兼容性、团队宿主部署和实际平台强制阻断仍待各自验收。本轮没有外部模型消费或平台写操作。下一轮接通 Worker 的送达与晚绑定补读。

## 第 4 轮 · 将评审意见送到正在工作的工单

**结论。** 原版和导师版 SA 的隔离实例都收到了 DR 通过正式查询接口返回的发现。在评审结束后才绑定 PR、工单运行中出现新意见、重复查询、重启后重读、关闭工单和人写 PR 的委派场景中，送达行为已验证。

**约束。** 原版为 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`，本轮验证从 DR 向原版 Worker 的投递。导师版使用本地 `dsh-smoke.x1a4xS/superagent-src` 的 `0.1.43` 快照，原始 `src/sources/github-pull.ts` 的 SHA-256 为 `647bb5b42e1d56e7d93eb163ee136c3f53a06978fa2fe487e31cabe53ad6d96b`。在两份隔离副本应用同一份 Worker 补丁。导师版还应用了第 3 轮的需求补丁，其架构索引已补齐。两套运行时都使用合成的 GitHub PR 和测试会话控制器。正式查询、工单数据库、运行时和投递代码来自项目实现。

**必要。** 结构化接口新增运行模式和带版本的发现指纹。否则 SA 无法区分只记录观察与要交付给作者的意见，使用每次重审都会变化的发现编号还会重复安排同一项工作。SA 把工单、PR、目标提交、源提交、发现指纹和处置状态合成稳定输入编号，借用工单数据库的事务与去重。按独立输入投递给 Worker，沿用工单现有权限。人写的 PR 需要作者或指定负责人明确委派，配置的评审账号即使使用普通用户账号，评论也不会成为命令。

**权衡。** 每个正在跟进的 PR 每轮会增加一次 DR 查询。发现新的可处理项时，SA 再读一次平台 PR，以过滤查询期间已更新的代码。DR 离线时暂停交付，并在工单关联的 PR 线程上标记查询异常，下次轮询重试。等待人回复的工单延后投递。已读意见保留在工单历史，后来撤回委派或推送代码只约束后续动作。部署配置和重放命令见 [SA 补丁说明](../superagent-patch/README.md)。

**验证。**

| 场景 | 实际结果 |
| --- | --- |
| DR 先完成，SA 后绑定 | 补丁前绑定测试等不到第一条 Worker 消息。补丁后，通过真实 DR HTTP 接口读到本次运行的发现编号，SA 实际路由到指定会话。 |
| 新意见和重复读取 | 工单运行期间加入第二条发现，SA 自带的 PR 轮询将它送到工单。再加入一条发现并并发读取，每条发现各产生一条工单输入。关闭并重启整个 SA 运行时、重新打开原 SQLite 数据库后，重复读取未产生重复输入或重复发送已消费的意见。 |
| 工单结束和人写的 PR | 人为结束工单，保持 PR 打开并加入新的意见，工单没有接收该意见。人写 PR 的普通点名和其他人的委派均未触发读取。作者明确委派后接受新意见，发出撤回后停止。 |
| 服务异常和版本 | 错仓、只记录模式和读取期间改动的提交均未派活。HTTP 503 后线程显示异常，服务恢复且版本一致后正常投递。 |
| 真实模型理解消息 | 首次 Flash 从实际送达的合成消息中读对编号、路径和行号，却把普通建议判为必须修。修正实际 Worker 消息，加入每条意见是否要求处理及中文处置说明。仍用相同问题复测，四项都正确。 |

DR 全量 221 项通过，两份 TypeScript 检查通过。两个 SA 副本均通过类型检查和构建，各自三项专项用例通过。从干净源码重新应用补丁，原版 10 个文件、导师版两份补丁累计 15 个文件均与实测副本逐字节一致。导师版全量 1,477 项通过，7 项跳过。原版全量 1,198 项通过，1 项跳过，1 项飞书无效事件的健康状态断言失败。在全新的未打补丁原版副本只跑该断言也得到同样失败。全量中的可选跨服务用例已通过单独启动 DR 的命令执行。

Flash 测试使用 `deepseek-flash`，两次请求分别消耗 369 输入及 84 输出、378 输入及 72 输出 tokens，合计 903 tokens。按公开高峰未缓存价估算两次合计约 0.00041 美元，实际费用以账单为准。真实模型读取了测试会话收到的消息，尚未在本轮操作 GitCode 或推送修复。[DeepSeek 定价](https://api-docs.deepseek.com/quick_start/pricing/)

在 DR 仓库重放，使用如下命令。第二行分别传入两种 SA 的隔离副本路径。检查本轮提交可运行 `git log -1 --oneline --grep='S7: 向已绑定工单投递评审意见'`。

```bash
npm test
node --experimental-transform-types scripts/s7-delivery-smoke.mjs /path/to/patched-superagent
```

**下一步。** 第 5 轮在获授权的 GitCode 测试仓完成真实 Worker 修复或说明理由、DR 复审与人工裁决的协作验收。S7 暂不打整步完成标签，其前置 S6 仍缺这项外部证据。
