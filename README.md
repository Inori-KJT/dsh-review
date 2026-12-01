# dsh-review

一个跑在 DeepSeek Harness（DSH）里的代码评审引擎。它读一个合并请求的差异，起若干只读的 agent 会话去找问题，核实这些发现，最后把结果放进一个本机面板里让人逐条处置。

**当前试用版本为 `rework` 分支的 `0.1.0-s10.1`。** 已验证安装包、终端命令和人工面板，可在 GitCode 试点仓只记录或按仓发布评论。目标分支仍由授权人员把关，GitCode 通用流水线的自动强制阻断验收未通过。第 8 节列出了各项功能的交付范围。

人和 SuperAgent Worker 可在推送前审查本地提交。操作、限次和回执说明见 [提交前自审](docs/s10-preflight.md)。

人工评审工作台的 DSH 侧栏入口、Xshell 转发与逐项操作见 [人工面板指南](docs/s9-panel.md)。

终端和 Codex 的安装、授权与调用方式见 [S8 通用入口](docs/s8-client.md)。源码链接到 DSH 前先运行 `npm ci`，修改源码后用 `npm run build` 更新宿主加载的 JavaScript。

---

## 1. 它做什么，不做什么

**做。** 拿到一个 GitCode 合并请求，比较它的 base 与 head 两个提交，把差异与相关文件交给两个只读的审查会话（一个看正确性，一个看安全），收上来一批结构化发现，再交给独立的核实会话逐条验真，最后按严重度、既有问题、脱敏规则筛一遍，放进面板等处置。

