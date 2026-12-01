# S7 工单需求接入

这份补丁适用于本次验证的导师版 SuperAgent 源码快照。在隔离副本的根目录执行以下命令，再按该版本的构建流程加载补丁。DR 和 SA 使用同一台机器上各自的 DSH profile。本轮验证直接启动两边的 HTTP 路由，实际团队部署尚待验证。

```bash
git apply --check /mnt/data/zhaochi/dsh-review/docs/superagent-patch/s7-task-intent.patch
git apply /mnt/data/zhaochi/dsh-review/docs/superagent-patch/s7-task-intent.patch
```

在 SA 宿主的环境中设置 `DSH_REVIEW_INTENT_APPROVERS`。值为允许确认需求的来源身份，使用 SA 记录的 `source:id`，多个身份以英文逗号分隔。仅使用确认为个人独享的账号，人与自动化共用的账号无法证明是哪一方发言。SA 同时检查消息的 `human` 标记和工单关联。来源身份不在名单、消息来自机器人、只订阅为背景或已被工单退回，都不能构成确认。

在 DR 已有的配置中加入如下字段。仓库须已在 `repos` 中配置，地址填写对应 SA 的本地管理端口。来源由部署配置指定，每次读取均核对仓库、平台、PR 及绑定关系。管理端口和两套服务之间的回环连接须位于可信宿主内。

```json
{
  "taskIntentSources": {
    "owner/repo": "http://127.0.0.1:3082"
  }
}
```

确认人在工单接收消息的线程中发一条完整消息。第一行是“确认评审依据”，随后是需求原文和验收段。关联历史决定时，可在末尾列同仓旧 PR 编号，最多五个，各编号以空格分隔。DR 从代码平台读取相应旧 PR 的标题和描述。下面是一份示例。

```markdown
确认评审依据
客服需要查询历史订单，包括已经过期的订单。
## 验收条件
输入过期订单编号时，订单详情仍可查看。
## 相关 PR
#12
```

同一人发送下一份完整确认即取代旧版，也可单独发送“撤回评审依据”撤回自己的确认。多人各自保有确认时，由人解决歧义。PR 另写了验收段时，系统保守地核对验收段正文，两种表述有差异就留给人确认。提出确认后可以修改或清空重复的 PR 验收段。相同提交的旧放行失效后，操作员可以对当前依据重新评审。

结果中的 `task` 给出确认状态。已读取的确认可追溯到工单号、确认消息号、来源身份与关联的旧 PR。门禁继续依据 `allowed` 决定能否放行。来源离线、旧 PR 无法读取、超出范围或授权人尚未确认时，DR 可以审代码，需求待人确认。已经向 SA 配置过来源的仓库中，开发机器人开的 PR 在绑定工单前也需等确认。普通人写的无工单 PR 可以使用原有 PR 验收段。

在 DR 的仓库根目录可重放两个服务间的协作行为。下面的命令以隔离副本为参数。脚本在同一测试进程中运行两套 HTTP 服务，各自使用独立 SQLite 数据库，使用真实临时 Git 仓库和脚本评审器。

```bash
node --experimental-transform-types scripts/s7-ticket-smoke.mjs /path/to/patched-superagent
```

## 将已完成的评审送给工单 Worker

在隔离的 SA 源码根目录应用 `s7-worker-delivery.patch` 并重新构建。原版已在 `8c32a9d` 实测 Worker 收取路径。导师版已在 `0.1.43` 实测，可先应用前节的工单意图补丁再应用本补丁。只安装 Worker 补丁即可验证从 DR 到 SA 的投递方向。

```bash
git apply --check /mnt/data/zhaochi/dsh-review/docs/superagent-patch/s7-worker-delivery.patch
git apply /mnt/data/zhaochi/dsh-review/docs/superagent-patch/s7-worker-delivery.patch
```

DR 侧把仓库加入已有的 `findingsRepos` 并配置已有的只读接口令牌。升级 DR 后再启用 SA 的读取配置。SA 宿主使用下列环境变量。

