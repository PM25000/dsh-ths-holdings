import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MCP_ORIGIN, MCP_URL, McpError, record } from './mcp-transport.ts'
import type { ConnectionView } from './types.ts'

export interface McpTokens {
  clientId: string
  accessToken: string
  refreshToken?: string
  expiresAt?: number
}

type LoginView = { state: 'idle' | 'authorizing' | 'connected' | 'failed'; url?: string; error?: string }
type StoredTokens = McpTokens & { enabled?: boolean }
type LoginAttempt = { abort: AbortController; server?: Server }

async function oauth(path: string, body: URLSearchParams | string, signal: AbortSignal) {
  const response = await fetch(`${MCP_ORIGIN}/oauth2/${path}`, {
    method: 'POST', redirect: 'error', signal, body,
    headers: { 'Content-Type': typeof body === 'string' ? 'application/json' : 'application/x-www-form-urlencoded' },
  })
  if (!response.ok) {
    if (path === 'token' && response.status === 400) {
      const error = await response.json().catch(() => null) as { error?: string } | null
      if (error?.error === 'invalid_grant' || error?.error === 'invalid_client') throw new McpError(401)
    } else void response.body?.cancel().catch(() => {})
    throw new McpError(response.status)
  }
  return record(await response.json())
}

async function exchange(clientId: string, fields: Record<string, string>, signal: AbortSignal, previous?: McpTokens): Promise<McpTokens> {
  const result = await oauth('token', new URLSearchParams({ ...fields, client_id: clientId, resource: MCP_URL }), signal)
  if (typeof result.access_token !== 'string' || !result.access_token) throw new Error('同花顺未签发访问令牌')
  if (typeof result.scope === 'string' && !result.scope.split(/\s+/).includes('tools.read')) throw new Error('同花顺未授予只读查询权限')
  const duration = Number(result.expires_in)
  return {
    clientId, accessToken: result.access_token,
    refreshToken: typeof result.refresh_token === 'string' ? result.refresh_token : previous?.refreshToken,
    expiresAt: Number.isFinite(duration) && duration > 0 ? Date.now() + duration * 1000 : undefined,
  }
}

export class McpAuth {
  private login?: LoginAttempt
  private view: LoginView = { state: 'idle' }
  private refresh?: Promise<McpTokens>
  private writeQueue = Promise.resolve()

  constructor(
    private readonly read: (signal?: AbortSignal) => Promise<string | undefined>,
    private readonly save: (value: string) => Promise<void>,
    private readonly changed: () => void,
    private readonly clear?: () => Promise<void>,
  ) {}

  private async savedTokens(signal?: AbortSignal): Promise<StoredTokens | undefined> {
    const content = await this.read(signal)
    if (!content) return undefined
    const current = record(JSON.parse(content))
    return typeof current.accessToken === 'string' && current.accessToken && typeof current.clientId === 'string' && current.clientId
      ? current as unknown as StoredTokens : undefined
  }

  async tokens(signal?: AbortSignal): Promise<McpTokens | undefined> {
    const saved = await this.savedTokens(signal)
    return saved?.enabled === false ? undefined : saved
  }

  async connection(signal: AbortSignal): Promise<ConnectionView> {
    const saved = await this.savedTokens(signal)
    return { source: saved && saved.enabled !== false ? 'mcp' : 'cookie', mcp_saved: saved !== undefined }
  }

  private update(action: () => Promise<void>): Promise<void> {
    const write = this.writeQueue.then(action)
    this.writeQueue = write.catch(() => {})
    return write
  }

  async use<T>(current: McpTokens, signal: AbortSignal, action: (accessToken: string) => Promise<T>): Promise<T> {
    if (current.refreshToken && current.expiresAt !== undefined && current.expiresAt <= Date.now() + 30_000) {
      return action((await this.renew(current)).accessToken)
    }
    try { return await action(current.accessToken) }
    catch (error) {
      if (!(error instanceof McpError) || error.status !== 401 || !current.refreshToken) throw error
      signal.throwIfAborted()
      return action((await this.renew(current)).accessToken)
    }
  }

  private renew(current: McpTokens): Promise<McpTokens> {
    this.refresh ??= (async () => {
      const signal = AbortSignal.timeout(12_000)
      const latest = await this.savedTokens(signal)
      if (!latest || latest.clientId !== current.clientId) throw new McpError(401)
      if (latest.accessToken !== current.accessToken) return latest
      const next = await exchange(latest.clientId, { grant_type: 'refresh_token', refresh_token: latest.refreshToken! }, signal, latest)
      await this.update(async () => {
        const stored = await this.savedTokens(signal)
        if (stored?.accessToken !== latest.accessToken || stored.clientId !== latest.clientId) throw new McpError(401)
        await this.save(JSON.stringify({ ...next, enabled: stored.enabled }))
      })
      return next
    })().finally(() => { this.refresh = undefined })
    return this.refresh
  }

