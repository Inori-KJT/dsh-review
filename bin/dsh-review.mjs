#!/usr/bin/env node
import { parseArgs } from 'node:util'
import pkg from '../package.json' with { type: 'json' }
import { callTool, doctor } from './client.mjs'

const usage = `dsh-review --version
dsh-review doctor [--repo OWNER/REPO --pr NUMBER]
dsh-review review [--once] --repo OWNER/REPO --pr NUMBER
dsh-review findings --repo OWNER/REPO --pr NUMBER --head FULL_SHA [--json]
dsh-review mcp`

async function main([command, ...args]) {
  if (!command || command === '--help') return console.log(usage)
  if (command === '--version' && !args.length) return console.log(pkg.version)
  if (command === 'mcp' && !args.length) return (await import('./mcp.mjs')).serve(pkg.version)
  if (!['doctor', 'review', 'findings'].includes(command)) throw new Error(usage)
  const options = { repo: { type: 'string' }, pr: { type: 'string' }, json: { type: 'boolean' } }
  if (command === 'review') options.once = { type: 'boolean' }
  if (command === 'findings') options.head = { type: 'string' }
  const { values } = parseArgs({ args, options })
  let target
  if (command !== 'doctor' || values.repo !== undefined || values.pr !== undefined) {
    if (!values.repo?.trim() || !/^[1-9][0-9]*$/.test(values.pr ?? '') || !Number.isSafeInteger(Number(values.pr))) {
      throw new Error('Expected --repo OWNER/REPO and --pr NUMBER')
    }
    target = { repo: values.repo, pr: Number(values.pr) }
  }
  let result
  if (command === 'doctor') result = await doctor(target)
  else if (command === 'review') result = await callTool('start_review', target)
  else result = await callTool('read_findings', { ...target, head: values.head })
  console.log(JSON.stringify(result))
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
