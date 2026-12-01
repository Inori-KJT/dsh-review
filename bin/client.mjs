// Both clients target the running service. The service owns review state and platform privileges.
export const tools = [
  { name: 'start_review', description: 'Start or reuse the review of an open PR. Use the returned head to read findings.' },
  { name: 'read_findings', description: 'Read findings for an exact PR head. A pending review has no final result yet.' },
].map(tool => {
  const properties = { repo: { type: 'string', minLength: 1 }, pr: { type: 'integer', minimum: 1 } }
  if (tool.name === 'read_findings') properties.head = { type: 'string', pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }
  return { ...tool, inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } }
})

function origin() {
  let url
  try { url = new URL(process.env.DSH_REVIEW_URL ?? 'http://127.0.0.1:3087') } catch {}
  if (!url || url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('DSH_REVIEW_URL must be a loopback HTTP origin')
  }
  return url.origin
}

export async function request(path, { method = 'GET', params, credential, body } = {}) {
  const url = new URL('/review/api/' + path, origin())
  const headers = { accept: 'application/json' }
  if (body) headers['content-type'] = 'application/x-git-bundle'
  if (params) url.search = new URLSearchParams(params)
  if (credential) {
    const token = process.env[credential]
    if (!token || /[\s,]/.test(token)) throw new Error('Missing or invalid ' + credential)
    headers.authorization = 'Bearer ' + token
  }
  let response
  try {
    response = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(body ? 120000 : 30000) })
  } catch { throw new Error('Review service unreachable at ' + url.origin + ' or request timed out') }
  let data
  try { data = await response.json() } catch { throw new Error('Expected dsh-review JSON at ' + url.origin) }
  if (!response.ok) {
    const reason = /^[a-z_]+$/.test(data?.error) ? data.error : 'review_request_failed'
    const error = new Error('HTTP ' + response.status + ' ' + reason + (credential ? ' (' + credential + ')' : ''))
    error.status = response.status
    error.code = reason
    const retry = response.headers.get('retry-after')
    if (retry && /^\d+$/.test(retry)) error.retryAfter = Number(retry)
    throw error
  }
  if (!data || typeof data !== 'object') throw new Error('Invalid review service response')
  return data
}

export async function callTool(name, args) {
  const tool = tools.find(item => item.name === name)
  if (!tool || !args || typeof args.repo !== 'string' || !args.repo.trim() ||
      !Number.isSafeInteger(args.pr) || args.pr <= 0 || Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) {
    throw new Error('Expected a repository and positive integer PR number')
  }
  if (name === 'start_review') {
    const result = await request('start', { method: 'POST', params: args, credential: 'DSH_REVIEW_START_TOKEN' })
    if (result.repo !== args.repo || result.pr !== args.pr || !result.runId || !result.head) throw new Error('Invalid review receipt')
    return result
  }
  if (typeof args.head !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(args.head)) throw new Error('Expected a full lowercase commit hash for head')
  const result = await request('findings', { params: args, credential: 'DSH_REVIEW_FINDINGS_TOKEN' })
  if (result.state !== 'pending' && (result.repo !== args.repo || result.pr !== args.pr ||
      result.head !== args.head || !result.runId || !Array.isArray(result.findings))) throw new Error('Invalid findings receipt')
  return result
}

export async function doctor(target) {
  const info = await request('doctor').catch(error => {
    if (/^HTTP (401|404) /.test(error.message)) throw new Error('Incompatible review service: S8 API v1 required')
    throw error
  })
  if (info.service !== 'dsh-review' || info.apiVersion !== 1) throw new Error('Incompatible review service: S8 API v1 required')
  const result = { ...info, origin: origin(), clientNode: process.version, platformReachable: null,
    startCredentialPresent: Boolean(process.env.DSH_REVIEW_START_TOKEN), findingsCredentialPresent: Boolean(process.env.DSH_REVIEW_FINDINGS_TOKEN) }
  if (target) {
    const version = await request('start', { params: target, credential: 'DSH_REVIEW_START_TOKEN' })
    await callTool('read_findings', { ...target, head: version.head }).catch(error => {
      // The access check succeeded even when this particular version cannot yet be delivered.
      if (!/^HTTP 409 (review_not_ready|stale_review|stale_requirements)\b/.test(error.message)) throw error
    })
    result.platformReachable = true
    result.head = version.head
  }
  return result
}
