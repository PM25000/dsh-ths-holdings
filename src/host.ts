/**
 * Stock P&L overlay plugin, node half: registers `/api/stock-pnl` on the
 * shared web server. Each request resolves the login Cookie through the
 * credential-reference seam and fetches one normalized snapshot from the
 * Tonghuashun investment-ledger API. The browser half renders the returned
 * JSON as a floating card; the Cookie itself never leaves the host process.
 * @module @deepseek-ai/dsh-client-ui-stock-pnl
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { CookieAcquirer } from './acquire.ts'
import { settingHandler } from './settings.ts'
import { createHmac, randomBytes } from 'node:crypto'
import { CredentialWriter } from './credential-writer.ts'
import { CookieSession } from './token-refresh-scheduler.ts'
import { collectStats, cookieField, INDEX_URL, normalizeCookie, PNL_URL, type Portfolio, verifyCookie } from './fetch.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS } from './transport.ts'
import type { ConnectionView, Stats } from './types.ts'
import { LedgerClient } from './ledger.ts'
import { McpAuth } from './mcp-auth.ts'
import { SourceLedger, validateMcpAccess } from './mcp-ledger.ts'
import { DEFAULT_POLL_MS, MAX_POLL_MS } from './preferences.ts'

export const name = 'ui-stock-pnl'
export const inject = ['webServer', 'credentials']

/** The same-origin route the floating card polls. */
export const ROUTE_PATH = '/api/stock-pnl'
const MCP_TOKEN_REF = 'STOCK_PNL_MCP_TOKEN'
const MCP_FUND_KEY_REF = 'STOCK_PNL_MCP_FUND_KEY'

/** Plugin config: the Cookie reference and ledger identity/endpoints. */
export interface Config {
  /** Environment-variable name holding the ledger Cookie; defaults to `STOCK_PNL_COOKIE`. */
  cookieEnv?: string
  /** Credential reference holding the ledger fund key; defaults to `STOCK_PNL_FUND_KEY`. */
  fundKeyEnv?: string
  /** The ledger user id included in every form payload; empty falls back to the Cookie's `userid`. */
  user_id?: string
  /** The ledger fund key selecting the managed portfolio; auto-discovered when empty. */
  fund_key?: string
  /** P&L endpoint override (tests point at a scripted server). */
  pnlUrl?: string
  /** Index endpoint override (tests point at a scripted server). */
  indexUrl?: string
  /** Poll interval the card should use, in milliseconds; defaults to 60000. */
  pollMs?: number
  /** Whether the floating card is visible; reporting tools stay available. */
  showCard?: boolean
  /** Overall deadline for a card snapshot or model query, including recovery. */
  requestTimeoutMs?: number
  /**
   * Test seam for the transport's inter-request spacing gate. Production leaves
   * this undefined so rate-limit spacing applies; tests that assert against a
   * short deadline set it to `0`.
   */
  spacingMs?: number
}

/** Loader resolves live settings into references without restarting this plugin. */
export interface LiveConfig extends Omit<Required<Config>, 'pollMs' | 'showCard'> {
  pollMs: Volatile<number>
  showCard: Volatile<boolean>
}

/** Schemastery config for the overlay route. */
export const Config: z<Config, LiveConfig> = z.object({
  cookieEnv: z.string().default('STOCK_PNL_COOKIE'),
  fundKeyEnv: z.string().default('STOCK_PNL_FUND_KEY'),
  user_id: z.string().default(''),
  fund_key: z.string().default(''),
  pnlUrl: z.string().default(PNL_URL),
  indexUrl: z.string().default(INDEX_URL),
  pollMs: z.number().min(1000).max(MAX_POLL_MS).step(1).default(DEFAULT_POLL_MS).volatile(),
  showCard: z.boolean().default(true).volatile(),
  requestTimeoutMs: z.number().min(100).max(300000).default(DEFAULT_REQUEST_TIMEOUT_MS),
  spacingMs: z.number().min(0).max(120000).default(3000),
})

/** Fully materialized route policy; defaulting happens here, never inline. */
interface ResolvedConfig {
  cookieEnv: string
  fundKeyEnv: string
  user_id: string
  fund_key: string
  pnlUrl: string
  indexUrl: string
  pollMs: number
  requestTimeoutMs: number
  spacingMs: number
}