  status(): LoginView {
    // The authorization URL belongs only to the browser that started this flow.
    const { state, error } = this.view
    return { state, ...(error && { error }) }
  }

  cancel(): void {
    this.login?.abort.abort()
    this.login?.server?.close()
    this.login = undefined
    this.view = { state: 'idle' }
  }

  async forget(): Promise<void> {
    this.cancel()
    await this.update(async () => {
      if (!this.clear) throw new Error('无法清除授权')
      await this.clear()
      this.changed()
    })
  }

  async switchToCookie(): Promise<void> {
    this.cancel()
    await this.update(async () => {
      const saved = await this.savedTokens(AbortSignal.timeout(12_000))
      if (saved && saved.enabled !== false) {
        await this.save(JSON.stringify({ ...saved, enabled: false }))
        this.changed()
      }
    })
  }

  async start(validate: (accessToken: string, signal: AbortSignal) => Promise<void>): Promise<LoginView> {
    this.cancel()
    const attempt: LoginAttempt = { abort: new AbortController() }
    this.login = attempt
    const signal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(25_000)])
    try {
      const saved = await this.savedTokens(signal)
      if (saved) {
        let valid = true
        try { await this.use(saved, signal, token => validate(token, signal)) }
        catch (error) {
          if (!(error instanceof McpError) || error.status !== 401) throw error
          valid = false
        }
        if (valid) {
          await this.update(async () => {
            signal.throwIfAborted()
            const current = await this.savedTokens(signal)
            if (!current || current.clientId !== saved.clientId) throw new McpError(401)
            if (current.enabled === false) {
              await this.save(JSON.stringify({ ...current, enabled: true }))
              this.changed()
            }
          })
          if (this.login === attempt) {
            this.login = undefined
            this.view = { state: 'connected' }
          }
          return this.status()
        }
      }
      signal.throwIfAborted()
      return await this.startBrowserLogin(attempt, validate)
    } catch {
      if (this.login === attempt) {
        this.login = undefined
        this.view = { state: 'failed', error: '暂时无法验证同花顺 MCP 授权，请稍后重试。' }
      }
      return this.status()
    }
  }

  private async startBrowserLogin(attempt: LoginAttempt, validate: (accessToken: string, signal: AbortSignal) => Promise<void>): Promise<LoginView> {
    const { abort } = attempt
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5 * 60_000)])
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    let redirectUri = ''
    let clientId = ''
    let used = false
    const server = createServer(async (req, res) => {
      const raw = req.url ?? '/'
      const url = raw.startsWith('/callback?') ? new URL(raw, 'http://127.0.0.1') : undefined
      const reply = (status: number, message: string) => {
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
        res.end(message)
      }
      if (req.method !== 'GET' || url?.searchParams.get('state') !== state || used || signal.aborted || !clientId) {
        reply(400, '无效或已结束的同花顺授权请求。')
        return
      }
      used = true
      try {
        const code = url.searchParams.get('code')
        if (!code || url.searchParams.has('error')) throw new Error('未完成授权')
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
        const tokens = await exchange(clientId, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }, deadline)
        await validate(tokens.accessToken, deadline)
        await this.update(async () => {
          deadline.throwIfAborted()
          await this.save(JSON.stringify(tokens))
        })
        if (this.login?.server === server) this.view = { state: 'connected' }
        this.changed()
        reply(200, '同花顺已授权，可以关闭此页面并返回插件。')
      } catch {
        if (this.login?.server === server) this.view = { state: 'failed', error: '同花顺授权未完成，或授权后无法读取账本。' }
        reply(400, '同花顺授权未完成，请返回插件查看状态。')
      } finally {
        server.close()
        if (this.login?.server === server) this.login = undefined
      }
    })
    attempt.server = server
    this.view = { state: 'authorizing' }
    signal.addEventListener('abort', () => {
      server.close()
      if (this.login?.server === server) {
        this.login = undefined
        this.view = { state: 'failed', error: '同花顺授权已超时，请重试。' }
      }
    }, { once: true })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      signal.throwIfAborted()
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`
      const registration = await oauth('register', JSON.stringify({
        client_name: 'dsh-ths-holdings', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      }), AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
      if (typeof registration.client_id !== 'string' || !registration.client_id) throw new Error('同花顺未返回客户端标识')
      clientId = registration.client_id
      const url = new URL(`${MCP_ORIGIN}/oauth2/authorize`)
      url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
        scope: 'tools.read', resource: MCP_URL, state, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString()
      return { state: 'authorizing', url: url.href }
    } catch {
      server.close()
      if (this.login?.server === server) {
        this.login = undefined
        this.view = { state: 'failed', error: '无法启动同花顺授权，请检查网络后重试。' }
      }
      return { state: 'failed', error: '无法启动同花顺授权，请检查网络后重试。' }
    }
  }
}