默认只记录。管理员同时配置 `writableRepos` 和 `commentRepos` 后，白名单仓库可收到行内评论和摘要。DR 提供当前 PR 的实时放行结论。平台执行最终合并，已测的 GitCode 通用流水线仍可能接受过期或无关的绿灯。[S5 合并实验](docs/reports/S5-report.md#gitcode-普通合并的五组对照)

---

## 2. 你需要先有什么

| 项 | 要求 | 为什么 |
|---|---|---|
| DSH | 0.2.2-alpha.3 或兼容版本 | 插件用了它的会话接口；0.1.x 没有 `dsh-agent-preset`，装不上 |
| Node.js | 24 以上 | 用到 `node:sqlite` 与类型剥离 |
| git | 2.32 以上 | 按提交建工作树 |
| GitCode 访问令牌 | 能读目标仓库的 PR 与评论 | 面板发起评审时要从平台取 PR 的 base/head |
| 目标仓库的本地克隆 | 一个 git clone | 引擎在克隆里建工作树，不在克隆里改代码 |

GitCode 令牌可放在仅服务账号可读的文件中，也可由宿主通过 `GITCODE_TOKEN` 注入。文件格式如下。

```json
{ "token": "你的令牌", "login": "你的账号" }
```

保存后把权限收紧：

```bash
chmod 600 ~/.config/gitcode/credentials.json
```

---

## 3. 安装

以下命令按顺序执行。约定：代码放在 `/opt/dsh-review`，DSH 配置根用 `/opt/dsh-review-home`，profile 名用 `review`。你可以换成自己的路径，但要保证后面每一处引用一致。

**第一步，装依赖并检查。**

```bash
cd /opt/dsh-review
npm ci
npm test
npm run build
```

这些命令检查源码，并生成 DSH 加载的 JavaScript。

**第二步，建一个独立 profile。**

```bash
export DSH_HOME=/opt/dsh-review-home
dsh review --from-default-profile web --dump-config > /dev/null
```

**第三步，写 profile 配置。**

编辑 `$DSH_HOME/profiles/review/cordis.patch.yml`，内容如下。把端口与模型换成本机可用的值。

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: 3085

- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      relay:
        displayName: 本地模型
        apiKeyEnv: RELAY_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:18080/v1
        models:
          - id: maas-deepseek-v4.1-flash-volcengine-codeagent
            name: deepseek-v4.1-flash
            contextWindow: 1048576
            maxTokens: 65536

- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: relay
    model: maas-deepseek-v4.1-flash-volcengine-codeagent
```

**第四步，把插件装进这个 profile。**

```bash
dsh plugin --profile review add "link:/opt/dsh-review"
```

命令跑完后**必须手工检查** `$DSH_HOME/profiles/review/package.json` 里的 `dsh.profile.bundles` 有没有 `dsh-review`。没有就手工加上。安装器不会自动加，这是 DSH 的既定行为。

```json
"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-review"]
```

**第五步，建立状态目录并写插件配置。**

先用运行 DR 的账号创建可写的状态目录，例如 `mkdir -p /opt/dsh-review-state`。

存成 `/opt/dsh-review-config.json`：

```json
{
  "stateDir": "/opt/dsh-review-state",
  "port": 3088,
  "repos": { "你的组织/你的仓库": "/opt/clones/你的仓库" },
  "targets": ["你的组织/你的仓库"],
  "pollSeconds": 60,
  "depth": "standard",
  "tokenConfigPath": "/opt/dsh-review-home/.config/gitcode/credentials.json",
  "resumeOnStart": true
}
```

各项含义：

| 字段 | 必填 | 含义 |
|---|---|---|
| `stateDir` | 是 | 数据库与运行期文件的可写目录 |
| `port` | 否 | 面板端口，默认 3087。**不能与 `webserver.port` 相同**，那是 DSH 自己的面板 |
| `repos` | 是 | 仓库名到本地克隆路径的映射 |
| `platform` | 否 | 每个实例选 `gitcode` 或 `github`，默认 `gitcode`。GitHub 从 `GITHUB_TOKEN` 读取 API 凭据，私有仓库的 Git fetch 使用本地克隆的凭据配置 |
| `targets` | 否 | 只监听这些仓库；不写就是 `repos` 的全部键 |
| `pollSeconds` | 否 | 多久查一次有没有新提交，默认 60 |
| `depth` | 否 | 初始默认评审档位，可选 `quick`、`standard`、`deep`。之后在面板批准的档位用于新运行 |
| `tokenConfigPath` | 否 | 不写就要在环境变量里给 `GITCODE_TOKEN` |
| `writableRepos` | 否 | 允许插件发布的仓库，默认为空 |
| `commentRepos` | 否 | 在可写名单内明确开启行内评论和摘要的仓库，默认只记录 |
| `gateRepos` | 否 | 允许持有 `DSH_REVIEW_GATE_TOKEN` 的 CI 查询评审结论的仓库 |
| `developmentBotLogins` | 否 | GitCode 上的独立开发机器人登录名。已有待修复或待人工确认的评审时，按仓库推送事件中匹配分支和 head 的身份计算机器人轮次 |
| `resumeOnStart` | 否 | 重启后是否接着跑没跑完的活，默认是 |

启用评审查询后，PR 描述可用 Markdown 二级标题 `## 验收条件` 或 `## Acceptance Criteria`，正文写能核对的行为，例如「金额恰好达到门槛时通过」。标题和完整描述必须在评审输入限额内。未提供可用验收条件时仍会评审代码，门禁查询会报告 `requirements_missing`。修改标题或描述后要人工发起重审，原通过结论会在门禁查询时失效。已保存的早期评审记录需要重审一次才能作为门禁依据。

`GET /review/api/gate` 接收 `repo`、`pr`、`base` 和 `head`。在受控 CI 或审批终端预先注入 `DSH_REVIEW_GATE_TOKEN`，用受保护分支中的脚本和配置在合并前查询。

```bash
node scripts/check-review-gate.mjs "$REVIEW_ORIGIN" "$REPO" "$PR" "$BASE_SHA" "$HEAD_SHA"
```

