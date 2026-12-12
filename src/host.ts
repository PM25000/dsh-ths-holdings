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
import { TokenRefreshScheduler } from './token-refresh-scheduler.ts'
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

export function createSourceLedger(ctx: Context, spec: ResolvedConfig, changed: () => void): SourceLedger {
  return new SourceLedger(new LedgerClient(spec, ref => resolveCredential(ctx, ref)), new McpAuth(
    signal => resolveCredential(ctx, MCP_TOKEN_REF, signal),
    async value => { await ctx.credentials.set(credentialRef(MCP_TOKEN_REF), value) }, changed,
  ), signal => resolveCredential(ctx, MCP_FUND_KEY_REF, signal), () => spec.requestTimeoutMs)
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
  /**
   * The fund key discovered from `account_list`, kept in memory so a poll does
   * not pay for discovery again.
   *
   * Discovery is a whole extra ledger request, and the gateway rate-limits by
   * client IP, so repeating it every 60 s competes with the two quote requests
   * that actually produce the snapshot. The value is only cached after a
   * successful single-account lookup, and any rejection that indicates a bad
   * key clears it so the next poll re-discovers rather than staying stuck.
   */
  let discoveredFundKey: string | undefined
  const route: WebRoute = {
    kind: 'exact',
    path: ROUTE_PATH,
    handler: async (_req, res) => {
      try {
        // One deadline covers credentials, optional discovery and both quote requests.
        const signal = AbortSignal.timeout(spec.requestTimeoutMs)
        const daily = await ledger.mcpDaily(signal)
        if (daily) {
          const data = daily.pnl.data
          writeJson(res, 200, { source: 'mcp', pnl_pct: Number(data?.day_pct ?? 0), pnl_yk: Number(data?.day_profit ?? 0),
            sh_pct: daily.shPct ?? 0, index_unavailable: daily.shPct === null, chart_data: [], quote_date: data?.quote_date,
            updated_at: data?.queried_at ?? '', error: daily.pnl.message,
            token_expired: daily.pnl.code === 'AUTH_REQUIRED', poll_ms: spec.pollMs })
          return
        }
        const cookie = await resolveCredential(ctx, spec.cookieEnv, signal)

        // Derive the ledger user id (same fallback as collectStats) so we can
        // call the account_list API when fund_key has not yet been stored.
        // The Cookie is normalized first (the store folds long values across
        // YAML lines and the read inserts a space at each break) and the field
        // is read with the anchored cookieField — a bare `/userid=/` regex
        // would match a different `*_userid=` cookie and get the ledger 403.
        const resolvedUser = spec.user_id.length > 0
          ? spec.user_id
          : (cookieField(normalizeCookie(cookie ?? ''), 'userid') ?? '')

        // fund_key: saved credential → config default → cached discovery →
        // one-shot discovery from account_list. Discovery is its own ledger
        // request, so it is remembered and reused while it keeps working.
        //
        // Each source is normalised to "absent" explicitly: an unset config
        // resolves to the empty string, and `??` would accept it as a real key
        // and skip the cache on every poll.
        const savedFundKey = await resolveCredential(ctx, spec.fundKeyEnv, signal)
        const configuredFundKey = spec.fund_key.length > 0 ? spec.fund_key : undefined
        let fundKey = (savedFundKey?.length ? savedFundKey : undefined)
          ?? configuredFundKey
          ?? discoveredFundKey
        if (!fundKey && cookie && resolvedUser) {
          const result = await ledger.list(signal, 'cookie')
          if (result.data === null) throw new Error(result.code)
          const accounts = result.data.portfolios
          if (accounts.length !== 1) {
            writeJson(res, 200, { pnl_pct: 0, pnl_yk: 0, sh_pct: 0, chart_data: [], updated_at: new Date().toISOString(),
              error: accounts.length === 0 ? '当前登录没有可用账本' : '存在多个账本，请在设置中选择账本', token_expired: false, poll_ms: spec.pollMs })
            return
          }
          fundKey = accounts[0]!.id
          discoveredFundKey = fundKey
        }

        const stats = await collectStats({
          pnlUrl: spec.pnlUrl,
          indexUrl: spec.indexUrl,
          cookie,
          cookieEnv: spec.cookieEnv,
          user_id: spec.user_id,
          fund_key: fundKey ?? '',
          signal,
          requestTimeoutMs: spec.requestTimeoutMs,
          spacingMs: spec.spacingMs,
        })
        writeJson(res, 200, { ...stats, poll_ms: spec.pollMs })
        // Two verdicts schedule a new token. A 401 means the session is gone;
        // `token_stale` means the stored `v` is no longer accepted, which a
        // windowless re-mint fixes (measured 8/10 after refresh versus 0/10
        // before). A plain rate-limit refusal schedules nothing: waiting is the
        // cure there, and a refresh would only spend a browser launch.
        if (stats.token_expired || stats.token_stale === true) scheduleTokenRefresh()
        // A rejection that names the account rather than the token means the
        // cached key is stale (the ledger was renamed or removed), so drop it
        // and let the next poll re-discover instead of failing forever.
        else if (stats.error.length > 0 && discoveredFundKey !== undefined && fundKey === discoveredFundKey) {
          discoveredFundKey = undefined
        }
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
          // `REQUEST_BLOCKED` is the rate-limit window; the transport already
          // backs off for it, so no token refresh is warranted here.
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

  const mcpAction = (action: () => Promise<unknown>): WebRoute['handler'] => async (req, res) => {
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
  addRoute('/api/stock-pnl/mcp/start', mcpAction(() => ledger.auth.start(validateMcpAccess)))
  // Keep the existing route for installed clients. Switching sources retains the OAuth grant.
  addRoute('/api/stock-pnl/mcp/disconnect', mcpAction(async () => { await ledger.auth.switchToCookie(); return { state: 'idle' } }))
  addRoute('/api/stock-pnl/mcp/cancel', mcpAction(async () => { ledger.auth.cancel(); return { state: 'idle' } }))
  addRoute('/api/stock-pnl/mcp/status', async (_req, res) => { writeJson(res, 200, ledger.auth.status()) })
  ctx.effect(() => () => ledger.auth.cancel(), 'ui-stock-pnl: MCP login teardown')

  // Auto-acquire: a visible Edge window waits for the sign-in, then its Cookie
  // is committed through the same reference the snapshot route reads.
  const acquirer = new CookieAcquirer({
    credentialRef: spec.cookieEnv,
    save: async cookie => {
      await ctx.credentials.set(credentialRef(spec.cookieEnv), cookie)
      changed()
    },
  })
  ctx.effect(() => async () => { await acquirer.dispose() }, 'ui-stock-pnl: acquire teardown')

  // Silent token refresh: the ledger `v` cannot be synthesised, only re-minted
  // by the vendor page, so a rejected request schedules a windowless browser run
  // that replaces just that field. The scheduler bounds how often that happens.
  const tokenRefresh = new TokenRefreshScheduler({
    read: async () => resolveCredential(ctx, spec.cookieEnv),
    apply: async cookie => {
      await ctx.credentials.set(credentialRef(spec.cookieEnv), cookie)
      changed()
    },
  })
  /** Start a refresh without delaying the response that observed the refusal. */
  const scheduleTokenRefresh = (): void => {
    void tokenRefresh.trigger().then(outcome => {
      // Every outcome is reported: a refresh that never started (an incomplete
      // stored Cookie, a throttle) is just as worth knowing about as one that
      // ran and failed, and staying silent hid that distinction.
      if (outcome.kind === 'refreshed') ctx.logger.info('ui-stock-pnl: 静默刷新令牌成功')
      else if (outcome.kind === 'failed') ctx.logger.warn(`ui-stock-pnl: 静默刷新失败（${outcome.detail}）`)
      else if (outcome.kind === 'unmergeable') ctx.logger.warn(`ui-stock-pnl: 静默刷新未执行（${outcome.reason}）`)
      else ctx.logger.info(`ui-stock-pnl: 静默刷新${outcome.kind === 'throttled' ? '已节流' : '已在进行中'}`)
    }).catch(error => { ctx.logger.warn(error instanceof Error ? error : new Error(String(error))) })
  }

  addRoute('/api/stock-pnl/cookie', settingHandler(ctx, spec.cookieEnv, true, value => acquirer.saveCookie(value)))
  addRoute('/api/stock-pnl/fund-key', settingHandler(ctx, spec.fundKeyEnv, false, async value => {
    const ref = value.startsWith('fund_key:') || value.startsWith('manual_id:') ? MCP_FUND_KEY_REF : spec.fundKeyEnv
    await ctx.credentials.set(credentialRef(ref), value)
    changed()
  }))
  addRoute('/api/stock-pnl/selection', async (_req, res) => {
    try {
      const signal = AbortSignal.timeout(spec.requestTimeoutMs)
      const connection = await ledger.auth.connection(signal)
      const ref = connection.source === 'mcp' ? MCP_FUND_KEY_REF : spec.fundKeyEnv
      const value = await resolveCredential(ctx, ref, signal)
      writeJson(res, 200, { ...connection, fund_key: value ?? (connection.source === 'mcp' ? '' : spec.fund_key) })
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
      const result = await verifyCookie(cookie, user, undefined, spec.spacingMs)
      // Only a genuinely expired session mints a new token. A `blocked` verdict
      // is the rate-limit window, which the transport already backs off for.
      if (result.reason === 'expired') scheduleTokenRefresh()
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

  // Manual token refresh: the same windowless run the 403 path schedules, but
  // requested by the user and therefore not subject to the interval gate.
  addRoute('/api/stock-pnl/refresh-token', async (_req, res) => {
    try {
      tokenRefresh.reset()
      const outcome = await tokenRefresh.trigger()
      writeJson(res, 200, {
        ok: outcome.kind === 'refreshed',
        outcome: outcome.kind,
        ...(outcome.kind === 'failed' ? { error: outcome.detail } : {}),
        ...(outcome.kind === 'unmergeable' ? { error: `无法合并新令牌（${outcome.reason}）` } : {}),
      })
    } catch (error) {
      ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
      writeJson(res, 503, { ok: false, error: '令牌刷新失败，请重试' })
    }
  })
}
