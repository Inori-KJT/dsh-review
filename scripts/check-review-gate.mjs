const [origin, repo, prText, base, head] = process.argv.slice(2)
const token = process.env.DSH_REVIEW_GATE_TOKEN
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const pr = Number(prText)
const denials = new Set([
  'missing', 'needs_human', 'needs_fix', 'review_failed',
  'requirements_missing', 'requirements_changed', 'requirements_unreviewed',
])

try {
  if (process.argv.length !== 7 || !/^([^/]+)\/([^/]+)$/.test(repo ?? '') ||
      !/^[1-9]\d*$/.test(prText ?? '') || !Number.isSafeInteger(pr) ||
      !commit.test(base ?? '') || !commit.test(head ?? '')) {
    throw new Error('用法：node scripts/check-review-gate.mjs <服务地址> <owner/repo> <PR 编号> <base SHA> <head SHA>')
  }
  if (!token || /[\s,]/.test(token)) throw new Error('需要配置 DSH_REVIEW_GATE_TOKEN')
  const service = new URL(origin)
  const localHttp = service.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(service.hostname)
  if ((!localHttp && service.protocol !== 'https:') || service.username || service.password ||
      service.pathname !== '/' || service.search || service.hash) {
    throw new Error('服务地址须为 HTTPS 或本机 HTTP 的 origin')
  }
  const url = new URL('/review/api/gate', service)
  url.search = new URLSearchParams({ repo, pr: prText, base, head }).toString()
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error('无法实时读取评审结论') })
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new Error(`评审服务拒绝放行（HTTP ${response.status}）`)
  }
  const result = await response.json().catch(() => { throw new Error('评审服务返回无效响应') })
  if (result?.repo !== repo || result.pr !== pr || result.base !== base || result.head !== head) {
    throw new Error('评审结论对应的仓库或代码版本不符')
  }
  if (result.allowed !== true || result.conclusion !== 'pass') {
    const reason = denials.has(result.reason) ? result.reason : result.conclusion
    throw new Error(denials.has(reason) ? `评审未通过（${reason}）` : '评审服务未明确放行')
  }
  process.stdout.write('当前版本评审通过\n')
} catch (error) {
  const message = error instanceof TypeError ? '服务地址或响应无效' : error.message
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
}
