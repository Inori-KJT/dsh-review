# S0 环境与保护报告

## 做了什么

- `docs/reports/S0-env.md` 记录操作系统、工具链、网络、凭据可用性、DSH、磁盘和进程生命周期的证据。
- `package.json` 将 `npm test` 改为发现全部 `tests/**/*.test.ts`。`package-lock.json` 锁定已有开发依赖，使 `npm ci` 可重复运行。
- `src/adapters/guarded-forge.ts` 新增 `GuardedForge` 和 `WriteNotAllowed`。只读方法透传。三种写操作必须同时满足仓库在白名单中和发布模式允许写入。
- `src/app/cli.ts` 统一将真实或注入的平台客户端包装起来。返回给 CLI、插件和 HTTP 的共享实例使用 `record` 模式。
- `src/app/scheduler.ts` 使用持久化运行记录里的发布模式，为各次运行独立绑定包装器。
- `src/index.ts` 接收并校验 `writableRepos`，配置缺省时为空。`src/core/ports.ts` 更新平台写方法的权限约定。
- `tests/guarded-forge.test.ts` 新增六项测试，覆盖默认拒绝、模式限制、三种写操作的参数转发、五种读取、CLI 装配和源码构造边界。
- 从 `6bc4b1846837b4c3c712f2b6212344876c8bd10a` 创建 `v0-baseline` 和 `rework`，用 `--ff-only` 纳入 `design-v2`。S0 提交和 `step-S0-done` 保留在本地。

## 测试结果

| 命令 | 结果 |
| --- | --- |
| `npm install --package-lock-only --ignore-scripts` | 成功。基线无 lockfile，第一次 `npm ci` 返回 `EUSAGE`，所以先生成锁文件。 |
| `npm ci` | 退出码 0，安装 3 个包，报告 0 个已知漏洞。 |
| `npm test` | 覆盖 10 个测试文件，162 项通过、0 项失败。 |
| `npx tsc --noEmit -p tsconfig.json` | 退出码 0，无输出。 |
| `npx tsc --noEmit -p tsconfig.pure.json` | 退出码 0，无输出。 |
| `git diff --check` | 退出码 0，无输出。 |

另外在 `v0-baseline` 的临时副本运行全部 9 个原有测试文件，156 项通过、0 项失败，无历史失败需要留给后续步骤。

```text
ℹ tests 162
ℹ suites 0
ℹ pass 162
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1187.372156
```

## 真实运行

用仓库的真实基线 SHA，模拟一次发现触发的状态写入。底层接 `FakeForge` 捕获请求。真实仓库身份未在白名单中，专用测试身份分别在 `record` 和 `comment` 模式下尝试。所有请求都在本地。

```sh
S0_REVIEW_HEAD="$(git rev-parse 'v0-baseline^{commit}')" node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { GuardedForge, WriteNotAllowed } from './src/adapters/guarded-forge.ts'
import { FakeForge } from './src/adapters/fakes.ts'

const head = process.env.S0_REVIEW_HEAD
const repo = 'Inori-KJT/dsh-review'
const testRepo = 'local-fixture/dsh-review-test'
const adapter = new FakeForge()
const guard = new GuardedForge(adapter, [testRepo])
console.log(JSON.stringify({ head, writableRepos: [testRepo], transport: 'FakeForge' }))

async function attempt(forge, target) {
  try {
    await forge.setStatus(target, head, 'failed', 'S0 模拟发现')
    console.log(`setStatus ${target}: forwarded`)
  } catch (error) {
    assert.ok(error instanceof WriteNotAllowed)
    console.log(`${error.name}: ${error.message}`)
  }
}

await attempt(guard.forRun('comment'), repo)
await attempt(guard, testRepo)
assert.equal(adapter.writes.length, 0)
await attempt(guard.forRun('comment'), testRepo)
assert.equal(adapter.writes.length, 1)
console.log(JSON.stringify({ writes: adapter.writes }))
JS
```

原始输出

```text
{"head":"6bc4b1846837b4c3c712f2b6212344876c8bd10a","writableRepos":["local-fixture/dsh-review-test"],"transport":"FakeForge"}
WriteNotAllowed: 拒绝写入 "Inori-KJT/dsh-review"：仓库不在可写白名单中
WriteNotAllowed: 拒绝写入 "local-fixture/dsh-review-test"：发布模式 "record" 未授权写入
setStatus local-fixture/dsh-review-test: forwarded
{"writes":[{"kind":"setStatus","detail":{"sha":"6bc4b1846837b4c3c712f2b6212344876c8bd10a","state":"failed"}}]}
```

## 没做的和原因

- 未推送 `rework`、`v0-baseline` 或 `step-S0-done`。当前环境没有 `GITHUB_TOKEN`，S0 在这种情况下只执行本地操作。未配置凭据助手。
- 平台发布功能保持在现有阶段，GitCode 的写方法仍由只读适配器拒绝。本步只增加白名单边界，未触发真实平台写入。
- `main` 未改动，远端分支保护由仓库管理员配置。未安装 DSH，未开始 S1。

## 发现的问题与需要人决定的事

- 要满足远端验收，需要运行环境提供 `GITHUB_TOKEN`，用于推送本地 `rework` 和两个标签。GitHub 匿名读取已验证，认证推送尚未验证。
- 当前环境无法直接运行 DSH。后续要求真实会话的步骤需要在已配置的 DSH 环境验证。
