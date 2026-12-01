# S8 通用评审入口 · 续建第 6 轮

**结论。** 已验证从安装包启动终端和 MCP 客户端，真实 Codex 可以提交评审并读回带编号的发现。真实 DSH 在独立 profile 加载了同一个安装包。两项验收分别执行。S6 仍受 S5 平台合并约束的验收影响，本轮按续建计划交付 S8 候选版本，保留正式完成标签待签收。

**约束与取舍。** Scheduler 负责创建、复用和推进运行。CLI 与 MCP 均向同一服务发请求，代码平台只由宿主访问。因此两个调用者能根据同一提交核对同一份证据，客户端需要一个在线的本机评审服务。发起评审可能消耗模型预算，也可能按宿主策略发评论，因此启动权限按仓单独授予。启用流程、接口和错误说明见 [使用指南](../s8-client.md)。

**安装与诊断。** 从源码产出 npm 安装包，编译后交给 DSH 加载。把包分别装进空客户端目录和新建的 DSH profile，仅安装生产依赖。宿主实际输出的诊断字段摘录如下。DB 版本从已打开的 SQLite 读取。启动时没有对该 profile 的代码平台发请求，所以可达性为 null。带目标参数的诊断另已在隔离平台适配器上检查实际读取权限。

```json
{"apiVersion":1,"node":"v25.9.0","dshVersion":"0.2.2-alpha.3","platform":"gitcode","dbVersion":2,"configSource":"DSH_REVIEW_CONFIG","startEnabled":true,"findingsEnabled":true,"platformReachable":null}
```

**注入缺陷验收。** 在临时 Git 仓将阈值判断由大于等于改成大于。真实 Git、SQLite、Scheduler、HTTP 与 Codex CLI 0.172.0 的 MCP 客户端参与。平台与评审执行器使用可重复的替身，由执行器提交预设的边界缺陷。没有付费推理、远程 PR 写入或合并。Codex 发起运行后使用返回的 head 读取结果；同一安装包的终端命令独立查询，并逐字段比较整个响应。输出如下。

```json
{"runId":"run-49c93570-8871-4ecd-ab5f-a35aedbe8bf5","head":"14f23de24883083890c33fa681e077e24d0ec31e","finding":"run-49c93570-8871-4ecd-ab5f-a35aedbe8bf5:f-6d9a4314f8e88dd6398ba2249377fc5ec06caf50","status":"blocking","cliMatchesMcp":true}
```

**失败与修复。** S8 用例最初在注入替代执行器时失败，旧的装配代码固定构造 DSH 会话执行器；修复后用例运行到下一处失败，找不到 CLI 可执行文件。补齐入口后，错误仓库、错误凭据及旧 head 分别返回 403、401、409。同一开放 PR 的相同版本重复提交会复用运行。配置诊断最初把 repos 的数组误报为宿主能力缺失；现在先报配置字段，配置正确时再检查宿主的会话和工作区能力。全量 225 项通过，0 项失败，0 项跳过，两份 TypeScript 检查退出码均为 0。Codex 在临时配置目录下输出 helper 路径提示，本机未安装的 bubblewrap 使用了 Codex 自带版本，工具调用正常结束。

**重放。** 在仓库根目录运行以下命令。Codex 工具调用通过 app-server 直接发起，因此这项测试无需配置模型密钥或启动模型回合。宿主加载检查可按使用指南把同一 tgz 安装进 DSH profile 的目录，启用其 bundle 并在启动后执行 doctor。

```bash
npm ci
npm test
node_modules/.bin/tsc -p tsconfig.json
node_modules/.bin/tsc -p tsconfig.pure.json
s8_dir=$(mktemp -d)
npm pack --pack-destination "$s8_dir"
npm install --omit=dev --prefix "$s8_dir/client" "$s8_dir/dsh-review-0.1.0-s8.0.tgz"
python3 scripts/s8-codex-smoke.py "$s8_dir/client/node_modules/.bin/dsh-review"
git log -1 --oneline --grep='S8:'
```

本机交付的包为 `/mnt/data/zhaochi/dsh-review-0.1.0-s8.0.tgz`，SHA-256 为 `2cf409c7f96a794c38ca17c0f2268766a60943d19a862f4f3ced684e867a6103`。本轮未验收团队长期部署、模型质量或平台强制阻断。

**下一步。** S9 在面板修改评审配置，发起新运行，核对实际使用的版本；回滚后再审，核对版本与结果可追溯。