/** Resolve defaults the same way Schemastery would, so direct `apply` calls stay correct. */
export function resolveConfig(config: Config | LiveConfig): ResolvedConfig {
  return {
    get cookieEnv() { return config.cookieEnv ?? 'STOCK_PNL_COOKIE' },
    get fundKeyEnv() { return config.fundKeyEnv ?? 'STOCK_PNL_FUND_KEY' },
    get user_id() { return config.user_id ?? '' },
    get fund_key() { return config.fund_key ?? '' },
    get pnlUrl() { return config.pnlUrl ?? PNL_URL },
    get indexUrl() { return config.indexUrl ?? INDEX_URL },
    get pollMs() { return typeof config.pollMs === 'object' ? config.pollMs.get() : config.pollMs ?? DEFAULT_POLL_MS },
    get requestTimeoutMs() { return config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
    get spacingMs() { return config.spacingMs ?? 3000 },
  }
}

/** Resolve one credential-reference value through the seam; `undefined` when unconfigured. */
export async function resolveCredential(ctx: Context, ref: string, signal?: AbortSignal): Promise<string | undefined> {
  if (!signal) return (await ctx.credentials.resolve(credentialRef(ref)))?.value
  signal.throwIfAborted()
  let cancel!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    const resolved = await Promise.race([ctx.credentials.resolve(credentialRef(ref)), aborted])
    signal.throwIfAborted()
    return resolved?.value
  } finally { signal.removeEventListener('abort', cancel) }
}

/** The web server's response type, derived from the route contract (no node import). */
type RouteResponse = Parameters<NonNullable<WebRoute['handler']>>[1]

/** The route's response value: the ledger snapshot plus the poll interval the card should use. */
export type RouteStats = Stats & { readonly poll_ms: number }

/** Write a JSON response (same-origin only, so no CORS header). */
function writeJson<T>(res: RouteResponse, status: number, value: T): void {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(new TextEncoder().encode(body).length),
  })
  res.end(body)
}

export function createSourceLedger(ctx: Context, spec: ResolvedConfig, changed: () => void, progress?: (running: boolean) => void): SourceLedger {
  const read = () => resolveCredential(ctx, spec.cookieEnv, AbortSignal.timeout(spec.requestTimeoutMs))
  const session = new CookieSession({
    read, progress,
    apply: async (cookie, expected) => {
      // Take the same lock as manual and browser login, then compare inside it.
      const ref = spec.cookieEnv
      await new CredentialWriter(async value => {
        if (await read() !== expected || ref !== spec.cookieEnv) throw new Error('登录已更改')
        await ctx.credentials.set(credentialRef(ref), value)
      }, spec.requestTimeoutMs, ref).save(cookie)
    },
  })
  ctx.effect(() => () => session.dispose(), 'ths: stop Cookie refresh')
  const auth = new McpAuth(
    signal => resolveCredential(ctx, MCP_TOKEN_REF, signal),
    async value => {
      const previous = await resolveCredential(ctx, MCP_TOKEN_REF)
      if (!previous || JSON.parse(previous).clientId !== JSON.parse(value).clientId) {
        await ctx.credentials.unset(credentialRef(MCP_FUND_KEY_REF))
      }
      await ctx.credentials.set(credentialRef(MCP_TOKEN_REF), value)
    }, changed,
    async () => {
      await ctx.credentials.unset(credentialRef(MCP_FUND_KEY_REF))
      await ctx.credentials.unset(credentialRef(MCP_TOKEN_REF))
      if (await resolveCredential(ctx, MCP_TOKEN_REF)) throw new Error('授权由外部配置提供')
    },
  )
  return new SourceLedger(new LedgerClient(spec, ref => resolveCredential(ctx, ref), undefined, undefined, spec.spacingMs, session),
    auth, signal => resolveCredential(ctx, MCP_FUND_KEY_REF, signal), () => spec.requestTimeoutMs, undefined, session)
}

