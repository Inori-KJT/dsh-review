# S3 效果基线报告

## 做了什么

- `src/app/eval-szz.ts`、`src/adapters/git-cli.ts`、`src/core/ports.ts` 和 `src/app/eval.ts` 实现基础 SZZ。从修复前删除或替换的旧行查 Git blame，保留引入提交、当时的文件与行号、对应修复提交。干净候选从较旧且未涉及已知修复的变更中筛出。两类候选都须有人确认才能用于团队基线。[SZZ 原论文](https://www.st.cs.uni-saarland.de/papers/msr2005/)
- `src/app/eval-baseline.ts` 计算处置比例、历史与注入缺陷各自的命中率、每个干净样本的阻断性误报数，以及会话、回合、token、评审延迟和人工处理时间。缺失值保留为 `null`。覆盖不全或任一有门槛的指标未达标，评测结论为 `hold`。
- `src/app/run-baseline.ts` 用真实 Git、SQLite 和审查调度器回放，在本地保存逐例结果和脱敏后的发现。人工可据同一份结果录入处置与实际用时，再重算得分。重算前核对样本版本和标注位置，原始成本和阻断数取自实际运行。
- `scripts/s3-baseline.mjs` 提供 `mine`、`fixture` 和 `grade`。 `scripts/s3-fixture.mjs` 生成两条历史缺陷、两条注入缺陷、两条干净样本及其真实 Git 提交。脚本审查器故意误拦一条干净样本，验证计数。
- `spike/s3/index.js` 和 `package.json` 提供单次 DSH 评测入口 `dsh-review/s3`。`src/app/eval-usage.ts` 汇总 DSH 会话事件，避免把同次请求的中间和终态事件重复计数。提供方缺少用量时保留未知。
- `tests/s3-baseline.test.ts` 增加 8 项测试，覆盖 SZZ 行号回溯、标注确认、命中去重、覆盖与门槛、处置优先级、用量和离线重算。
- 真实模型冒烟后，`src/adapters/dsh-agent-runner.ts` 和 `src/index.ts` 改用 DSH 的 `turn/end` 事件判定完成、故障和模型输出上限。`src/app/scheduler.ts` 在重试已用完会话预算时保留 `review_failed`。`src/app/run-baseline.ts` 也记录失败会话消耗的回合。新增 4 个回归用例。

## 测试结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 191 项通过，0 项失败 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.json` | 通过 |
| `./node_modules/.bin/tsc --noEmit -p tsconfig.pure.json` | 通过 |
| `git diff --check` | 通过 |

## 真实运行

### 注入缺陷与 Git 历史夹具

在仓库根目录运行 `node scripts/s3-baseline.mjs fixture`。Standard 档完成 6/6。费用代码在修复前已移到第三行，SZZ 正确回到引入提交中的第一行。以下是从 JSON 提取的挖掘和计分原始字段。

```jsonl
{"fixesExamined":2,"historical":2,"clean":2,"baseSha":"4168d1bbdeffac640903f9b0126f730203357bee","attributions":[{"headSha":"82796e95c98f3a1d8a8d99a60b22443fa9c42172","hints":[{"path":"quantity.js","line":1}],"fixes":["39dce0810f47c4fc9b7872cdf5ab9d91c0a08e89"]},{"headSha":"5b63a3ff2647ab780c3b88537cd4a9b493bb6995","hints":[{"path":"fee.js","line":1}],"fixes":["45e7e701ddef01d3222ee3e82fee1318684d5ab6"]}]}
{"caseId":"szz-82796e95c98f3a1d","status":"done","hits":1,"hints":1,"falseBlocks":null,"sessions":4,"tokens":80}
{"caseId":"szz-5b63a3ff2647ab78","status":"done","hits":1,"hints":1,"falseBlocks":null,"sessions":4,"tokens":80}
{"caseId":"clean-4a3a146e","status":"done","hits":0,"hints":0,"falseBlocks":0,"sessions":2,"tokens":40}
{"caseId":"clean-3953d8f8","status":"done","hits":0,"hints":0,"falseBlocks":1,"sessions":4,"tokens":80}
{"caseId":"injected-discount","status":"done","hits":1,"hints":1,"falseBlocks":null,"sessions":4,"tokens":80}
{"caseId":"injected-boundary","status":"done","hits":1,"hints":1,"falseBlocks":null,"sessions":4,"tokens":80}
{"summary":{"coverage":{"complete":6,"cases":6},"recall":{"historical":{"cases":2,"hits":2,"hints":2,"rate":1},"injected":{"cases":2,"hits":2,"hints":2,"rate":1}},"clean":{"totalCases":2,"measuredCases":2,"falseBlocks":1,"falseBlocksPerCase":0.5},"dispositions":{"counts":{"valid":0,"false-positive":0,"intended":0,"unimportant":0,"unprocessed":5},"ratios":{"valid":0,"false-positive":0,"intended":0,"unimportant":0,"unprocessed":1},"decisions":0,"coverage":0,"validRate":null},"cost":{"sessions":22,"turns":22,"meanSessions":3.6666666666666665,"p95WallMs":52,"meanTokens":73.33333333333333,"p95HumanReviewMs":null,"tokenCoverage":6,"humanTimeCoverage":0}},"assessment":"fixture"}
```

### 当前项目历史扫描

在 S2 提交 `7cbf630` 上运行 `node scripts/s3-baseline.mjs mine . --limit 400`，检查到 1 条修复候选，得到 0 条可供人工确认的候选。

```json
{
  "fixesExamined": 1,
  "cases": []
}
```

### 真实 DSH 宿主与用量数据

在隔离 profile 启动 DSH `0.2.2-alpha.3`，按下一节的入口加上 `DSH_REVIEW_BASELINE_KIND=fixture` 和 `DSH_REVIEW_BASELINE_DEPTH=quick`。模型为回环地址上的脚本 SSE 提供方。每个请求报告 47 tokens，四次请求应合计 188 tokens。以下为宿主日志和从输出提取的 JSON 字段。

```text
[s3] injected-fee done 1/1 1244ms
[s3] 评测完成
{"format":1,"kind":"fixture","status":"done","hits":1,"sessions":2,"turns":2,"tokens":188,"assessment":"fixture"}
```

离线执行 `node scripts/s3-baseline.mjs grade <本次输出 JSON> <本次清单 JSON>`，保留原始命中和用量。人工处置、拒绝改标和错误指纹由测试覆盖。

```json
{"caseId":"injected-fee","hits":1,"tokens":188,"assessment":"fixture"}
```

### DeepSeek 官方 Flash 冒烟

使用 DSH 隔离 profile 和 OpenAI 兼容接口，Quick 档，只发送本地合成代码。关闭思考，每次输出限 768 tokens，最多允许 8 次上游请求。边界缺陷完成发现和核实，干净样本开始时已用完上游额度，因此缺少干净样本的真实结果。上游返回 8 条成功用量，共 16,795 输入 tokens、1,226 输出 tokens，合计 18,021。按公开的高峰未缓存价格计算约 0.0065 美元，实际费用以账号账单为准。[DeepSeek 定价](https://api-docs.deepseek.com/quick_start/pricing/)

```jsonl
{"caseId":"injected-boundary","status":"done","complete":true,"hits":1,"hints":1,"sessions":2,"tokens":18021,"wallMs":28246,"falseBlocks":null}
```

冒烟发现原先可能把请求失败后的空闲会话记录为正常完成。修复后，用同版本的真实 DSH 宿主分别连回环成功样本与返回 HTTP 401 的故障样本。失败按 Quick 的两会话限制停止，无新的外部开销。原始记录摘录如下。

```jsonl
{"mode":"success","status":"done","complete":true,"hits":1,"sessions":2,"turns":2,"tokens":188}
{"mode":"HTTP 401","status":"failed","complete":false,"hits":0,"sessions":2,"turns":2,"tokens":null}
```

## 没做的和原因

- 团队基线待验收。需确认有代表性的样本仓、修复记录和样本标注，经团队允许的 DSH 模型配置，以及各指标的上线底线。目前的 2/2 命中、0.5 条误阻断/样本和用量数字属于确定性夹具。五条发现均未人工处置，人工处理时间为空。
- 基础 SZZ 依赖旧行证据。只新增代码的修复、复杂重构和无法归因的根提交或合并提交需要人工补充。默认扫描当前分支最近 400 条提交，可用 `--limit` 扩大范围。干净候选也需要人工复查。
- 位置命中采用同文件、目标行前后 10 行以内的一对一匹配。它适合在固定、人工校准的样本上比较配置，真实处置负责纠正位置相近但原因不同的发现。
- S1 的本地三次回放覆盖了上下文、工作树和核实规则。S2 的本地回放覆盖了版本替换、失败重试和人工解除阻断。S1/S2 旧报告有命令替换写成字面文本，这是报告缺口。团队模型检出率、GitCode 机器人推送来源和合并门禁仍需实测，平台部分按 S4–S7 推进。
- 保留本地提交。团队确认前暂缓 `step-S3-done` 标签，S4 仍未开始。

## 发现的问题与需要人决定的事

1. 确认数据范围。选定一个有已知修复的本地仓库，优先使用实际工单的修复 SHA。运行 `node scripts/s3-baseline.mjs mine /path/to/checkout <完整修复 SHA> --limit 400 > candidates.json`。按样本补充 `label: "confirmed"`、`confirmedBy` 和 `confirmation`，以及可选的 `intent.title` 与 `intent.description`。将经确认的历史、干净、注入用例放在同一清单的 `cases` 字段里。注入样本使用 `source: "injected"`，保留原始和注入后的版本及已知缺陷位置。
2. 确认允许使用的模型，使用已能加载本地 dsh-review 的独立 DSH profile。profile 自身已有模型路由，在它的 `cordis.patch.yml` 中增加以下 patch。

   ```yaml
   - insert:
       - id: dsh-review-s3
         name: dsh-review/s3
   ```

   运行时使用实际 profile、清单路径、模型名称和配置版本。下例使用的模型名称字段用于记录版本，实际模型由 DSH profile 选择。

   ```bash
   env -u DSH_REVIEW_CONFIG \
     DSH_REVIEW_BASELINE_MANIFEST="$PWD/team-s3.json" \
     DSH_REVIEW_BASELINE_OUT="$PWD/team-s3-raw.json" \
     DSH_REVIEW_BASELINE_MODEL='<profile 中已批准的模型 ID>' \
     DSH_REVIEW_BASELINE_REVISION=1 \
     dsh --profile review-baseline --host 127.0.0.1 --port 40881 --no-open
   ```

   宿主输出 `[s3] 评测完成` 后可退出。人工在清单按用例记录 `humanReviewMs` 和 `observedFeedback`。每条处置包含原始结果里的 `fingerprint`、审核人 `reviewedBy` 和 `verdict`（`valid`、`false-positive`、`intended` 或 `unimportant`）。用下列命令重算同一次运行。

   ```bash
   node scripts/s3-baseline.mjs grade team-s3-raw.json team-s3.json > team-s3-scored.json
   ```

3. 团队在采用新配置前约定各项底线。清单的 `thresholds` 支持历史与注入命中率下限（`minHistoricalRecall`、`minInjectedRecall`）、干净集误拦上限（`maxFalseBlocksPerCleanCase`）、人工处置数量、覆盖率和成立率下限（`minHumanDecisions`、`minDispositionCoverage`、`minValidDispositionRate`），以及会话、token、评审延迟和人工处理时间上限（`maxMeanSessions`、`maxMeanTokens`、`maxP95WallMs`、`maxP95HumanReviewMs`）。比率用 0 至 1，时间用毫秒。用同一个版本的样本比较配置，逐项验收。
