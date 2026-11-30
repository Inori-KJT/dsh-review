# S5 平台适配与门禁阶段报告

**进度。** 本地已实现 GitCode 与 GitHub 的平台适配、受控评论发布，以及按代码和验收依据查询结论。S5 仍待远端验收。S3 的团队模型基线与上线底线仍待确认。

## 做了什么

- `GET /review/api/gate` 要求调用方指定仓库、PR 编号、目标提交和源提交，并使用独立的 Bearer 凭据。查询前后核对代码与 PR 标题和描述，按内部审查记录得出结果。资格不足时给出 `requirements_missing`、`requirements_changed` 或 `requirements_unreviewed`。
- `src/index.ts` 用已配置的 `gateRepos` 加上环境变量 `DSH_REVIEW_GATE_TOKEN` 显式启用查询。面板仍监听本机。门禁接口响应带 `Cache-Control: no-store`。启用查询不会自动启用远端门禁或评论发布。
- GitCode 和 GitHub 使用各自的摘要、行内评论与状态 API，提供平台能力声明。GitCode 记录为可接流水线，自定义命名状态能否独立设为必需项仍待实测。GitHub 支持配置必需状态和限定来源。两种平台的正式门禁都要验证是否能强制消费可信的当前结论。[GitCode 评论 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-comments/) · [GitHub 评论 API](https://docs.github.com/en/rest/pulls/comments) · [GitHub 必需检查规则](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
- 只有同时位于 `writableRepos` 和 `commentRepos` 的仓库才发布评论。摘要标明审查的代码版本，扣下项仅公布数量。用评审账号与运行标记核对评论，已能在本地复现写入响应丢失后继续发布。当前发布模式为只记录或发评论。`block` 的平台联动待验收。
- 验收条件暂时由 PR 中的 `## 验收条件` 或 `## Acceptance Criteria` 提供。代码评审照常跑。验收依据变化后，在同一代码版本上可由人重审。有新提交且验收依据变化时，重新核对完整改动。

## 测试结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 207 项通过，0 项失败 |
| `node --test --test-reporter=spec tests/s5-forge.test.ts tests/s5-gate.test.ts` | 10 项通过，0 项失败 |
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

## 待验收与放行影响

- **正式合并门禁。** 真实 GitCode 授权缓存已过期。本地接口会拒绝旧依据对应的绿灯。S4 实测中，其他名字的成功状态也可能让 GitCode 通用门禁变绿。需要在测试仓核对原生流水线能否强制消费当前结论，以及平台签收成功检查后，在同一提交上更新验收条件能否让这个早先的检查失效。GitCode 的公开接口按请求时的当前 PR 绑定行内评论，提交切换与发布之间的窗口仍待联调。[GitCode 评论 API](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-pulls-number-comments/)
- **平台适配。** 两套适配器已通过本地替身契约，真实 GitHub 写入及新版本 GitCode 发布尚未验证。GitHub 评论发布需要能从 `/user` 识别作者的凭据。生产端的分支保护、评审账号权限和门禁消费方尚未启用。
- **需求依据。** 本轮验证 PR 写了可用的章节、评审看到的内容与当前内容相同。原始需求的权威来源、负责人确认和语义是否满足仍需团队场景验证。S6 建议用手工关联的工单跑通人写和 SuperAgent 写的 PR。S7 接入工单关联、按需订阅和补读，已有约定继续适用。
- **完成条件。** S3 的团队样本与上线底线待确认。S5 暂缓完成标签。本轮沿用本地提交，未调用模型服务。

### 需求上下文缺失或变更时的门禁缺口

本地回放使用真实 Git 提交、内存 SQLite、现有调度器和门禁查询。代码把 `>=` 改成 `>`，平台替身最初提供标题和空描述，评审替身返回零条发现。随后只修改 PR 描述，补上“恰好达到门槛仍要通过”的验收条件。两个提交版本均保持相同。原始输出如下。

```json
{"firstInput":{"title":"Update threshold","description":""},"beforeEdit":{"conclusion":"pass","allowed":true},"currentDescription":"Exact minimum must still pass.","sameCodeRunReused":true,"afterEdit":{"conclusion":"pass","allowed":true},"platformWrites":0}
```

这份历史输出来自修正前的回放。零条发现由测试替身提供。
