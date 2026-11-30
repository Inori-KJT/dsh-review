# S4 GitCode 平台实验报告

测试仓为 [Inori-KJT/Review-Test-for-Codex-on-ttdev](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev)。2026-11-30 在公有个人仓实测，数据和代码均为合成夹具。仓主初始化并测试合并规则，机器人用公开仓权限测试行内评论，并以开发者角色验证状态发布、分支保护和推送后审批重置。

## 做了什么

- `/mnt/data/zhaochi/.dsh-review-s4/fixture` 保存用于本轮测试的 Git 夹具，包含错误比较、修复版本、独立推进目标分支的版本和最小 Actions 工作流。
- 同目录的 `authorize` 和 `probe` 负责隐藏输入和平台实验。令牌经 Git 凭据缓存短期存于内存，默认缓存 30 分钟，可用 `--minutes` 调整。令牌的平台有效期独立于本地缓存。实验操作限定在授权仓库。报告记录舍弃凭据和 webhook 响应正文后的关键字段。
- 在 [PR #1](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/1) 验证评论、讨论和半线性规则。在 [PR #2](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/2) 验证外部状态、旧 head 与新 head、平台拒绝合并和最终合并。另做 Push webhook 和原生 Actions 实验。在 PR #3 验证机器人的状态发布和合并权限，在 PR #4 验证人工审批遇到机器人推送如何重置。

## 测试结果

| 验证 | 结果 |
| --- | --- |
| `npm test` | 191 项通过，0 项失败 |
| `git diff --check`、本地夹具变更及 Git 祖先关系 | 通过 |
| 本地凭据缓存自检 | 虚拟值按仓库与身份匹配，独立自检缓存已关闭 |
| GitCode YAML 校验 | 初版缺少检出步骤名称被拒绝，补名后和独立 Runner 探针均通过 |

## 真实运行

| 能力 | 结论 | 实测 |
| --- | --- | --- |
| 自定义提交状态作为必需项 | **部分能** | 仓主用 `POST /statuses/{sha}` 写命名状态成功。GitCode 使用 `failed`，传入 GitHub 常用的 `failure` 返回 400。通用流水线门禁下，只有 `unrelated-s4-job=success` 也能放行新 head。未确认能指定 `dsh-review-s4-test` 为独立必需项。 |
| 流水线门禁 | **能，外部检查已实测** | 打开 `only_allow_merge_if_pipeline_succeeds` 后，无结果或外部状态失败时 `ci_state_passed=false`，非强制合并返回 405。成功状态使对应 head 可合并。新 head 没有沿用旧绿灯，重新提交成功结果后仓主实际合并到 `s4/base`。原生 Actions 结果单列。 |
| 行内评论 | **能** | 机器人以公开仓原有权限在 `review-probe.mjs:2` 发布评论并读回路径、行号和精确 head。创建接口返回的字符串是讨论 ID，评论列表另有数字 ID。用字符串查询单条评论返回 400，数字 ID 查询成功。[行内评论 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-comments/) |
| 解决讨论 | **能** | 同一机器人可以解决、重开自己的讨论。开启讨论门禁时 `resolve_discussion_passed` 随该讨论切换为 false、true。[解决讨论 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-pulls-number-comments-discussions-id/) |
| 推送触发 webhook | **能，平台侧投递已实测** | 仓主创建仅订阅 Push 的钩子 `92352`，目的地址使用同一公有测试仓的 README 页面。在没有手动触发钩子的情况下，推送后平台记录从 `result_code=0` 变为 `200`，响应是该页面 HTML。实验后钩子已删除，列表为空。实际接收器的 payload、签名和机器人身份识别留待联调。[Webhook 事件格式](https://docs.gitcode.com/docs/help/home/org_project/webhook/webhook-stepup/commit-events/) |
| 推送重置审批 | **能** | 在机器人写的 PR #4 上，仓主通过代码审查与正式评审。两项均设为必需，机器人推送一版后，审查和评审均恢复为待处理，两项门禁和整体合并检查均变为 false。 |
| 要求基于最新目标分支 | **能** | 设置 `merge_method=rebase_merge` 后，落后的 PR #1 从 `non_ff_passed=true` 变为 false，且 `conflict_passed=true`。把最新目标提交合入测试源分支后 `non_ff_passed` 恢复 true。[合并模式文档](https://docs.gitcode.com/docs/help/home/org_project/project_manage/project_settings/pr_settings/) |

### 平台原始输出摘录

推送与 PR 记录使用 `git ls-remote`、`POST /pulls`、`GET /pulls/{number}`。匿名读取时 PR 列表和 Actions 运行均为空。机器人第一次初始化推送被拒绝，仓主接手后成功。以下为请求日志的选定字段。

```jsonl
{"label":"git push","result":"failed","details":"remote: <CH.00905403> You are not allowed to push code to this project. Request-id is I2JC4JxWAW."}
{"label":"GET v5 /protect_branches","http":403}
{"label":"GET v5 /pulls/comments/205264949","http":200,"result":{"id":205264949,"discussion_id":"e77e5426dca5e5e66ecf1b3170049865967cf580","position":{"head_sha":"e7c568aa18d69a1839c85d6fab43d9d9a15dd5bf","new_path":"review-probe.mjs","new_line":2}}}
{"label":"GET v5 /pulls/1","http":200,"result":{"number":1,"head":"cb46040d05a334b89813f06b48a9a4176ea969af","discussion_passed":false}}
{"label":"GET v5 /pulls/1","http":200,"result":{"number":1,"head":"cb46040d05a334b89813f06b48a9a4176ea969af","discussion_passed":true}}
{"label":"GET v5 /hooks/92352","http":200,"result":{"id":92352,"result_code":0,"active":true,"push_events":true,"merge_requests_events":false}}
{"label":"GET v5 /hooks/92352","http":200,"result":{"id":92352,"active":true,"result_code":200,"push_events":true,"response_html":true}}
{"label":"DELETE v5 /hooks/92352","http":204,"result":{}}
{"label":"PUT v5 /pulls/2/merge","http":405,"message":"The build of pipeline does not passed"}
{"label":"GET v5 /pulls/2","http":200,"result":{"number":2,"head":"4071838f49cc42ecfab85d5af9bbe14cc51c9333","ci":false,"can_merge_check":false}}
{"label":"POST v5 /statuses/4071838f49cc42ecfab85d5af9bbe14cc51c9333","http":201,"result":{"id":8244991,"name":"unrelated-s4-job","status":"success","allow_failure":false}}
{"label":"GET v5 /pulls/2","http":200,"result":{"head":"4071838f49cc42ecfab85d5af9bbe14cc51c9333","ci":true,"can_merge_check":true}}
{"label":"POST v5 /statuses/4071838f49cc42ecfab85d5af9bbe14cc51c9333","http":201,"result":{"id":8244992,"name":"dsh-review-s4-test","status":"failed","allow_failure":false}}
{"label":"GET v5 /pulls/2","http":200,"result":{"head":"4071838f49cc42ecfab85d5af9bbe14cc51c9333","ci":false,"can_merge_check":false}}
{"label":"POST v5 /statuses/4071838f49cc42ecfab85d5af9bbe14cc51c9333","http":201,"result":{"id":8244993,"name":"dsh-review-s4-test","status":"success","allow_failure":false}}
{"label":"PUT v5 /pulls/2/merge","http":200,"result":{"merged":true,"sha":"c82412bc5438fad43f7fb0fd5be2b650df36f72d"}}
```

完整的门禁转换在同一个 PR 中发生。旧 head `937b731` 的状态从失败变成功。推送 `4071838` 后，API 曾短暂返回旧 head，随后读回新 head 且 CI 为 false。发布不相关名字的状态后 CI 变 true，再发布要求测试的名字对应失败和成功时，CI 分别回到 false 和 true。生产查询需要核对当前 head，不能只按 PR 编号读取状态。实际状态写接口返回 201，常见的对应状态读取路径在本仓返回 404 或 405。

### 原生 Actions

`POST /api/v8/repos/{owner}/{repo}/actions/workflows/validate` 对两份修正夹具返回 200 和 `valid=true`。PR #2 的原生运行列表为空，外部状态仍可驱动平台门禁。仅在非默认分支定义的独立工作流按文件名手动触发返回 400。将该工作流发布到默认分支，等项目注册工作流 ID 后，通过 ID 手动触发成功，最小 Runner 作业执行完成。在工作流发布后又用 API 创建 [PR #3](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/3)。约 40 秒内按源分支查询 12 次，随后按 PR 编号查询，均返回空运行列表。原生 PR 自动触发与门禁关联仍待另验。[校验 API](https://docs.gitcode.com/docs/apis/post-api-v-8-repos-owner-repo-actions-workflows-validate/) [手动触发 API](https://docs.gitcode.com/docs/apis/post-api-v-8-repos-owner-repo-actions-workflows-workflow-id-dispatches/)

```jsonl
{"label":"POST v8 /actions/workflows/811ac9e42da1434a8eefe631d2737338/dispatches","http":201,"result":{"workflow_id":"811ac9e42da1434a8eefe631d2737338","workflow_run_id":"96fc4b0fe1df43948733f78231d28cd4"}}
{"label":"GET v8 /actions/runs/96fc4b0fe1df43948733f78231d28cd4","http":200,"result":{"workflow_run_id":"96fc4b0fe1df43948733f78231d28cd4","status":"COMPLETED","event":"Manual","head_sha":"05139a58f6d44d354e6f22af1398c78b4bacbd8e"}}
{"label":"GET v8 /actions/runs","http":200,"result":{"runs":[]}}
```

### 机器人权限与推送后重置审批

机器人接受邀请成为测试仓开发者后，能给 PR #3 的提交写状态，平台返回 201。这个角色在没有保护规则的目标分支上也具备合并权限。仅允许仓主合并 `s4/base` 后，机器人查到合并权限为 false，仓主仍能合并。临时规则验证后删除，保护规则列表读回为空。[分支保护规则 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-branches-setting-new/)

```jsonl
{"label":"POST v5 /statuses/be3b4f5f31bdb51a49a6fd587a6861651a1234ec","http":201,"result":{"id":8246049,"name":"dsh-review-s4-role-probe","status":"success","ref":"s4/actions-pr","sha":"be3b4f5f31bdb51a49a6fd587a6861651a1234ec"}}
{"label":"GET v5 /pulls/3","http":200,"result":{"actor":"tokenstest-bot","target":"s4/base","has_merge_permission":true,"can_merge_check":true}}
{"label":"GET v5 /branches/s4%2Fbase","http":200,"result":{"name":"s4/base","protected":true}}
{"label":"GET v5 /pulls/3","http":200,"result":{"actor":"tokenstest-bot","target":"s4/base","has_merge_permission":false,"can_merge_check":false}}
{"label":"GET v5 /pulls/3","http":200,"result":{"actor":"Inori-KJT","target":"s4/base","has_merge_permission":true,"can_merge_check":true}}
{"label":"GET v5 /protect_branches","http":200,"result":[]}
```

[PR #4](https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev/merge_requests/4) 由机器人创建。仓主用公开 API 完成代码审查，用网页完成正式评审。两项在 PR 详情中独立记录。把两项必需人数均设为 1 后读回初始绿灯。机器人向同一源分支推送下一版，等详情刷新到新 head 后连续三次读到一致结果。两条旧审批均已撤回，平台的合并检查为 false。实验后恢复两项的原始人数 0。[处理审查 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-review/) [PR 门禁字段](https://docs.gitcode.com/docs/apis/get-api-v-5-repos-owner-repo-pulls-number/)

```jsonl
{"label":"POST v5 /pulls/4/review","http":204,"result":{}}
{"label":"PUT v5 /pull_request_settings","http":200,"result":{"approval_required_reviewers":1,"approval_required_approvers":1}}
{"label":"approval before robot push","head":"4cd0f21ca5ad33a897259a8b40c1bc542db6a9c9","base":"c82412bc5438fad43f7fb0fd5be2b650df36f72d","author":"tokenstest-bot","formal":{"login":"Inori-KJT","accept":true,"accept_status":"approved"},"audit":{"login":"Inori-KJT","accept":true},"review_gate":true,"audit_gate":true,"can_merge":true}
{"label":"git push","refs":{"s4/approval-bot":"19779bbf2a14fcffdae4c64105164e80da73a66f"},"actor":"tokenstest-bot"}
{"label":"approval after robot push","head":"19779bbf2a14fcffdae4c64105164e80da73a66f","base":"c82412bc5438fad43f7fb0fd5be2b650df36f72d","author":"tokenstest-bot","formal":{"login":"Inori-KJT","accept":false,"accept_status":"pending"},"audit":{"login":"Inori-KJT","accept":false},"review_gate":false,"audit_gate":false,"can_merge":false}
{"label":"GET v5 /pull_request_settings","http":200,"result":{"approval_required_reviewers":0,"approval_required_approvers":0}}
```

## 没做的和原因

- 低权限机器人能写评论和处理自己的讨论，向独立测试 head 写外部状态时返回 403。此仓暂未找到同时提供状态写权限且移除仓库通用合并权限的内置角色，实测可用分支保护阻止机器人合并。
- 未使用 DeepSeek，未推送 dsh-review 产品仓，S5 未开始。
- 测试后已实测恢复原合并模式 `merge`，流水线和讨论门禁开关为 false，临时 webhook 列表为空。测试 PR、评论和夹具提交保留作为证据。

## 发现的问题与需要人决定的事

- 实测中其他名字的成功状态也可让通用门禁变绿。S5 应按仓库、PR、base 和当前 head 查询 dsh-review 自身结论。若采用 GitCode 的通用门禁，还要确认发布权限与其他作业状态如何影响合并。
- 接入时可保留平台的人工审批重置，再对新版检查 dsh-review 自身结论。正式评审与代码审查在 GitCode 详情中是两个字段。
