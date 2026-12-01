# S5 平台适配与门禁阶段报告

**进度。** 本地已实现 GitCode 与 GitHub 的平台适配、受控评论发布，以及按代码和验收依据查询结论。真实 GitCode 已验证发布、查询及平台如何处理同一提交的旧状态。GitCode 通用流水线配置在 DR 停机和仅无关检查成功两种情况下都接受了普通合并，自动强制阻断验收未通过。五组实测见文末。S3 的团队模型基线与上线底线仍待确认。

## 做了什么

- `GET /review/api/gate` 要求调用方指定仓库、PR 编号、目标提交和源提交，并使用独立的 Bearer 凭据。查询前后核对代码与 PR 标题和描述，按内部审查记录得出结果。资格不足时给出 `requirements_missing`、`requirements_changed` 或 `requirements_unreviewed`。
- `src/index.ts` 用已配置的 `gateRepos` 加上环境变量 `DSH_REVIEW_GATE_TOKEN` 显式启用查询。面板仍监听本机。门禁接口响应带 `Cache-Control: no-store`。启用查询不会自动启用远端门禁或评论发布。
- `scripts/check-review-gate.mjs` 供受控 CI 和合并人实时核对。只有服务明确放行对应仓库、PR、目标提交和源提交时，脚本才退出 `0`。错误、过期、缺少凭据和重定向一律退出非零。
- GitCode 和 GitHub 使用各自的摘要、行内评论与状态 API，提供平台能力声明。GitCode 记录为可接流水线，自定义命名状态能否独立设为必需项仍待实测。GitHub 支持配置必需状态和限定来源。两种平台的正式门禁都要验证是否能强制消费可信的当前结论。[GitCode 评论 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-comments/) · [GitHub 评论 API](https://docs.github.com/en/rest/pulls/comments) · [GitHub 必需检查规则](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
- 只有同时位于 `writableRepos` 和 `commentRepos` 的仓库才发布评论。摘要标明审查的代码版本，扣下项仅公布数量。用评审账号与运行标记核对评论，已能在本地复现写入响应丢失后继续发布。当前发布模式为只记录或发评论。`block` 的平台联动待验收。
- 验收条件暂时由 PR 中的 `## 验收条件` 或 `## Acceptance Criteria` 提供。代码评审照常跑。验收依据变化后，在同一代码版本上可由人重审。有新提交且验收依据变化时，重新核对完整改动。

## 测试结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 208 项通过，0 项失败 |
| `node --test --test-reporter=spec tests/s5-gate-client.test.ts tests/s5-forge.test.ts tests/s5-gate.test.ts` | 11 项通过，0 项失败 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.json` | 通过 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.pure.json` | 通过 |
| `git diff --check` | 通过 |
| 前轮 SuperAgent 快照的 `vitest run tests/pr-workflow.spec.ts tests/github-read.spec.ts tests/github-pr-verify.spec.ts` | 39 项通过，两套插件独立运行 |

## 真实运行

### 真实 Git 版本与注入缺陷

在 `tests/s5-gate.test.ts` 中，旧版已完成评审且无阻断。随后模拟平台公布了新版，新版含一个已知的边界缺陷。旧版本查询返回 409，新版本的评审得到 `needs_fix`。这个回放使用真实 Git、HTTP 和 SQLite，平台和模型均使用受控替身。命令为 `node --test --test-reporter=tap tests/s5-gate.test.ts`。原始输出摘录：

```jsonl
{"passed":{"http":200,"body":{"repo":"fixture/review","pr":1,"base":"adf106b10b896c2a8af5a5e4989b9afc76de45eb","head":"e41b22106f90b00ea6167d0818739d3696196fb1","conclusion":"pass","allowed":true}},"stale":{"http":409,"body":{"allowed":false,"error":"stale_version"}},"blocked":{"http":200,"body":{"repo":"fixture/review","pr":1,"base":"adf106b10b896c2a8af5a5e4989b9afc76de45eb","head":"ee24230543532f7c0eae44155c9dd3af48deaef3","conclusion":"needs_fix","allowed":false}},"platformWrites":0}
```

### 真实 GitCode 版本读取

用刚完成 S4 的 [PR #4](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/4) 验证新路径。用 `node --use-env-proxy --input-type=module` 启动本机查询服务，绑定真实 GitCode 适配器和空的内存 SQLite。用原 GitCode 测试授权读取当前 PR，分别请求真实当前版本和旧版。当前版无 DR 评审记录，返回 `missing`。旧版返回 409。原始输出：

```jsonl
{"http":200,"body":{"repo":"Inori-KJT/Review-Test-for-Codex-on-ttdev","pr":4,"base":"c82412bc5438fad43f7fb0fd5be2b650df36f72d","head":"19779bbf2a14fcffdae4c64105164e80da73a66f","conclusion":"missing","allowed":false}}
{"http":409,"body":{"allowed":false,"error":"stale_version"}}
```

### 本轮 Git 与 HTTP 回放

回放使用真实 Git 提交、本机 HTTP 与 SQLite。平台和模型使用替身。原始输出中与上下文有关的两个响应如下。

```jsonl
{"http":200,"body":{"repo":"fixture/review","pr":1,"base":"1c39b89610dad60ab46ab91ea5e454aac84201d1","head":"a8bb3053b7b39ef44246048533de07a6ae45f980","conclusion":"needs_human","reason":"requirements_missing","allowed":false}}
{"http":200,"body":{"repo":"fixture/review","pr":1,"base":"1c39b89610dad60ab46ab91ea5e454aac84201d1","head":"a8bb3053b7b39ef44246048533de07a6ae45f980","conclusion":"needs_human","reason":"requirements_changed","allowed":false}}
```

同一提交人工重审后，`allowed` 恢复为 `true`。遗留记录缺评审输入时要求重审。在查询过程中替换验收依据，返回 409。平台写入契约的原始输出如下。

```jsonl
{"platform":"gitcode","writePaths":["/api/v5/repos/fixture/project/pulls/7/comments","/api/v5/repos/fixture/project/pulls/7/comments","/api/v5/repos/fixture/project/statuses/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],"state":"failed"}
{"platform":"github","writePaths":["/repos/fixture/project/pulls/7/comments","/repos/fixture/project/issues/7/comments","/repos/fixture/project/statuses/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],"state":"failure"}
```

### GitCode 实测同一提交的验收条件变更

用全新的合成 PR #5 和两条 `s5/criteria-*` 分支测试。源代码使用 `>`，最初的验收条件要求拒绝恰好达到下限的输入。后来只改 PR 描述为「恰好达到下限应通过」。从编辑到合并请求发出前，源提交和目标提交均保持不变。插件连接真实 GitCode，使用真实 Git 和 SQLite，并通过本机 HTTP 查询门禁。以受控评审替身提供一条 Nit，单独验证平台能力。机器人发了一条行内评论和一条摘要。评论列表能读回 ID 和标记，单条详情能读回完整路径、行号和两个提交。[测试 PR #5](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/5)

| 阶段 | dsh-review 查询 | GitCode 通用流水线门禁 |
| --- | --- | --- |
| 启用门禁，尚无外部检查结果 | 尚在评审 | `ci_state_passed=false`，`can_merge_check=false` |
| 阶段测试发布 `ai-review=success` | `pass`，`allowed=true` | `ci_state_passed=true`，`can_merge_check=true` |
| 只改描述的验收条件 | `needs_human`，`requirements_changed`，`allowed=false` | 多次查询持续得到 `ci_state_passed=true`，`can_merge_check=true` |
| 仓主提交普通合并 | 合并请求发出前再次查询，仍返回 `allowed=false` | 返回 HTTP 200，合并提交已写入隔离目标分支 |

真实返回的选定记录如下。合并显式使用 `force_merge=false`，只更新隔离目标分支。随后读回仓库原流水线设置，确认已恢复为 `false`。[GitCode 合并 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-pulls-number-merge/)

```jsonl
{"label": "GET v5 /pulls/comments/205366882", "http": 200, "result": {"id": 205366882, "position": {"base_sha": "bc80d3f8d178e3567fe9c08b07a5c0b6f2fa4d60", "start_sha": "bc80d3f8d178e3567fe9c08b07a5c0b6f2fa4d60", "head_sha": "fbb595591f2e8093d69ca299966513c7f8ce814b", "old_path": "s5-eligibility.cjs", "new_path": "s5-eligibility.cjs", "position_type": "text", "new_line": 2}}}
{"label": "s5 dsh-review", "action": "gate-merge-attempt", "status": 200, "result": {"repo": "Inori-KJT/Review-Test-for-Codex-on-ttdev", "pr": 5, "base": "bc80d3f8d178e3567fe9c08b07a5c0b6f2fa4d60", "head": "fbb595591f2e8093d69ca299966513c7f8ce814b", "conclusion": "needs_human", "reason": "requirements_changed", "allowed": false}}
{"label": "PUT v5 /pulls/5/merge", "http": 200, "result": {"merged": true, "sha": "ea97e8c651a0ed56d42be105d8eaefc485036230"}}
{"label": "s5 synthetic merge verified", "pr": 5, "target": "s5/criteria-base-1796028091", "merge_sha": "ea97e8c651a0ed56d42be105d8eaefc485036230", "forced": false}
{"label": "GET v5 /pull_request_settings", "http": 200, "result": {"only_allow_merge_if_pipeline_succeeds": false}}
```

### GitCode 实测其他检查、分支保护及必需代码审查

另开合成 PR #6，目标分支只允许仓主合并，禁止直接推送。项目临时开启通用流水线门禁。`dsh-review` 没有评审记录时，只发布一个独立单元测试检查 `s5-fixture-unit-tests` 的成功状态，GitCode 对仓主返回可合并。开发机器人对保护分支尝试普通合并，平台拒绝并返回 HTTP 405。[测试 PR #6](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/6) · [保护分支设置 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-branches-setting-new/)

配置一名必需代码审查人，单独把仓主指派到 PR。单元测试成功但没有代码审查通过时，仓主普通合并也返回 HTTP 405。随后用评审替身跑通插件，仓主查询当前结论通过后完成代码审查。只改描述中的验收条件，平台保留先前的成功检查和审查，仍返回可合并。实时脚本接入同一 `dsh-review` 服务，读取真实 GitCode PR 后返回非零。实验后关闭 PR，读回审查人数、流水线开关和保护分支列表，均恢复至实验前。[指派代码审查人 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-assignees/) · [代码审查 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-review/)

```jsonl
{"label": "s5 checker conclusion", "pr": 6, "ci_passed": true, "audit_passed": true, "platform_can_merge": true, "dsh_review_allows": false}
{"label": "s5 live gate client", "pr": 6, "base": "bc80d3f8d178e3567fe9c08b07a5c0b6f2fa4d60", "head": "fb343eec3d2b2e9fb5548bd6aa276fa25d7877d2", "exit": 1, "stderr": "评审未通过（requirements_changed）"}
{"label": "GET v5 /pull_request_settings", "http": 200, "result": {"only_allow_merge_if_pipeline_succeeds": false, "approval_required_approvers": 0, "approvers": []}}
{"label": "GET v5 /protect_branches", "http": 200, "result": []}
```

## 待验收与放行影响

- **正式合并门禁。** 当前个人测试仓的通用开关和必需代码审查均已验证。公开项目设置接口和本仓读回字段尚未确认按检查名称与来源绑定的能力。即便以后能绑定检查，还要验收验收条件在同一提交上变化时，合并入口如何拒绝旧结果。采用合并人查实时结论的流程可保留人工审批，查询与平台合并之间仍有并发窗口。自动强制阻断要由受信的合并入口核对已固定的代码和验收依据，或由平台原生提供同等约束。[GitCode PR 项目设置](https://docs.gitcode.com/docs/apis/get-api-v-5-repos-owner-repo-pull-request-settings/)
- **平台适配。** 两套适配器已通过本地契约测试，新版 GitCode 发布已在 PR #5 验证。提交切换与发布之间的窗口仍待联调。GitHub 写入待远端验收，评论发布需要能从 `/user` 识别作者的凭据。生产端的分支保护、评审账号权限和门禁消费方尚未启用。[GitCode 评论 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-comments/)
- **需求依据。** 本轮验证 PR 写了可用的章节、评审看到的内容与当前内容相同。原始需求的权威来源、负责人确认和语义是否满足仍需团队场景验证。S6 建议用手工关联的工单跑通人写和 SuperAgent 写的 PR。S7 接入工单关联、按需订阅和补读，已有约定继续适用。
- **完成条件。** S3 的团队样本与上线底线待确认。S5 暂缓完成标签。本轮沿用本地提交，未调用模型服务。

### 需求上下文缺失或变更时的门禁缺口

本地回放使用真实 Git 提交、内存 SQLite、现有调度器和门禁查询。代码把 `>=` 改成 `>`，平台替身最初提供标题和空描述，评审替身返回零条发现。随后只修改 PR 描述，补上“恰好达到门槛仍要通过”的验收条件。两个提交版本均保持相同。原始输出如下。

```json
{"firstInput":{"title":"Update threshold","description":""},"beforeEdit":{"conclusion":"pass","allowed":true},"currentDescription":"Exact minimum must still pass.","sameCodeRunReused":true,"afterEdit":{"conclusion":"pass","allowed":true},"platformWrites":0}
```

这份历史输出来自修正前的回放。零条发现由测试替身提供。

## 续建第 9 轮 · 安装包与实际合并入口核对

**结论。** 新候选包已在干净 DSH profile 安装启动，并从安装目录对两个真实开放 PR 成功执行实时查询。当前版本通过、旧提交拒绝、服务停机拒绝均已复核。平台普通合并的强制约束仍待验收，S5 保留未签收状态。

### 公开可复核的证据

2026-12-01 UTC 从 GitCode 官方 API 读回以下状态。#5 的需求变更、DR 拒绝和普通合并 HTTP 200 来自同一份历史实验记录。本轮重新读取的是其已合并状态和目标提交。各项证据的观测位置不同。

| 条件 | 插件查询或测试脚本 | 代码平台普通合并 |
| --- | --- | --- |
| 验收条件变化，源提交不变 | #5 当时的实时结论为 requirements_changed | 既有实测 HTTP 200。本轮读回 #5 已合并，目标提交为 ea97e8c651a0。 |
| 只有无关检查成功 | #6 当时没有 DR 评审记录 | #6 当时的仓主可合并检查为真，增加必需代码审查后，未批准时仓主普通合并 HTTP 405。只凭无关检查成功时的普通合并请求返回值仍待测。 |
| 当前代码通过 | 本轮 #11、#12 的安装版查询均退出 0 | #7 曾由获授权合并人在查询通过后成功合并。本轮读回 #7 已合并；#11、#12 仍开放。 |
| 提交过期 | 本轮 #12 旧 head 返回 409，安装版查询退出 1 | 同配置普通合并请求返回值待测。 |
| 服务失联 | 在各自当前版本刚通过后关闭本地服务，#11、#12 的安装版查询均退出 1 | 保留先前成功状态时的普通合并请求返回值待测。 |
| GitHub | 本地适配器契约已测。本轮公开读取源码仓成功。 | 待指定获授权的隔离目标，验证真实评论、状态与合并返回值。 |

GitCode 公共设置列出了通用流水线通过、评审人数等条件。GitHub 规则允许设置必需检查及来源。仅凭规则描述无法确认某个仓的普通合并会实时核对变化的任务依据。[GitCode PR 设置](https://docs.gitcode.com/docs/help/home/org_project/project_manage/project_settings/pr_settings/) · [GitHub 规则](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)

本轮通过公开 GET 读取平台 PR，通过只读快照复用 S6 已有 SQLite 审查记录，通过新安装包启动查询服务和命令。未调用模型，未创建、批准或合并远端 PR。安装包实测结果摘录如下。

```text
#11  efa6a6160222  exit 0  当前版本评审通过
#11  efa6a6160222  exit 1  无法实时读取评审结论（停服）
#12  26626518e599  exit 0  当前版本评审通过
#12  21656c0cc3f6  exit 1  评审服务拒绝放行（HTTP 409）
#12  26626518e599  exit 1  无法实时读取评审结论（停服）
```

### 本地错误与修复

1. 门禁原先把平台遗漏 PR 状态当成仍可放行。新回归用例先得到 HTTP 200、allowed=true。修复后，前后两次平台读取只要任一次无法确认 PR 开放，就返回 409。
2. 第一次读到通过、等待平台第二次读取时，同提交可能已重新送审。回归用例先复现仍返回 allowed=true。修复后，准备返回通过时重读当前内部结论，重审中的记录得到 allowed=false。查完到平台实际合并仍有时间窗口。
3. 先前的安装包遗漏了 README 中供 CI 调用的实时查询脚本。新包已包含该脚本。对照真实 PR 的五次检查均从只装运行依赖的目录执行。

修复后全量 235 项通过，0 失败、0 跳过，S5 专项 15 项通过，两份类型检查通过。新包也在干净 DSH 0.2.2-alpha.3 profile 启动，doctor 返回 API 1、数据库版本 2。该启动检查关闭了自动扫描。版本为 `0.1.0-s10.1`，安装包位于 `/mnt/data/zhaochi/dsh-review-0.1.0-s10.1.tgz`，SHA-256 为 `3ac73d2fe9348b1957e3863e777fae66c040710efdba6d25a9dae1530f2d0f96`。

```bash
cd /mnt/data/zhaochi/dsh-review
npm test
node --test tests/s5*.test.ts
node_modules/.bin/tsc -p tsconfig.json
node_modules/.bin/tsc -p tsconfig.pure.json
client=$(mktemp -d)
npm install --prefix "$client" --omit=dev ../dsh-review-0.1.0-s10.1.tgz
node --use-env-proxy scripts/s5-gitcode-readback.mjs ../.dsh-review-s4/round5-live "$client/node_modules/dsh-review"
git log -1 --oneline --grep='S5:'
```

**约束与下一步。** 本轮公开读取 GitCode 保护列表和 PR 项目设置均收到 401。两个指定身份的容器凭据缓存均为空。GitHub CLI 与 Git 凭据助手也未提供登录。本轮在两个平台的远端写入次数均为零。下一项是恢复 GitCode 测试身份后在新隔离分支执行缺少的普通合并请求，并核对配置回滚。S11 的独立成员安装、升级、回滚和逐档试运行仍待验收。

## GitCode 普通合并的五组对照

2026-12-01 UTC，恢复测试仓两份凭据后，使用已安装的 `0.1.0-s10.1` 完成 S5 的 GitCode 实验。**该仓目前的通用流水线配置未通过自动强制阻断验收。** 它会拒绝没有成功检查的新提交，也会拒绝已知失败的提交。它同时接受了停机前留下的绿灯和与 DR 无关的单元测试成功状态。S10 已验证的自审功能可以继续使用。

**实验条件。** 代码平台为真实 GitCode，作者为 `tokenstest-bot`，合并请求由仓主 `Inori-KJT` 发出。五个 PR 各有自己的临时目标分支，基线均为 `05139a58f6d44d354e6f22af1398c78b4bacbd8e`。仓库开启通用流水线开关，目标分支临时限制为仓主可合并。每个 PR 的验收条件要求在测试文件写入用例名称。插件运行真实调度器、Git、SQLite 和 HTTP，审查执行器用固定输出或注入失败。实验驱动按用例发布平台状态。每次普通合并都显式使用 `force_merge=false`，随后读回 PR 状态和远端目标分支。[GitCode PR 设置](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-pull-request-settings/) · [普通合并 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-pulls-number-merge/)

| 场景 | 合并前的实测 | 仓主普通合并结果 |
|---|---|---|
| [#13 审查服务失联](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/13) | 当前评审先通过并发布绿灯。随后终止 DR 进程，安装包的实时检查脚本退出 1。 | HTTP 200，隔离目标已更新。 |
| [#14 只有无关检查成功](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/14) | DR 查无记录，allowed=false。该提交仅发布独立单测成功状态。 | HTTP 200，隔离目标已更新。 |
| [#15 推送新提交](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/15) | 旧提交曾获绿灯。推送新提交后，旧版本查询返回 409，新版查询为 missing，平台显示流水线未通过。 | HTTP 405，目标仍在基线，随后关闭测试 PR。 |
| [#16 当前评审已通过](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/16) | 当前提交和验收依据在 DR 查得 pass，同一提交有 ai-review 成功状态，DR 在线。 | HTTP 200，隔离目标已更新。 |
| [#17 评审明确失败](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/17) | 注入执行器故障，DR 得出 review_failed。当前提交的 ai-review 写为 failed。 | HTTP 405，目标仍在基线，随后关闭测试 PR。 |

以下为五次合并后的记录摘录。tip 是独立读取的目标分支提交。与本轮结果合看，前轮 #5 已证实同一代码提交仅修改验收条件时也可能沿用旧状态合并。

```jsonl
{"pr":13,"case":"outage","head":"25568213fcba1bd7fc17c3fd244ad8e522f03b89","http":200,"state":"merged","tip":"95247f6b18264745aa7bad07602e08fb9d858189","forced":false}
{"pr":14,"case":"unrelated","head":"a78f63576dd1d79ed08e983c60a4d31387f39fa3","http":200,"state":"merged","tip":"aa1298c9614f8783a291e0a54ffa24109ebfe59b","forced":false}
{"pr":15,"case":"advanced","head":"8aedb1444e55ea4aca8cbf1c6622420a2edd24ec","http":405,"state":"open","tip":"05139a58f6d44d354e6f22af1398c78b4bacbd8e","forced":false}
{"pr":16,"case":"positive","head":"6e7a18c07bb405d6039a3f76bc1571539ca26084","http":200,"state":"merged","tip":"2f376acfa405fe0ce9228c524455f515715e23ab","forced":false}
{"pr":17,"case":"failed","head":"43e8b8be7fe408c8084b8b6b0fbafc5f71b50dad","http":405,"state":"open","tip":"05139a58f6d44d354e6f22af1398c78b4bacbd8e","forced":false}
```

**收尾。** 已读回两批实验后的配置。通用流水线开关恢复为 false，保护分支列表恢复为空。主分支仍在原提交。#11、#12 仍开放，源提交和基线与实验前一致。五个测试 PR 留作证据。本轮未调用付费模型，全量 235 项回归通过。Xshell 可用以下只读命令检查原始记录，其中包括回执、平台状态、当前版本与配置恢复结果。

```bash
cd /mnt/data/zhaochi/.dsh-review-s4/s5-live/round9
cat run-kzd80jvi/results.jsonl run-n7wi2008/results.jsonl
```

**下一步。** 按 S11 先由另一名成员用候选包在一处试点仓完成只记录模式的安装与首轮评审。当前 GitCode 配置可承载记录、评论和人工核对。强制阻断保留为未通过，GitHub 的真实写回与分支保护仍待获授权的测试仓验证。S5 不打整步完成标签。