| 变量 | 用途 |
| --- | --- |
| `DSH_REVIEW_WORKER_ORIGIN` | DR 的回环地址，如 `http://127.0.0.1:3083`，填写实际端口，省略路径及末尾斜线。 |
| `DSH_REVIEW_WORKER_REPOSITORY` | 本实例允许接收发现的一个仓库，如 `github:acme/widgets`。导师版 GitCode 使用 `gitcode:组织/仓库`。 |
| `DSH_REVIEW_FINDINGS_TOKEN` | 与 DR 约定的只读令牌，区别于平台、裁决和门禁凭据。 |
| `DSH_REVIEW_BOT_LOGIN` | 独立评审账号的登录名。SA 忽略它的评论、行内回复和评审正文，结构化内容从 DR 读取。 |
| `DSH_REVIEW_DELEGATORS` | 可选。除 PR 作者外，允许代表团队委派的个人账号，以英文逗号分隔。 |

人写的 PR 由作者或配置的负责人在本 PR 的会话评论中单独发送 `@开发机器人登录名 处理评审意见`。撤回时发送一条新的 `@开发机器人登录名 撤回评审委派`。委派要进入绑定的工单。SA 按平台身份区分人和机器人，个人账号必须可以区分发言人。撤回影响后续投递，已开始的操作仍按工单处理。

绑定事务提交后，SA 主动补读。随后按 SA 原有 PR 轮询节奏补送。读到新发现时再查一次平台版本和本地绑定。只记录模式用于观察。普通意见写明作者可自行取舍，阻断意见要求修复或说明理由。待人工裁决项的正文由 DR 保管。导师版测试使用新工单且未配置内置 `executor.reviewer`。已有内置评审任务仍由原工作流处理，切换时应从新工单开始。本次接收路径不负责协调两个同时发布意见的评审器。

从 DR 仓库运行下列命令，参数是已应用补丁且装好开发依赖的 SA 副本。命令用本地 HTTP、SQLite、SA 工单和会话收件箱测试，无需平台账号。可选参数 `--flash` 会用宿主环境中的 `DEEPSEEK_API_KEY` 向官方 Flash 发送一次合成收件记录，限制输出为 180 tokens。代理环境可使用 Node 25 的 `NODE_USE_ENV_PROXY=1`。

```bash
node --experimental-transform-types scripts/s7-delivery-smoke.mjs /path/to/patched-superagent
```

## S10 导师版 Worker 的提交前自审

在前述两份 S7 补丁已应用的导师版 0.1.43 副本，从 SA 源码根目录执行以下命令，再按 SA 的部署方式构建并加载。该补丁在导师版本地快照验证。原版 SA 可从命名分支使用 CLI，原版 Worker 工具自动调用本补丁的兼容性未验证。

```bash
git apply --check /mnt/data/zhaochi/dsh-review/docs/superagent-patch/s10-worker-preflight.patch
git apply /mnt/data/zhaochi/dsh-review/docs/superagent-patch/s10-worker-preflight.patch
```

给 SA 宿主设置 `DSH_REVIEW_PREFLIGHT_CLI` 为安装后 `bin/dsh-review.mjs` 的绝对路径，另给它 DR 的 `DSH_REVIEW_URL` 和专属于 Worker 的 `DSH_REVIEW_PREFLIGHT_TOKEN`。配置完成后重启 SA。Worker 在工单目录调用原有的 `orchestrator_pre_review` 工具。若请求来自受支持的平台链接，使用链接对应的已配置仓库。其他来源仅在部署只有一个候选仓库时自动选择，仓库歧义交回调用者处理。

设置了 CLI 时由 DR 执行此次预审。失败或限次的结果交还 Worker，避免再起内置核实会话。工具返回前会检查当前代码版本。移除 CLI 变量并重启 SA 即可恢复该版本原有预审选择。该选择只作用于开 PR 前的工具。若还启用导师版发布后的内置审核，需要继续按 S7 的部署约定协调正式评审与发布方。

在 DR 源码根目录运行以下命令，可用隔离的 SA 工单、真实 Git、CLI、HTTP 和 SQLite 重放工具调用。模型和平台使用替身。

```bash
node --experimental-transform-types scripts/s10-worker-smoke.mjs /path/to/patched-superagent
```
