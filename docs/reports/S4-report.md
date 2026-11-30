# S4 GitCode 平台实验报告

**进度**：公开读取已验证。测试提交和流水线夹具在本地就绪，等待 GitCode 写入身份。

## 做了什么

- 确认授权的测试范围是个人仓 `Inori-KJT/Review-Test-for-Codex-on-ttdev`。公开网页可达，Git 读取成功，返回零个引用。公开 API 显示没有 PR 和流水线运行记录。
- 在容器的 `/mnt/data/zhaochi/.dsh-review-s4/fixture` 建好合成 Git 仓。四个提交依次覆盖初始化、带行内评审目标且预期流水线失败的改动、修复后预期流水线通过的改动，以及独立推进目标分支的改动。
- 准备 `/mnt/data/zhaochi/.dsh-review-s4/authorize` 与 `probe`。授权命令在 Xshell 通过隐藏输入读取短期 PAT，核对身份和测试仓后用本地 Git 凭据缓存保存 30 分钟。实验命令的 Git 远端和 API 仓库路径固定为本次批准的测试仓。PAT 不进入文件、提交、URL 或报告。[GitCode API 认证](https://docs.gitcode.com/docs/apis/)
- 流水线夹具只监听目标分支 `s4/base` 的 PR，用一个只读检出和布尔条件产生失败与通过结果。是否有可用 Runner 仍待平台返回运行记录。[GitCode 流水线快速入门](https://docs.gitcode.com/en/docs/help/home/org_project/pipeline/quick-start/)

## 测试结果

| 验证 | 结果 |
| --- | --- |
| `npm test` | 191 项通过，0 项失败 |
| `git diff --check` 和两段夹具提交的差异检查 | 通过 |
| 本地 Git 凭据缓存自检 | 使用虚拟值写入和按仓库路径读回，随后关闭独立测试缓存 |
| Git PR 夹具 | 本地确认修复从失败版本快进，目标分支可独立前进，变更行位于 `review-probe.mjs:2` |

## 真实运行

以下请求直接访问用户授权的公有空仓。Git 命令为 `GIT_TERMINAL_PROMPT=0 git ls-remote https://gitcode.com/Inori-KJT/Review-Test-for-Codex-on-ttdev.git`。无引用输出，退出码为 0。匿名 API 请求的原始输出：

```text
200 /api/v5/repos/Inori-KJT/Review-Test-for-Codex-on-ttdev/pulls
[]
200 /api/v8/repos/Inori-KJT/Review-Test-for-Codex-on-ttdev/actions/runs
{"total_count":0,"workflow_runs":[]}
401 /api/v5/repos/Inori-KJT/Review-Test-for-Codex-on-ttdev
401 /api/v5/repos/Inori-KJT/Review-Test-for-Codex-on-ttdev/pull_request_settings
```

## 没做的和原因

容器尚无该仓的 GitCode PAT。七项能力均须在真实 PR 或测试分支上观察，当前只记录公开读取和文档证据。各项平台能力保持待验收，未打 `step-S4-done`。

| 能力 | 当前证据和剩余验证 |
| --- | --- |
| 自定义状态作为必需项 | 读合并设置返回 401。查验仓库实际可用的状态写入口，以及状态红、绿分别对合并造成的结果。[合并设置 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-pull-request-settings/) |
| 流水线门禁 | 运行列表公开可读，目前为空。对同一 PR 的失败和修复版本关联运行 ID、head 和合并状态。[运行列表 API](https://docs.gitcode.com/docs/apis/get-api-v-8-repos-owner-repo-actions-runs/) |
| 行内评论 | 文档支持文件路径和行号。待发布测试评论并读回行号、路径、head SHA。[行内评论 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-comments/) |
| 解决讨论 | 文档提供按 discussion ID 修改解决状态的接口。待验证写入并读回。[解决讨论 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-pulls-number-comments-discussions-id/) |
| 推送触发 webhook | 文档提供推送订阅和交付标识。待收到与测试推送 SHA 对应的真实交付。[Webhook 文档](https://docs.gitcode.com/docs/help/home/org_project/webhook/) |
| 推送重置审批 | 待用独立评审身份先完成审批，再推新 head 并读回审批状态。[审查 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-review/) |
| 要求基于最新目标分支 | 文档支持半线性等合并模式。待在隔离目标分支推进一个兼容提交并对比重基前后合并状态。[合并设置 API](https://docs.gitcode.com/docs/apis/put-api-v-5-repos-owner-repo-pull-request-settings/) |

## 发现的问题与需要人决定的事

- 用户已确认本次可在指定个人测试仓操作。还需提供通过隐藏输入读入的 GitCode 登录凭据。优先验证 `tokenstest-bot` 身份及推送权限，必要时用仓主 `Inori-KJT` 对管理员操作取证。
- 在 GitCode 中若某项需要独立评审身份或当前仓没有可用 Runner，记录具体权限、设置或平台提示，再据此安排验收。S4 测试不需要调用 DeepSeek。