脚本只在服务实时返回该仓库、PR 和两个提交的明确通过结论时退出 `0`。在 GitCode 个人测试仓，DR 停机后平台接受了旧绿灯，仅有其他单测成功时平台也接受了普通合并。该配置可用于只记录、发评论和合并人实时核对，强制阻断尚未通过验收。[真实合并实验](docs/reports/S5-report.md#gitcode-普通合并的五组对照)

启用评论发布或门禁查询的实例需要独立的 `DSH_REVIEW_OPERATOR_TOKEN`。浏览器访问面板时用用户名 `operator` 和该凭据登录。通过本机连接或 SSH 隧道访问面板。把评审服务和可执行代码的 SuperAgent worker 放在不同系统账号或容器，由评审服务保管操作员凭据。CI 只持有查询凭据。

配置 `developmentBotLogins` 后，评审服务读取 GitCode 仓库最近 100 条推送事件。匹配不到变更版本时等下一轮轮询，仍无法确认时记日志并继续普通复审。跨仓 PR 也走普通复审。开发机器人应使用独立的平台账号，便于把人的提交排除在机器人修复轮次之外。

**第六步，启动。**

```bash
export NVM_DIR=$HOME/.nvm; . $NVM_DIR/nvm.sh
export DSH_HOME=/opt/dsh-review-home
export DSH_REVIEW_CONFIG=/opt/dsh-review-config.json
export DSH_REVIEW_PROBE=/opt/dsh-review-plugin.log
export RELAY_API_KEY=<你的模型密钥>
export https_proxy=<你们的内网代理>       # 如果访问 gitcode.com 需要代理
export no_proxy=localhost,127.0.0.1

dsh review --host 127.0.0.1 --port 3085 --no-open
```

---

## 4. 怎么知道它起来了

**看探针文件。** `$DSH_REVIEW_PROBE` 指向的文件应当出现这几行，按顺序：

```
apply entered
config loaded: stateDir,port,repos,...
building deps
deps built
starting panel
panel up: http://127.0.0.1:3088/review/ui
resumed 0 runs
polling started every 60000ms
started: 1 targets
```

**为什么看文件而不是看日志：** DSH 启动这条路径上 `ctx.logger` 的输出不可见。我在开发时被这一点误导过一整轮，所以插件自己往文件里写。

**看端口。**

```bash
ss -lntp | grep -E ':3085|:3088'
```

两个都要在监听。**只有 3085 在、3088 不在，说明清理逻辑被提前执行了**，见第 7 节第一条。

**看面板。**

```bash
curl -s http://127.0.0.1:3088/review/api/health
# {"ok":true,"at":"..."}
```

然后用浏览器打开 `http://127.0.0.1:3088/review/ui`。

**看数据库。**

```bash
sqlite3 /opt/dsh-review-state/dsh-review.sqlite 'select pr, status, round from runs'
```

`sqlite3` 没装就用 python3：

```bash
python3 -c "
import sqlite3
con=sqlite3.connect('/opt/dsh-review-state/dsh-review.sqlite')
for row in con.execute('select pr, status, round from runs'): print(row)
"
```

---

## 5. 怎么用

**自动。** 插件每 `pollSeconds` 秒查一遍 `targets` 里所有开放中的合并请求。哪个请求的 head 提交是新的，就自动评审一次。你不用做任何事。

**手动。** 配置操作员凭据后，在工作台的“手动发起评审”表单填入仓库和 PR 号。

**看结果。** 首页三栏：等你处理、进行中、已完成。点任一条进详情页，能看到九个阶段各自的状态与耗时、每条发现的票数与位置。

**处置。** 在发现旁选择处置、填写理由并保存。面板记录操作与理由，也支持人工重审和核对平台审批。[面板操作指南](docs/s9-panel.md)

**出报告。** 观察期结束后生成决策包：

```bash
node scripts/decision.mjs --db /opt/dsh-review-state/dsh-review.sqlite --days 6
```

它读库里的运行、发现、处置，算四个指标，判断要不要进入下一步，输出一页 Markdown。数据不足时它会直接说"数据不足"，不编建议。

---

## 6. 终端与工具入口

安装包会把 `bin/dsh-review.mjs` 注册为命令 `dsh-review`。安装方法和各项凭据见 [终端与 MCP 指南](docs/s8-client.md)。

| 入口 | 用途 |
|---|---|
| `dsh-review --version` | 查看本地安装的客户端版本。 |
| `dsh-review doctor` | 连接运行中的 DR，检查服务和宿主信息。 |
| `dsh-review review --once --repo OWNER/REPO --pr 12` | 发起或复用一次正式 PR 评审。 |
| `dsh-review findings --repo OWNER/REPO --pr 12 --head "$HEAD_SHA" --json` | 读取对应提交的评审发现。 |
| `dsh-review preflight --repo OWNER/REPO --base "$BASE_SHA" --json` | 自审本地分支已提交、尚未推送的改动。 |
| `dsh-review mcp` | 启动供工具客户端调用的 MCP 入口。 |


---

## 7. 六个已知的坑

按踩到的次数排，每一条都真出现过。

**一，`ctx.effect` 的用法。** 它是 `effect(setup)`，`setup` 返回清理函数，清理函数在卸载时才调用。写成"setup 里直接清理"会让面板与数据库在启动瞬间被关掉，症状是端口不监听、随后每个轮询报 `database is not open`。

**二，`.js` 与 `.mjs` 里不能有任何 TypeScript 语法。** `export type` 会直接语法错。Node 只对 `.ts` 做类型剥离。

**三，`dsh plugin add` 不把插件加进 bundles。** 必须手工改 `package.json`。

**四，`restrict` 的允许名单只能写全局工具名。** 把自己注册的工具名写进去会报 `unknown global tools`；自作用域的注册本来就对限制免疫。

**五，工具注册的 `output` 必须同时给 `schema` 与 `render`。** 只给 `schema` 会报错。

**六，消息投递的来源必须是 `user-rpc`。** 自定义来源会被静默丢弃：投递返回成功、状态照常翻动，但模型收不到提示词。

---

## 8. 已交付的功能与待验收项

| 功能 | 当前可以做什么 | 边界 |
|---|---|---|
| 可执行命令 | 安装后运行 `dsh-review`，命令入口见第 6 节。 | 自审、正式评审和发现查询分别按用途授权。 |
| 配置校验与诊断 | 插件启动时检查状态目录配置、仓库映射、平台值、档位、授权仓库及凭据组合。服务启动后可用 `doctor` 诊断连接，指定仓库和 PR 还可检查该目标的访问。 | 目前尚无独立的离线配置校验命令。部署前单独检查一份 JSON 与诊断运行中的服务是两个不同的操作。 |
| 面板配置历史 | 在“配置与历史”中批准新的默认评审档位、比较两个版本或恢复历史档位；运行详情显示实际使用的档位和配置版本。 | 版本历史覆盖默认档位。预算上限随预设档位定义，面板可查看。 |
| 提示词版本管理 | 审查与核实提示词随代码版本维护。 | 面板尚不支持编辑、比较、发布或回滚提示词。恢复历史档位只影响默认档位。 |
| 平台发布与合并 | GitCode 已实测行内评论、摘要和实时门禁查询。 | 自动强制阻断验收未通过；GitHub 真实 PR 写回与保护行为仍待验收。 |

真实 DSH 和 DeepSeek Flash 在合成代码中检出了注入的边界缺陷，并完成 Worker 修复和复审。团队真实项目的检出率、误报率、平均成本与人工用时仍需试运行样本。本轮回归基线与真实合并结果见 [S5 报告](docs/reports/S5-report.md)，模型用量样例见 [S10 报告](docs/reports/S10-report.md)。


---

## 9. 目录结构

```
dsh-review/
  index.mjs              插件入口的薄包装（.mjs，不能有 TS 语法）
  cordis.patch.yml       两个只读 agent 预设：无 shell、无网络、不能写文件
  bin/dsh-review.mjs     安装后暴露为 dsh-review 命令
  client/                DSH 侧栏入口
  src/
    index.ts             插件装配：读配置、起面板、起轮询、崩溃恢复
    core/                领域逻辑，零外部依赖，全部可单测
      model.ts           类型总表
      ports.ts           六个端口：平台、仓库、会话、存储、通知、风险
      stage.ts           阶段接口与三种结果
      pipeline.ts        九个阶段的顺序与三档预设
      budget.ts          预算记账与三档硬上限
      invariants.ts      八条防循环不变量
      fingerprint.ts     发现指纹，自写 UTF-8 与 SHA-1
      sanitize.ts        脱敏：十类规则加高熵串
      run.ts             流水线编排
    stages/              九个阶段的具体实现
      deterministic.ts   collect、plan、dedupe、classify、filter
      agents.ts          find、verify（唯一会起会话的两个）
      publish.ts         gate、publish
    adapters/            外部世界，允许用 node:*
      dsh-agent-runner.ts  把一次评审请求变成一次真实会话
      gitcode-forge.ts     GitCode 查询与受控写回
      git-cli.ts           按提交建工作树、读文件、解析差异
      sqlite-store.ts      SQLite 持久化
      fakes.ts             假件，测试用
    app/
      scheduler.ts       运行状态的唯一写入者
      trigger.ts         轮询
      http.ts            接口与面板服务
      views.ts           服务端渲染
      eval.ts            评测集与指标
      decision.ts        决策包
      cli.ts             组合根
  tests/                 自动化回归与隔离样例
  prompts/               三份判据
  scripts/               评测、联调及实时门禁查询脚本
  spike/                 五个阶段的验证装置，不进主流程
  docs/                  设计、使用说明和分阶段验证报告
```
