const repoName = String.raw`[A-Za-z0-9-]+/(?!(?:\.{1,2})(?:/|$))[A-Za-z0-9_.-]+`
const fullRepoName = new RegExp('^' + repoName + '$')
const repoRead = new RegExp('^/repos/' + repoName +
  '(?:/issues/[1-9]\\d*(?:/comments|/timeline)?|/pulls/[1-9]\\d*(?:/comments|/reviews)?|/(?:issues|pulls)/comments/[1-9]\\d*)?$')
const threadPath = /^\/notifications\/threads\/[1-9]\d*$/
const conditionalHeaders = new Set(['if-none-match', 'if-modified-since'])

export function isGithubRepo(name) {
  return typeof name === 'string' && fullRepoName.test(name)
}

function failure(code) {
  return Object.assign(new Error(code), { code })
}

function permitted(method, endpoint) {
  if (typeof endpoint !== 'string' || /[\s\p{Cc}#{}\\]/u.test(endpoint)) return false
  const path = endpoint.split('?', 1)[0]
  if (method === 'GET') {
    return endpoint === '/user' || path === '/notifications' || threadPath.test(path) || repoRead.test(path)
  }
  return (method === 'PATCH' || method === 'DELETE') && threadPath.test(endpoint)
}

function decode({ exit, stdout }) {
  const lines = (stdout ?? '').split(/\r?\n/)
  const status = Number(/^HTTP\/\d+(?:\.\d+)? ([2-5]\d\d)(?:[ \t].*)?$/.exec(lines[0])?.[1])
  if (!status || (exit !== 0 && (exit !== 1 || status < 300))) throw failure('gh_failed')
  const headers = Object.create(null)
  let index = 1
  for (; index < lines.length && lines[index] !== ''; index++) {
    const field = /^([\w-]+):[ \t]*(.*)$/.exec(lines[index])
    if (!field) throw failure('invalid_response')
    const key = field[1].toLowerCase()
    const value = field[2].trim()
    headers[key] = key in headers ? headers[key] + ', ' + value : value
  }
  if (status >= 300 || status === 204 || status === 205) return { status, headers, data: null }
  try {
    return { status, headers, data: JSON.parse(lines.slice(index + 1).join('\n')) }
  } catch {
    throw failure('invalid_json')
  }
}

function githubId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value
  throw failure('invalid_response')
}

export function isRateLimited(status, headers) {
  return status === 429 || (status === 403 &&
    (headers['x-ratelimit-remaining'] === '0' || Boolean(headers['retry-after'])))
}

export function seconds(value) {
  const number = /^\d+$/.test(value ?? '') ? Number(value) : 0
  return Number.isSafeInteger(number * 1000) ? number * 1000 : 0
}

export function responseDelay(headers, now, rateLimited) {
  const retry = headers['retry-after']
  const retryAt = retry && !/^\d+$/.test(retry) ? Date.parse(retry) : 0
  const resetAt = rateLimited ? seconds(headers['x-ratelimit-reset']) : 0
  return Math.max(seconds(retry), (retryAt || 0) - now, resetAt - now)
}

export function githubRetryAt(db) {
  return db.prepare('SELECT github_retry_at FROM scan').get()?.github_retry_at ?? 0
}

export function rememberGithubWait(db, now, headers, rateLimited) {
  const delay = Math.max(rateLimited ? 60_000 : 0, responseDelay(headers, now, rateLimited))
  if (delay > 0) db.prepare('UPDATE scan SET github_retry_at=max(github_retry_at, ?)').run(now + delay)
  return delay
}

export function github(platform) {
  async function request(method, endpoint, headers = {}, signal) {
    if (!permitted(method, endpoint) || !headers || typeof headers !== 'object' || Array.isArray(headers)) {
      throw failure('invalid_request')
    }
    const args = ['api', endpoint, '--hostname', 'github.com', '--method', method, '--include']
    for (const [key, value] of Object.entries(headers)) {
      if (method !== 'GET' || !conditionalHeaders.has(key.toLowerCase()) ||
          typeof value !== 'string' || !value || /\p{Cc}/u.test(value)) {
        throw failure('invalid_request')
      }
      args.push('-H', key + ': ' + value)
    }
    return decode(await platform.run('gh', args, signal))
  }

  async function account(signal) {
    const { status, headers, data } = await request('GET', '/user', {}, signal)
    if (isRateLimited(status, headers)) {
      const timing = Object.fromEntries(Object.entries(headers)
        .filter(([name]) => name === 'retry-after' || name === 'x-ratelimit-reset'))
      throw Object.assign(failure('rate_limited'), { headers: timing })
    }
    if (status !== 200) throw failure('account_unavailable')
    return githubId(data?.id)
  }

  async function repo(fullName, signal) {
    if (!isGithubRepo(fullName)) throw failure('invalid_request')
    const response = await request('GET', '/repos/' + fullName, {}, signal)
    if (response.status !== 200) throw failure('repo_unavailable')
    const canonical = response.data?.full_name
    if (!isGithubRepo(canonical)) throw failure('invalid_response')
    return { id: githubId(response.data.id), full_name: canonical }
  }

  return { request, account, repo }
}
