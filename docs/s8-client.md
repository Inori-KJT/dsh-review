# 从终端或 Codex 调用 dsh-review

CLI 和 MCP 都连接本机正在运行的 DR 服务。DR 查代码平台、创建或复用运行，并保存问题编号。调用方可以发起和读取评审。人工裁决、平台审批和合并仍由各自的入口处理。

## 安装与启动

需要 Node 24 或更新版本，宿主安装与模型配置见 [README](../README.md#3-安装)。在源码根目录运行以下命令，可将生成的 tgz 复制给另一台机器。目标机从包安装时只需要运行依赖。

```bash
npm ci
npm pack
npm install --prefix "$HOME/review-client" ./dsh-review-0.1.0-s10.1.tgz
export PATH="$HOME/review-client/node_modules/.bin:$PATH"
dsh-review --version
```

为现有 DSH 评审 profile 安装同一版本，并确认 profile 的 bundles 包含 `dsh-review`。配置文件由宿主的 `DSH_REVIEW_CONFIG` 指定。下面是手动评审所需的一个配置。先建立状态目录，并把仓库路径换成实际的本地克隆；空的 targets 关闭主动扫描。

```json
{
  "platform": "gitcode",
  "stateDir": "/opt/review-state",
  "repos": { "owner/repo": "/opt/checkouts/repo" },
  "targets": [],
  "startRepos": ["owner/repo"],
  "findingsRepos": ["owner/repo"]
}
```

由服务负责人通过环境分别提供三个不同的值。宿主持有全部三个值，能发起和取回评审的客户端只接收前两个。只读客户端只接收第二个。宿主还沿用现有的模型、平台只读凭据和按仓配置的发布策略。

| 环境变量 | 用途 |
|---|---|
| `DSH_REVIEW_START_TOKEN` | 在 startRepos 指定的仓库发起评审。服务端决定评审深度与发布方式。 |
| `DSH_REVIEW_FINDINGS_TOKEN` | 在 findingsRepos 指定的仓库读取当前提交的发现。 |
| `DSH_REVIEW_OPERATOR_TOKEN` | 人工面板操作。 |

在现有 DSH 服务环境中启动挂有插件的 profile。以下示例假设 profile 名为 review。客户端默认连接本机 3087，端口不同时用 `DSH_REVIEW_URL=http://127.0.0.1:端口` 指定。

```bash
dsh --profile review --no-open
```

## 终端

```bash
dsh-review doctor
dsh-review doctor --repo owner/repo --pr 12
dsh-review review --once --repo owner/repo --pr 12
dsh-review findings --repo owner/repo --pr 12 --head "$HEAD_SHA" --json
```

`doctor` 检查服务标识、API 版本、两侧 Node 版本、宿主版本（宿主可识别时）、SQLite 架构版本、配置来源及适配器声明的能力。带仓库和 PR 时还会以两种实际凭据读取当前开放 PR 和发现接口，据此报告平台可达性。无目标时此项为 null。适配器的能力声明不能证明某仓已开启或强制执行合并保护。

`review` 返回 runId、base、head、reused，并异步启动运行；`--once` 表示提交一次。若返回 reason 或 circuitOpen，应查看运行详情。读取时将返回的完整 head 赋给 HEAD_SHA。若为 `{"state":"pending"}`，稍后重读。已完成时可取得 runId、partial 和 findings，其中已扣下的发现只提供编号和状态。空列表与等待中可以区分，合并判定使用原有门禁入口。

## MCP

在 Codex 的 MCP 配置中加入以下段落，将 command 换成安装后的绝对路径。启动 Codex 的进程需能读取列出的环境变量。每个连接只暴露发起和查询两个工具。

```toml
[mcp_servers.review]
command = "/opt/review-client/node_modules/.bin/dsh-review"
args = ["mcp"]
env_vars = ["DSH_REVIEW_URL", "DSH_REVIEW_START_TOKEN", "DSH_REVIEW_FINDINGS_TOKEN"]
```

| MCP 工具 | 参数 | 对应 HTTP |
|---|---|---|
| start_review | repo、正整数 pr | POST /review/api/start?repo=…&pr=… |
| read_findings | repo、正整数 pr、完整小写 head | GET /review/api/findings?repo=…&pr=…&head=… |

两个工具的 JSON 与对应 CLI 命令一致。MCP 调用错误返回 isError，CLI 输出错误到 stderr 并以非零状态退出。401 提示检查相应的凭据，403 提示检查仓库授权，404 提示接口未启用，409 提示检查代码版本、评审状态或需求，503 表示依赖服务暂不可用。客户端拒绝把凭据发送到非本机地址或跟随重定向。API 版本不匹配时应核对服务端安装包，并更新、重启对应的 DSH profile。

## 更换模型执行器

进程内装配可向 `buildDeps` 注入实现核心 `AgentRunner.run` 契约的 runner；默认宿主传入 sessionHost 创建 DSH 执行器。两条路径均经过同一个 Scheduler。CLI 与 MCP 不选择模型，也不持有模型密钥。可重放的替代执行器示例在 `tests/fixtures/s8-service.mjs`。

## 从安装包核对合并前结论

从 S10.1 候选包起，受控 CI 或合并人可以从自己的安装目录执行查询脚本。服务负责人需在 DR 配置的 `gateRepos` 启用该仓库，并为调用方提供独立的 `DSH_REVIEW_GATE_TOKEN`。从平台读取目标和源提交的完整 SHA，在受信目录运行以下命令。

```bash
node "$HOME/review-client/node_modules/dsh-review/scripts/check-review-gate.mjs" \
  "$DSH_REVIEW_URL" "$REPO" "$PR" "$BASE_SHA" "$HEAD_SHA"
```

退出 0 表示 DR 对这次查询的版本和验收依据给出通过。退出非零时应暂停合并并核对原因。普通合并按钮是否强制执行这次查询，要按平台和目标仓实测。GitCode 测试仓曾在验收条件改变后接受旧绿灯，现阶段适合只记录、发评论和合并人实时核对。
