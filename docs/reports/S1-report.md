# S1 修复审查引擎报告

## 做了什么

- **F1** `src/stages/deterministic.ts` 加载与本次 base/head 匹配的 PR 标题和描述，并且从 base 读取 `AGENTS.md`、`REVIEW.md` 和 `.dsh-review/`。发现规则变更时保留 `held`。`src/stages/agents.ts` 把限定篇幅的实际补丁、规则、意图和评审判据传给找问题与核实的会话。缺少 PR 元数据时明确提示。平台返回另一对提交时暂停本次运行。`src/core/run.ts` 和 `src/app/scheduler.ts` 保存恢复所需的意图快照。
- **F2** `src/adapters/git-cli.ts` 按完整 head SHA 创建 detached worktree，移除写权限。阶段结束、失败或取消时删除目录和 Git 注册记录。设置权限时不跟随符号链接。`src/adapters/dsh-agent-runner.ts` 限制真实会话的工具，提供固定版本的 base/head 文件读取和有界的仓内搜索。旧 checkout 的改动继续留在原处。
- **F3** `src/core/review-disposition.ts` 从核实票推导展示级别。Important 一场会话肯定时为 `shown`，至少两场独立会话肯定且没有否决时为 `blocking`。Nit 不取得阻断资格。没有肯定票不发布。有否决时拒绝。额外核实使用现有预算。`src/app/http.ts` 和 `src/app/views.ts` 增加展示级别，已有发现生命周期和人工扣留继续可用。
- **F4** `src/core/ports.ts`、`src/stages/agents.ts` 和 `src/adapters/dsh-agent-runner.ts` 要求核实结果带 `findingId`。工具拒绝越批、重复和无效结论，流水线也按编号验证并匹配。票按独立会话计数。新发现编号包含运行身份。
- `src/adapters/fakes.ts` 更新模拟适配器。`tests/pipeline.test.ts`、`tests/scheduler.test.ts` 和 `tests/dsh-runner.test.ts` 更新协议覆盖，另增加 `tests/s1-review.test.ts` 覆盖真实 Git、落库、取消、失败和版本错配。

## 测试结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 170 项通过，0 项失败 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.json` | 退出码 0 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.pure.json` | 退出码 0 |
| `git diff --check` | 退出码 0 |

## 真实运行

### 真实 Git 提交与注入缺陷

命令为 `node --test --test-reporter=tap tests/s1-review.test.ts`。

创建两个真实提交，在 head 注入两处算术回归，并在运行前把原 checkout 的源码改成不同内容。用真 Git 适配器、SQLite 和可重复的脚本审查器跑三次。同一次核实故意乱序返回，附带未知编号和重复编号。Quick 产生建议，Standard 在另一个核实会话确认后达到阻断阈值。三次均验证对原 checkout、外部符号链接目标和 Git worktree 列表的影响。

```text
$(sed -n '/^# {"runId"/p; /^# tests /p; /^# pass /p; /^# fail /p' /tmp/dsh-review-s1-replay.txt)
```

### 真实 DSH 宿主与本地模型替身

以 DSH `0.2.2-alpha.3` 启动隔离 profile，构造一个本地 Git PR，由真实 DSH 会话调用回环地址上的 OpenAI 兼容脚本模型。模型替身固定提交已知发现和带编号的核实票。这验证宿主工具注册、实际投递以及核实协议。脚本模型不用于估算模型检出能力。

本次执行目录为 `/mnt/data/zhaochi/dsh-smoke.x1a4xS/s1-host.CyytoQ`。在独立 profile 中配置 `provider.mjs` 回环地址及本地 `plug`，运行 `node provider.mjs "$PWD/provider.port"`，再用 `../tools/node_modules/.bin/dsh review --host 127.0.0.1 --port "$dsh_port" --no-open` 启动。测试结束后关闭进程。实际输出

```text
$(cat /mnt/data/zhaochi/dsh-smoke.x1a4xS/s1-host.CyytoQ/provider.log)
$(cat /mnt/data/zhaochi/dsh-smoke.x1a4xS/s1-host.CyytoQ/result.json)
```

## 没做的和原因

- S2 的持久状态协议、失败自动重试、按触发来源计轮和版本替换留在 S2。S1 的 `blocking` 表示达到投票阈值，实际平台门禁留在 S5。
- 标准档额外核实使用独立 DSH 会话。本次验证使用同一路由，未验证第二模型。未接入真实 GitCode 流水线或变更 SuperAgent 源码。
- 当前只做本地提交与标签，未推送 GitHub。

## 发现的问题与需要人决定的事

- 用此版本在团队真实模型上测检出率，还需要一条团队允许的模型路由。此次三次缺陷回放验证的是 Git、管线、投票及清理机制，实际模型的检出率应在 S3 的标注集上判断。
- 真实 DSH 冒烟通过。外部强制杀死宿主进程的场景无法执行 JS 清理，重启后回收残留目录留待恢复机制完善时验证。
