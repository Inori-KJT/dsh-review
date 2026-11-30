# S5 门禁查询阶段报告

**进度**：已实现本机的只读门禁查询，尚未完成 S5。S3 的团队模型基线与上线底线仍待确认。

## 做了什么

- `src/app/gate.ts` 和 `src/app/http.ts` 提供 `GET /review/api/gate`。请求指定仓库、PR 编号、目标提交和源提交，并使用独立的 Bearer 凭据。请求与平台当前版本不同、依赖异常或调用方没有仓库权限时拒绝放行。平台只用于确认版本，评审放行只取自调度器保存的记录。
- `src/index.ts` 用已配置的 `gateRepos` 加上环境变量 `DSH_REVIEW_GATE_TOKEN` 显式启用查询。面板仍监听本机。门禁接口响应带 `Cache-Control: no-store`。启用查询不会自动启用远端门禁或评论发布。
- `src/adapters/gitcode-forge.ts` 使用 S4 已实测的 GitCode API 域名和 Authorization 请求头。远端错误只保留受控路径与状态码。平台凭据不进入链接及响应。
- `tests/s5-gate.test.ts` 新增授权、版本变化与故障覆盖。真实 Git 提交通过真实 HTTP 和 SQLite 回放。 `tests/trigger.test.ts` 验证 GitCode 读请求的凭据传输方式。

## 测试结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 195 项通过，0 项失败 |
| `node --test --test-reporter=tap tests/s5-gate.test.ts` | 4 项通过，0 项失败 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.json` | 通过 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.pure.json` | 通过 |
| `git diff --check` | 通过 |
| SuperAgent 快照的 `vitest run tests/pr-workflow.spec.ts tests/github-read.spec.ts tests/github-pr-verify.spec.ts` | 39 项通过，两套插件独立运行 |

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

## 没做的和原因

- 本次只实现并验证 S5 可以独立跑通的门禁查询。GitCode 发布、GitHub 适配器、两平台契约测试及 CI 启用尚未验收。S3 的团队样本与上线底线待确认，S5 暂不打完成标签。
- SuperAgent 原型的 PR 监听、机器人名单、工单绑定和修复任务投递在源码中存在。快照的 39 个现有测试使用替身验证原有行为，其中包括工作会话修复、复审和基于提交版本的签署。读取 dsh-review 的发现、绑定后的补读和双端端到端验收按 S7 推进。
- 此轮未调用模型服务，也未修改或推送任何外部仓库。

## 发现的问题与需要人决定的事

- 评论用于通知人和定位问题。SuperAgent 的修复输入需要来自授权接口，按仓库、PR 和当前版本查询。CI 使用独立的服务凭据读取这一版是否通过。人在 GitCode 审批，代码平台执行合并规则。
- 推荐给 dsh-review 和 SuperAgent 分配不同的平台身份。测试中的 `tokenstest-bot` 为临时模拟身份。GitCode 实验表明，开发者角色可写状态，也可能合并未保护的分支。试运行时应明确保护目标分支和允许合并的人。
- S4 实测，其他名字的成功状态也可让 GitCode 通用门禁变绿。正式上线前须验证平台能够强制消费可信的当前版本判定，并保持人用面板仍在受控网络内。

### 需求上下文缺失或变更时的门禁缺口

本地回放使用真实 Git 提交、内存 SQLite、现有调度器和门禁查询。代码把 `>=` 改成 `>`，平台替身最初提供标题和空描述，评审替身返回零条发现。随后只修改 PR 描述，补上“恰好达到门槛仍要通过”的验收条件。两个提交版本均保持相同。原始输出如下。

```json
{"firstInput":{"title":"Update threshold","description":""},"beforeEdit":{"conclusion":"pass","allowed":true},"currentDescription":"Exact minimum must still pass.","sameCodeRunReused":true,"afterEdit":{"conclusion":"pass","allowed":true},"platformWrites":0}
```

这次回放验证了门禁行为。零条发现由测试替身提供。当前门禁确认代码版本和该版本的审查状态，未判断是否拿到了验收依据，也未检查验收依据是否在同一代码版本上发生变化。

**正式门禁待验收。** 建议 S5/S6 验证缺少必要验收依据时仍能报告代码层面的发现，并明确哪些要求待确认。还需用同一代码版本复现验收条件更新，确认平台实际合并所依赖的旧绿灯失效。试验应覆盖平台已缓存一次成功检查的情况。

**S7 接入建议，待纳入设计。** 复用 SA 的工单关联与按需订阅思路。DR 的每条评审记录标明本次使用的需求来源、验收条件和相关历史证据，允许人写的 PR 直接关联 Issue 或由负责人确认。确认需求变更后沿用现有的人工重审入口。普通评论继续按总论第 5 节记作反馈。多 PR 合并候选的集成审查仍按原计划验收。
