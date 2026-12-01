// From the repository root. Set PLAYWRIGHT_MODULE to a local Playwright module if installed outside the project.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const browser = await chromium.launch({ args: ['--no-sandbox'] })
const fixture = spawn(process.execPath, ['tests/fixtures/s8-service.mjs', '--panel'], { stdio: ['pipe','pipe','inherit'] })
const stopped = once(fixture, 'exit')
try {
  const [line] = await Promise.race([once(createInterface({ input: fixture.stdout }), 'line'),
    stopped.then(() => { throw Error('fixture exited before ready') })])
  const { origin, repo, pr } = JSON.parse(line)
  const page = await browser.newPage({ httpCredentials: { origin, username: 'operator', password: 'fixture-operator' } })
  const workspace = origin + '/review/ui'
  await page.goto(workspace)
  const create = page.locator('form[action="/review/api/runs-form"]')
  await create.getByLabel('仓库').fill(repo)
  await create.getByLabel('PR').fill(String(pr))
  await create.getByRole('button', { name: '发起' }).click()
  // The UI does not auto-reload an operator's in-progress form.
  await page.waitForFunction(async () => {
    const id = new URL(location.href).searchParams.get('id')
    if (!id) return false
    return (await (await fetch('/review/api/runs/' + encodeURIComponent(id))).json()).run.status === 'done'
  })
  await page.reload()
  const held = page.locator('article').filter({ has: page.getByRole('heading', { name: /修改了评审规则/ }) })
  const input = held.getByLabel('理由')
  await input.fill('边界已核对，接受规则变更')
  await page.waitForTimeout(5250)
  assert.equal(await input.inputValue(), '边界已核对，接受规则变更')
  await held.getByLabel('裁决', { exact:true }).selectOption('intended')
  await held.getByRole('button', { name: '记录裁决' }).click()
  await held.getByText('边界已核对，接受规则变更', { exact:false }).first().waitFor()
  const current = page.url().split('#')[0]
  await page.getByRole('link', { name:'配置与历史' }).click()
  const update = page.locator('form').filter({ has: page.getByRole('button', { name: '批准并应用' }) })
  await update.getByLabel('默认档位').selectOption('quick')
  await update.getByLabel('变更理由').fill('核对快速档运行')
  await update.getByRole('button').click()
  await page.getByText(/当前 v2 · 快速/).waitFor()
  await page.goto(current)
  await page.getByRole('button',{name:'人工重新评审'}).click()
  const runId = new URL(page.url()).searchParams.get('id')
  const run = async id => (await (await page.request.get(origin + '/review/api/runs/' + id)).json()).run
  assert.equal((await run(runId)).depth, 'quick')
  await page.getByRole('link',{name:'配置与历史'}).click()
  const restore = page.locator('form').filter({has:page.getByRole('button',{name:'恢复 v1 的参数'})})
  await restore.getByLabel('变更理由').fill('恢复标准档复核')
  await restore.getByRole('button').click()
  await page.getByText(/当前 v3 · 标准/).waitFor()
  await page.goto(current)
  await page.getByRole('link',{name:'查看替换本次运行的记录'}).click()
  await page.getByRole('button',{name:'人工重新评审'}).click()
  const restored = await run(new URL(page.url()).searchParams.get('id'))
  assert.equal(restored.configRevision, 3)
  assert.equal(restored.depth, 'standard')
  await page.setViewportSize({width:390,height:844})
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  console.log(JSON.stringify({heldDecision:'intended', draftSurvivedRefreshInterval:true,
    quickRevision:2, rollbackRevision:restored.configRevision, finalDepth:restored.depth, mobileWidth:390}))
} finally {
  await browser.close()
  fixture.stdin.end()
  await stopped
}