/**
 * Register the `/api/stock-pnl` route. Per-request failures answer 500 and
 * never take the server down; the route unregisters with the plugin fiber.
 *
 * @param ctx - Cordis context carrying the `webServer` and `credentials` services.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config | LiveConfig = {}, changed: () => void = () => {}, sharedLedger?: SourceLedger): void {
  const spec = resolveConfig(config)
  const ledger = sharedLedger ?? createSourceLedger(ctx, spec, changed)
  // Opaque cache keys cannot be used to recover user IDs or access tokens.
  const secret = randomBytes(32)
  const scope = (source: string, account: string, book: string) => account && book
    ? createHmac('sha256', secret).update(JSON.stringify([source, account, book])).digest('base64url') : ''
  let discovered: { account: string; key: string } | undefined
  let mcpBook: { account: string; key: string } | undefined
  const cookieUser = (value?: string) => value ? cookieField(normalizeCookie(value), 'userid') || spec.user_id : ''
  const session = ledger.cookieSession
  const route: WebRoute = {
    kind: 'exact',
    path: ROUTE_PATH,
    handler: async (_req, res) => {
      try {
        // One deadline covers credentials, optional discovery and both quote requests.
        const signal = AbortSignal.timeout(spec.requestTimeoutMs)
        const tokens = await ledger.auth.tokens(signal)
        if (tokens) {
          const selected = await resolveCredential(ctx, MCP_FUND_KEY_REF, signal)
          const daily = await ledger.mcpDaily(signal, selected || '', tokens)
          if (!daily) throw new Error('数据源已切换')
          const data = daily.pnl.data
          const account = tokens.clientId
          if (data) mcpBook = { account, key: data.portfolio.id }
          const invalidSelection = ['PORTFOLIO_NOT_FOUND', 'PORTFOLIO_REQUIRED', 'NO_PORTFOLIOS'].includes(daily.pnl.code)
          if (invalidSelection) mcpBook = undefined
          const key = invalidSelection ? '' : data?.portfolio.id || selected || (mcpBook?.account === account ? mcpBook.key : '')
          writeJson(res, 200, { source: 'mcp', scope: scope('mcp', account, key), pnl_unavailable: !data, pnl_pct: Number(data?.day_pct ?? 0), pnl_yk: Number(data?.day_profit ?? 0),
            sh_pct: daily.shPct ?? 0, index_unavailable: daily.shPct === null, chart_data: [], quote_date: data?.quote_date,
            updated_at: data?.queried_at ?? '', error: daily.pnl.message,
            token_expired: daily.pnl.code === 'AUTH_REQUIRED', poll_ms: spec.pollMs })
          return
        }
        const cookie = await resolveCredential(ctx, spec.cookieEnv, signal)

        const account = cookieUser(cookie)
        const resolvedUser = spec.user_id || account
        if (discovered?.account !== account) discovered = undefined
        // Validate persisted or configured selections once per account too.
        const selected = await resolveCredential(ctx, spec.fundKeyEnv, signal) || spec.fund_key
        let fundKey = selected || discovered?.key
        if (cookie && resolvedUser && (!fundKey || discovered?.key !== fundKey)) {
          const result = await ledger.list(signal, 'cookie')
          if (result.data === null) {
            if (signal.aborted) throw signal.reason
            writeJson(res, 200, { scope: scope('cookie', account, fundKey ?? ''), pnl_unavailable: true, index_unavailable: true,
              pnl_pct: 0, pnl_yk: 0, sh_pct: 0, chart_data: [], updated_at: '', error: result.message,
              token_expired: result.code === 'AUTH_REQUIRED', poll_ms: spec.pollMs })
            return
          }
          const accounts = result.data.portfolios
          const chosen = selected ? accounts.find(row => row.id === selected) : accounts.length === 1 ? accounts[0] : undefined
          if (!chosen) {
            discovered = undefined
            writeJson(res, 200, { scope: '', pnl_unavailable: true, index_unavailable: true, pnl_pct: 0, pnl_yk: 0, sh_pct: 0, chart_data: [], updated_at: new Date().toISOString(),
              error: accounts.length === 0 ? '当前登录没有可用账本' : selected ? '已保存的账本不可用，请重新选择' : '存在多个账本，请在设置中选择账本', token_expired: false, poll_ms: spec.pollMs })
            return
          }
          fundKey = chosen.id
          discovered = { account, key: fundKey }
        }

        const stats = await collectStats({
          pnlUrl: spec.pnlUrl,
          indexUrl: spec.indexUrl,
          cookie,
          cookieEnv: spec.cookieEnv,
          user_id: resolvedUser,
          fund_key: fundKey ?? '',
          signal,
          requestTimeoutMs: spec.requestTimeoutMs,
          spacingMs: spec.spacingMs,
          session,
        })
        writeJson(res, 200, { ...stats, scope: scope('cookie', account, fundKey ?? ''), poll_ms: spec.pollMs })
        if (stats.pnl_unavailable && !stats.token_expired && !stats.token_stale && discovered?.key === fundKey
          && discovered?.account === account) discovered = undefined
      } catch (error) {
        ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
        if (res.headersSent) {
          res.destroy()
          return
        }
        res.writeHead(500)
        res.end()
      }
    },
  }
  ctx.effect(() => ctx.webServer.register(route), 'ui-stock-pnl: /api/stock-pnl route')

  // Portfolio list endpoint: lets the card render a portfolio selector.
  const portfolioRoute: WebRoute = {
    kind: 'exact',
    path: '/api/stock-pnl/portfolios',
    handler: async (_req, res) => {
      try {
        const signal = AbortSignal.timeout(spec.requestTimeoutMs)
        const { source } = await ledger.auth.connection(signal)
        if (source === 'cookie') {
          const cookie = await resolveCredential(ctx, spec.cookieEnv, signal)
          if (!cookie || !(spec.user_id || cookieField(normalizeCookie(cookie), 'userid'))) { writeJson(res, 200, [] as readonly Portfolio[]); return }
        }
        const result = await ledger.list(signal, source)
        if (result.data === null) {
          writeJson(res, 502, { error: result.code, message: result.message })
          return
        }
        writeJson(res, 200, result.data.portfolios.map(row => ({ fund_key: row.id, manualname: row.name, brokername: row.broker })))
      } catch (error) {
        ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
        if (res.headersSent) { res.destroy(); return }
        res.writeHead(500)
        res.end()
      }
    },
  }
  ctx.effect(() => ctx.webServer.register(portfolioRoute), 'ui-stock-pnl: /api/stock-pnl/portfolios route')

  // Register one exact route for the life of the plugin fiber.
  const addRoute = (path: string, handler: WebRoute['handler']): void => {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }), `ui-stock-pnl: ${path}`)
  }

  const loginAction = (action: () => Promise<unknown>): WebRoute['handler'] => async (req, res) => {
    if (req.method !== 'POST') { writeJson(res, 405, { error: '请使用 POST' }); return }
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin !== undefined && !URL.canParse(req.headers.origin))
      || (req.headers.origin !== undefined && new URL(req.headers.origin).host !== req.headers.host)) {
      writeJson(res, 403, { error: '不允许跨站修改授权' }); return
    }
    if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      writeJson(res, 415, { error: '请使用 JSON' }); return
    }
    try { writeJson(res, 200, await action()) } catch { writeJson(res, 503, { error: '同花顺授权操作失败，请重试' }) }
  }
  addRoute('/api/stock-pnl/mcp/start', loginAction(() => ledger.auth.start(validateMcpAccess)))
  // Keep the existing route for installed clients. Switching sources retains the OAuth grant.
  addRoute('/api/stock-pnl/mcp/disconnect', loginAction(async () => { await ledger.auth.switchToCookie(); return { state: 'idle' } }))
  addRoute('/api/stock-pnl/mcp/forget', loginAction(async () => {
    await ledger.auth.forget()
    mcpBook = undefined
    return { state: 'idle' }
  }))
  addRoute('/api/stock-pnl/mcp/cancel', loginAction(async () => { ledger.auth.cancel(); return { state: 'idle' } }))
  addRoute('/api/stock-pnl/mcp/status', async (_req, res) => { writeJson(res, 200, ledger.auth.status()) })
  ctx.effect(() => () => ledger.auth.cancel(), 'ui-stock-pnl: MCP login teardown')

  // Auto-acquire: a visible Edge window waits for the sign-in, then its Cookie
  // is committed through the same reference the snapshot route reads.
  const acquirer = new CookieAcquirer({
    credentialRef: spec.cookieEnv,
    save: async cookie => {
      const previous = await resolveCredential(ctx, spec.cookieEnv)
      if ((!cookieUser(cookie) || cookieUser(previous) !== cookieUser(cookie)) && await resolveCredential(ctx, spec.fundKeyEnv)) {
        await ctx.credentials.unset(credentialRef(spec.fundKeyEnv))
      }
      await ctx.credentials.set(credentialRef(spec.cookieEnv), cookie)
      discovered = undefined
      session?.reset()
      changed()
    },
  })
  ctx.effect(() => async () => { await acquirer.dispose() }, 'ui-stock-pnl: acquire teardown')

  addRoute('/api/stock-pnl/cookie/forget', loginAction(async () => {
    await acquirer.cancel()
    await new CredentialWriter(async () => {
      await ctx.credentials.unset(credentialRef(spec.fundKeyEnv))
      await ctx.credentials.unset(credentialRef(spec.cookieEnv))
      discovered = undefined
      session?.reset()
      changed()
      if (await resolveCredential(ctx, spec.cookieEnv)) throw new Error('Cookie 由外部配置提供')
    }, spec.requestTimeoutMs, spec.cookieEnv).save('')
    return { state: 'idle' }
  }))

  addRoute('/api/stock-pnl/cookie', settingHandler(ctx, spec.cookieEnv, true, value => acquirer.saveCookie(value)))
  addRoute('/api/stock-pnl/fund-key', settingHandler(ctx, spec.fundKeyEnv, false, async value => {
    const mcp = value.startsWith('fund_key:') || value.startsWith('manual_id:')
    const active = await ledger.auth.connection(AbortSignal.timeout(spec.requestTimeoutMs))
    if (mcp !== (active.source === 'mcp')) throw new Error('数据源已切换，请刷新列表')
    const ref = mcp ? MCP_FUND_KEY_REF : spec.fundKeyEnv
    await ctx.credentials.set(credentialRef(ref), value)
    changed()
  }))
  addRoute('/api/stock-pnl/selection', async (_req, res) => {
    try {
      const signal = AbortSignal.timeout(spec.requestTimeoutMs)
      const connection = await ledger.auth.connection(signal)
      const ref = connection.source === 'mcp' ? MCP_FUND_KEY_REF : spec.fundKeyEnv
      const value = await resolveCredential(ctx, ref, signal)
      const mcp = connection.source === 'mcp'
      const account = mcp ? (await ledger.auth.tokens(signal))?.clientId ?? '' : cookieUser(await resolveCredential(ctx, spec.cookieEnv, signal))
      const cached = mcp ? mcpBook : discovered
      const key = value || (mcp ? '' : spec.fund_key) || (cached?.account === account ? cached.key : '')
      writeJson(res, 200, { ...connection, fund_key: key, scope: scope(connection.source, account, key),
        identity: scope(connection.source, account, 'login') })
    } catch { writeJson(res, 503, { error: '暂时无法读取账本选择' }) }
  })

  // Verify the selected source. The source and saved OAuth grant come from local storage.
  const verifyHandler: WebRoute['handler'] = async (_req, res) => {
    let connection: ConnectionView | undefined
    try {
      const signal = AbortSignal.timeout(spec.requestTimeoutMs)
      connection = await ledger.auth.connection(signal)
      if (connection.source === 'mcp') {
        const result = await ledger.list(signal, 'mcp')
        writeJson(res, 200, { ...connection, configured: true, valid: result.data !== null, reason: result.code, error: result.message || undefined })
        return
      }
      const cookie = await resolveCredential(ctx, spec.cookieEnv, signal)
      const user = spec.user_id.length > 0 ? spec.user_id : undefined
      const result = await verifyCookie(cookie, user, undefined, spec.spacingMs, session, signal)
      writeJson(res, 200, {
        ...connection,
        configured: cookie !== undefined && cookie.length > 0,
        valid: result.valid,
        reason: result.reason,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.hint !== undefined ? { hint: result.hint } : {}),
        ...(result.portfolios !== undefined ? { portfolios: result.portfolios } : {}),
      })
    } catch (error) {
      ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
      writeJson(res, 200, { ...connection, configured: connection?.source === 'mcp', valid: false, reason: 'VERIFY_UNAVAILABLE', error: '暂时无法验证账本连接' })
    }
  }
  addRoute('/api/stock-pnl/verify', verifyHandler)

  // Auto-acquire lifecycle: start / status / immediate-check / cancel.
  addRoute('/api/stock-pnl/acquire', async (_req, res) => { writeJson(res, 200, await acquirer.start()) })
  addRoute('/api/stock-pnl/acquire/status', (_req, res) => { writeJson(res, 200, acquirer.status()) })
  addRoute('/api/stock-pnl/acquire/check', async (_req, res) => { writeJson(res, 200, await acquirer.check()) })
  addRoute('/api/stock-pnl/acquire/cancel', async (_req, res) => { writeJson(res, 200, await acquirer.cancel()) })
}
