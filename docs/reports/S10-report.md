# S10 提交前自审 · 续建第 8 轮

**结论。** 人和导师版 SuperAgent Worker 现在都能请独立 DR 审查已提交、尚未推送的代码。真实 DSH 和 DeepSeek Flash 找到了注入的边界错误。Worker 的工具接入另用真实运行时和固定模型替身验证。W1 的候选实现已通过本轮验收，原计划的 S7 依赖仍随 S6、S5 等待整步签收。

## 作者会经历什么

作者在本地功能分支提交改动，调用自审。CLI 打包当前分支的已提交历史，DR 在自己的目录核对基线和提交，再用只读副本审查。回执包含版本、是否部分完成、已核实发现的位置与原因。仅原调用身份可以重读回执。作者可以修、说明取舍或继续开 PR。正式评审在 PR 建立后重新检查当时的版本与需求。

**必要。** 工作目录里可能还有别的任务或暂存修改，因此接口只收独立 Git bundle，并校验包内唯一分支、精确提交、祖先关系和对象完整性。重复请求用 SQLite 事务合并，同一仓库、同一 head 最多受理一次。分支额度在所有授权调用方之间共享。前者避免重复启动模型，后者限制自动修复循环。核心位置为 `src/adapters/preflight-bundle.ts:10`、`src/app/preflight.ts:73` 和 `src/app/preflight.ts:136`。

**权衡。** 导师版继续用原来的 Worker 工具名。选择外部 CLI 后，这次预审交给 DR，限次或故障会如实返回。收益是人和 SA 共用一套规则，代价是双方要安装兼容版本并配置独立凭据。完整历史包以零远端依赖换取传输开销，包超过 32 MiB 时会被拒绝。此入口只读取提交内容与基线规则。工单确认的验收条件、旧 PR 决策和正式合并权仍分别在 S7 和 S5 的范围内。

**偏好。** 本轮交付可选接入补丁。团队可以在试用后决定是否设成 Worker 默认项。这个选择不要求确定两套插件的导航层级，也不要求更换现有 PR 发布方。

## 真实模型与代码

在隔离 DSH 0.2.2-alpha.3 profile 安装 S10 候选包，配置官方 `deepseek-flash`，仓库无远端，主动轮询目标为空。合成仓库的基线规定订单金额恰好等于门槛时包邮，本地提交把 `>=` 改成 `>`。提交后用另一段未提交文字覆盖同一文件，然后从已安装 CLI 连续提交两次。

以下为首次回执的实测字段摘录。位置精确到缺陷行。第二次返回同一编号。两个会话共发出 6 次模型请求，服务返回的累计输入为 13,944 tokens，输出为 1,077 tokens。这是该样例两次调用合计的模型用量。

```json
{
  "id": "1d78c3ca-3e74-4e9e-a321-adc1868671ab",
  "base": "1189fc6b4ab38d38a40f93fd6121db72c2b4e677",
  "head": "fb513adfa587e636c4a62e3856f576db32ae47c3",
  "state": "completed",
  "advisory": true,
  "sessions": 2,
  "partial": false,
  "findings": [{
    "status": "shown",
    "severity": "important",
    "title": "边界回归：恰好等于包邮门槛的订单不再免运费",
    "location": {"path": "billing.js", "startLine": 2, "endLine": 2}
  }]
}
```

实测附加字段为 `"repeatSame":true,"remote":"","dirtyPreserved":true`。模型样本只有一个，不能据此估算团队仓库的漏报率或平均成本。最终安装包另在干净目录安装，并由导师版 Worker 用已安装的 CLI 重跑跨服务用例。

## 可重复的回归

首个 W1 用例在尚无 PreflightService 时失败。接通后，专项用例使用真实 Git、HTTP、SQLite、CLI 子进程及固定模型替身。测试保留作者暂存区原始索引、已暂存与未暂存差异、未跟踪文件、refs、工作树和远端列表，结束时逐项比较。对平台端口的任一访问都会令检查失败，正式运行表同时核对为空。

```json
{"case":"S10-W1","unpublished":true,"distinctHeads":3,"modelSessions":6,"sameReceipt":true,"formalRuns":0,"platformCalls":0}
```

| 情形 | 回放结果 |
|---|---|
| 并发提交同一版本，一小时内连续提交不同版本 | 两个并发调用得到同一回执。每个实际受理的 head 只启动一组会话。第三个不同 head 返回 429，满一小时可受理。 |
| 旁人持自己的有效凭据或直接发送本地路径、残缺包、错分支、错 SHA | 旁人无法读取回执。无效输入在占用分支额度之前被拒绝。 |
| 模型执行失败、预算不足、宿主重启、处理中断 | 失败回执重启后仍可读，重复请求不重跑。预算不足标为部分完成。模拟前一进程遗留回执，满 12 分钟标为中断，过期只读目录可清理。 |
| 敏感内容 | 已扣下的发现只交付编号和状态。用合成敏感字段检查回执未包含正文。 |
| 导师版 Worker | 在应用两份 S7 补丁的 0.1.43 快照上验证。测试以工具调用驱动真实工单运行时，得到正确版本、重复回执和限次结果。启用 DR 的用例关闭了内置 reviewer，并核对内置模型调用数为零。该文件全部 9 项通过。工具由测试调用，尚未验证真实 Worker 模型会在无人提示的每个工单主动选用它。原版 SA 未执行本轮工具补丁。 |

DR 全量 233 项通过，0 失败，0 跳过。两份 DR 类型检查及导师版快照的类型检查均通过。重放操作如下，最后一行用于在 Xshell 查询该轮本地提交号。

```bash
cd /mnt/data/zhaochi/dsh-review
node --test tests/s10-preflight.test.ts
npm test
node_modules/.bin/tsc -p tsconfig.json
node_modules/.bin/tsc -p tsconfig.pure.json
# 参数是已应用补丁并装好开发依赖的 SuperAgent 源码副本
node --experimental-transform-types scripts/s10-worker-smoke.mjs /path/to/patched-superagent
git log -1 --oneline --grep='S10:'
```

复测真实模型时，可在已配置 Flash 和已授权的测试仓中提交上述单行改动，保留同一文件未提交的修改，按操作指南中的 CLI 命令连续自审两次，比较回执、代码行与作者目录。安装包为 `/mnt/data/zhaochi/dsh-review-0.1.0-s10.0.tgz`，SHA-256 为 `ff38d46c37eaca3eb2b382a69ffd782a2466eda8baf6b5a7246a4cdfa61a444a`。本轮只在本地提交。操作指南见 [推送前自审](../s10-preflight.md)。

**下一步。** 按续建第 9 轮补 S5 平台验收，在授权的测试目标分支上检查普通合并入口能否拒绝过期、失败或失联的结论，以及接受当前有效的结论。S10 自审回执不作为该验收的放行依据。
