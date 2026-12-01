# 推送前审查本地提交

作者在功能分支上提交代码后，可以用本机 CLI 请 DR 看一次改动。DR 对指定的基线和当前分支提交运行 Quick 审查，有候选问题时开独立会话核实。结果从私有回执返回。作者可修复、记录理由或继续正常提 PR。正式 PR 仍按仓库策略审查，合并权限归代码平台。

## 开启入口

按 S8 指南给 DR 宿主和调用端装同一版本。团队已有的评审配置继续使用，在 `DSH_REVIEW_CONFIG` 中加入以下配置片段。示例仓须已经登记在 `repos`。服务端按调用方名称保存回执归属，名称应保持稳定，一个名称只交给一个人或一个 Worker 身份。

```json
{
  "preflightClients": {
    "alice": { "tokenEnv": "DSH_REVIEW_PREFLIGHT_ALICE", "repos": ["team/billing"] },
    "worker": { "tokenEnv": "DSH_REVIEW_PREFLIGHT_WORKER", "repos": ["team/billing"] }
  }
}
```

在 DR 宿主进程环境中分别提供上面两项专用随机令牌，重新启动评审 profile。每个调用端仅持有自己的值，并将它放在 `DSH_REVIEW_PREFLIGHT_TOKEN`。令牌与面板、门禁、正式评审使用的值分别配置。省略 `preflightClients` 时入口关闭。DR 沿用宿主模型配置，本次实测使用 DeepSeek Flash。

## 作者如何操作

在 Xshell 进入作者仓库的已提交分支。下面假设目标主干是 main，客户端和 DR 在同一台机器。端口按 DR 实际配置填写。也可通过 SSH 本地转发连接回环地址。首次输入令牌时终端不回显。

```bash
export DSH_REVIEW_URL=http://127.0.0.1:3087
read -rsp '自审令牌：' DSH_REVIEW_PREFLIGHT_TOKEN
echo
export DSH_REVIEW_PREFLIGHT_TOKEN
git status --short --branch
base=$(git merge-base main HEAD)
dsh-review preflight --repo team/billing --base "$base" --json
```

CLI 在临时目录里把当前命名分支打成独立 Git bundle。包含该分支可达的提交历史，暂存区、未提交的工作区改动和未跟踪文件均留在作者目录。仓库历史中曾提交后又删掉的内容仍可能在包内，因此只对允许送到该 DR 宿主的仓库开启。当前版本要求基线是 head 的祖先，包最多 32 MiB，基线和目标各最多 5 万个文件条目、256 MiB 文件内容。历史较大的仓可能仅改一行也超限。

命令中的仓库名由调用方指定，DR 核对仓库授权和包内版本。由于本步骤离线处理，平台仓库归属要到正式 PR 评审时核对。DR 在私有临时目录导入并核对版本。审完删除包和副本，在状态目录保存回执。私有回执限制的是调用端访问，DR 宿主管理员及配置的模型服务按其既有权限处理评审数据。CLI 将受理编号写到标准错误，将结果 JSON 写到标准输出。断线后可凭同一身份在任意目录用编号重读。

```bash
dsh-review preflight --id "$RECEIPT_ID" --json
```

| 作者看到的结果 | 含义及操作 |
|---|---|
| `completed`、`partial:false` | 看 `base`、`head` 及发现里的行号、触发条件和影响。空数组表示这次审查未交付发现。 |
| `partial:true` | 本次预算、文件覆盖或候选核实不完整。作者应对缺乏覆盖的改动补做人工检查。 |
| `held` | 仅返回编号和状态，敏感正文扣下。正式 PR 会有自己的审查与人工处置。 |
| `reused:true` | 返回上一次回执。同一仓库、同一 head 最多受理一次，失败或中断也保留记录。 |
| `pending`、`failed`、`interrupted` | 分别表示在处理、执行失败和执行中断。只有 completed 以成功退出。宿主异常退出后的未完成回执受理满 12 分钟标记中断。 |
| HTTP 409 | 同一仓库、同一 head 已由另一身份或以不同分支、基线受理。私有结果只向原调用身份提供。 |
| HTTP 429 | 同仓同分支滚动一小时最多受理两个不同 head，所有调用方共用额度。按返回的 retryAfter 秒数等待。 |
| HTTP 401 / 403 / 404 | 依次检查令牌、授权仓库、入口是否启用及回执归属。 |
| HTTP 413 / 422 / 503 | 分别检查包大小、Git 包或版本是否有效、服务是否正忙或不可用。无效包不计入分支额度。 |

自审阶段没有 PR 编号。DR 可读取基线的仓库规则和提交差异。尚未推送的工作如果依赖工单验收条件、聊天记录或关联旧 PR，可在正式 PR 绑定工单后走 S7 的需求交接。该上下文没有在 S10 私有接口中自动交接。

## SuperAgent 如何接入

导师版 0.1.43 的 Worker 可通过原有工具 `orchestrator_pre_review` 调用同一 CLI。该补丁可选，放在源码仓 `docs/superagent-patch/s10-worker-preflight.patch`，部署及联调命令见同目录 README。只配置一个预审执行方可避免双份模型费用。独立评审服务保持自己的状态和调用身份。面板挂载位置可单独决定。
