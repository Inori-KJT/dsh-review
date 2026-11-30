# S2 审查状态模型报告

## 做了什么

- `src/core/model.ts`、`src/core/run.ts`、`src/core/review-state.ts` 定义运行和发现状态。PR 结论从当前版本的运行、覆盖状态和阻断项推导。预算不足时，运行记为完成并带部分完成标志，未核实项保留为 `unverified`。人工记录检查理由后，阻断项仍需各自处置。
- `src/adapters/sqlite-store.ts`、`src/core/ports.ts` 存储审查版本、人工重审尝试、前后替换关系和发现处置。仓库、PR、base、head 标识一个逻辑审查记录。人工重审沿用 `recordId`，增加 `attempt`。版本替换和待处理发现的移交在同一 SQLite 事务中提交。升级 S1 数据库时保留旧运行及旧轮次，旧轮次不计作机器人修复。
- `src/app/scheduler.ts` 对同一版本的自动触发去重，失败最多自动重试两次，继续使用已保存的阶段检查点。新版本使旧运行变为 `superseded`，阻断项自动带到新版本。每个 PR 最多三次机器人修复，第三次仍有阻断项时转人工，第四次机器人修复记录等待人工。人的推送和人工复审可继续推进。第七次自动审查触发 24 小时熔断，人工入口可继续处理。
- `src/app/trigger.ts`、`src/index.ts`、`src/app/cli.ts`、`src/adapters/git-cli.ts` 读取当前 PR 版本，区分打开、机器人修复、人推送、变基和人工审查。变基或无法确认祖先关系时重新审全量。轮询只根据版本触发，评论不会创建运行。
- `src/stages/agents.ts`、`src/stages/deterministic.ts`、`src/stages/publish.ts`、`src/core/review-disposition.ts` 落库 `shown` 和 `blocking`。旧阻断项遇到可能影响其位置的变更时成为 `stale`，继续阻断，直到核实有代码证据表明已修复，或由人裁决。误报和有意为之的指纹保持静音。已解决的问题在新 head 上重新出现时记录 `reopenedFrom`。
- `src/app/http.ts`、`src/app/views.ts` 显示结论、重审和替换链。面板操作交给 Scheduler。人工关闭必须填理由，机器人拒绝修复只进入 `awaiting_adjudication`。
- `tests/s2-review-state.test.ts` 新增真实 Git 提交和模拟模型故障的验收回放。`src/adapters/fakes.ts` 和现有测试覆盖更新后的状态与入口。

## 测试结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 179 项通过，0 项失败 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.json` | 通过 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.pure.json` | 通过 |
| `git diff --check` | 通过 |

## 真实运行

### 真实 Git 版本与模拟审查事件

命令为 `node --test --test-reporter=tap tests/s2-review-state.test.ts`。测试仓从真实 Git 提交注入两个算术缺陷，使用真实 Git 适配器、SQLite 和本地脚本审查器。依次复现单项裁决、机器人轮次用尽、人修复、缺陷再出现、人工重审和提供方故障。原始输出

```text
$(sed -n '/^# {/p; /^# tests /p; /^# pass /p; /^# fail /p' /tmp/dsh-review-s2-replay.txt)
```

### SQLite 升级

用 `git archive step-S1-done` 解出 S1 源码，用该版本的 `SqliteStore` 创建一个含两个 PR 版本的数据库，再用 S2 的 `SqliteStore` 打开两次。两条记录都保留，旧运行指向当前运行，旧轮次保留为历史数据。原始输出

```text
{"migration":"S1 to S2 SQLite","history":2,"older":"superseded","current":"legacy-current","recordedLegacyRound":3,"countedRobotRounds":0,"reopen":true}
```

### DSH 冒烟复验

沿用 S1 宿主验证的隔离 profile，在回环地址运行 `node provider.mjs "$PWD/provider-s2.port"`，启动 `../tools/node_modules/.bin/dsh review --host 127.0.0.1 --port "$dsh_port" --no-open`。真实 DSH 工具提交经 S2 调度器和 SQLite 得到 `shown`。原始输出

```text
$(cat /mnt/data/zhaochi/dsh-smoke.x1a4xS/s1-host.CyytoQ/result-s2.json)
```

## 没做的和原因

- 未执行 S3 的团队模型质量评估。这里模拟了确切可复验的模型结果和失败。
- 未发布平台评论或启用合并门禁。鉴权门禁与测试仓联调仍按 S4–S7 推进。只有可信来源可以明确提供 `bot_fix_push`，当前 GitCode 轮询看不到这类来源凭据，因此普通推送走 `human_push`。真实机器人事件分类在联调时验收。
- 提交和标签保留在本地。未推送 GitHub，未开始 S3。

## 发现的问题与需要人决定的事

- 同一版本手动重审采用同一审查记录下的新尝试，保留旧结果和配置版本。历史版本若再次出现在自动轮询中，会等人工确认，避免复用陈旧的通过结论。
- 第三次机器人修复若已清除全部阻断项可以通过。若仍有阻断项则转人工。自动熔断和机器人轮次上限都不会封死人工复审入口。
- 新版本若无法确认与上一轮的连续性，保守地把旧阻断项加入复核。缺少证据时它继续阻断。
