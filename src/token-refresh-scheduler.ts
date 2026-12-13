/**
 * Scheduling policy for silent token refresh.
 *
 * A silent refresh launches a browser, so it must never run on every failed
 * poll. This scheduler enforces three rules:
 *
 *  - **One at a time.** Concurrent triggers join the in-flight attempt instead
 *    of starting a second browser.
 *  - **A minimum interval.** Repeated `403`s cannot drive back-to-back runs.
 *  - **Exponential backoff after failure.** A profile whose login expired would
 *    otherwise be relaunched on every poll forever.
 *
 * The scheduler owns no credentials: it calls the injected `refresh` and hands
 * the result to the injected `apply`.
 */
import { mergeRefreshedToken, readToken, refreshTokenSilently, type SilentRefreshResult } from './silent-refresh.ts'
import { abortable, type CookieRecovery } from './transport.ts'
import { normalizeCookie } from './fetch.ts'

const MIN_INTERVAL_MS = 30_000
/** Backoff steps applied after consecutive failures, in milliseconds. */
const BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const

/** What one scheduled refresh decided to do. */
export type RefreshOutcome =
  /** A fresh token was merged and handed to `apply`. */
  | { readonly kind: 'refreshed' }
  /** A refresh ran but produced no usable token. */
  | { readonly kind: 'failed'; readonly detail: string }
  /** Nothing ran: a refresh is already in flight. */
  | { readonly kind: 'joined' }
  /** Nothing ran: the interval or backoff has not elapsed. */
  | { readonly kind: 'throttled' }
  /** Nothing ran: the stored Cookie cannot accept a merge. */
  | { readonly kind: 'unmergeable'; readonly reason: string }

export interface TokenRefreshOptions {
  /** Read the Cookie currently stored for the ledger. */
  readonly read: () => Promise<string | undefined>
  /** Persist a merged Cookie. */
  readonly apply: (cookie: string, expected: string) => Promise<void>
  /** Test seam: the refresh itself; defaults to {@link refreshTokenSilently}. */
  readonly refresh?: (signal?: AbortSignal) => Promise<SilentRefreshResult>
  /** Test seam: clock; defaults to `Date.now`. */
  readonly now?: () => number
  readonly progress?: (running: boolean) => void
}

/**
 * Owns the refresh policy for one ledger credential.
 *
 * Instances are cheap; the caller keeps one per plugin lifetime so the interval
 * and backoff state survive across requests.
 */
export class TokenRefreshScheduler {
  private running: Promise<RefreshOutcome> | undefined
  private lastAttemptAt = Number.NEGATIVE_INFINITY
  private failures = 0
  private readonly now: () => number
  private readonly refresh: (signal?: AbortSignal) => Promise<SilentRefreshResult>

  constructor(private readonly options: TokenRefreshOptions) {
    this.now = options.now ?? Date.now
    this.refresh = options.refresh ?? (signal => refreshTokenSilently(signal))
  }

  /** Whether a trigger would currently start work rather than be throttled. */
  private ready(): boolean {
    const elapsed = this.now() - this.lastAttemptAt
    return elapsed >= this.backoffMs()
  }

  /** The wait required after the current failure streak. */
  private backoffMs(): number {
    if (this.failures === 0) return MIN_INTERVAL_MS
    return BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)]!
  }

  /**
   * Attempt a refresh unless one is running or the policy says to wait.
   *
   * @param signal - optional cancellation of the underlying browser run.
   * @returns what the scheduler decided; never throws for an expected failure.
   */
  async trigger(signal?: AbortSignal, expected?: string): Promise<RefreshOutcome> {
    if (this.running) return { kind: 'joined' }
    if (!this.ready()) return { kind: 'throttled' }
    this.running = this.run(signal, expected).finally(() => { this.running = undefined })
    return this.running
  }

  async idle(signal: AbortSignal): Promise<void> {
    if (this.running) await abortable(this.running, signal)
  }

  private async run(signal?: AbortSignal, expected?: string): Promise<RefreshOutcome> {
    this.lastAttemptAt = this.now()
    let saved: string | undefined
    try {
      saved = await this.options.read()
    } catch {
      return { kind: 'unmergeable', reason: '无法读取已保存凭据' }
    }
    if (!saved) return { kind: 'unmergeable', reason: '未配置 Cookie' }

    if (signal?.aborted || (expected && normalizeCookie(saved) !== expected)) return { kind: 'unmergeable', reason: '登录已更改' }
    if (!readToken(saved)) return { kind: 'unmergeable', reason: 'no-token' }
    if (!/(?:^|;\s*)userid=[^;]+/.test(saved)) return { kind: 'unmergeable', reason: 'incomplete' }
    this.options.progress?.(true)
    let result: SilentRefreshResult
    try { result = await this.refresh(signal) }
    finally { this.options.progress?.(false) }
    if (!result.ok || result.token === undefined) {
      this.failures++
      return { kind: 'failed', detail: result.detail ?? '静默刷新未生成新令牌' }
    }
    const merged = mergeRefreshedToken(saved, result.token)
    if (!merged.ok) return { kind: 'unmergeable', reason: merged.reason }

    try {
      if (signal?.aborted || await this.options.read() !== saved) return { kind: 'unmergeable', reason: '登录已更改' }
      await this.options.apply(merged.cookie, saved)
    } catch {
      this.failures++
      return { kind: 'failed', detail: '保存刷新后的凭据失败' }
    }
    this.failures = 0
    return { kind: 'refreshed' }
  }

  /** A new login does not inherit another account's failure streak. */
  reset(): void {
    this.lastAttemptAt = Number.NEGATIVE_INFINITY
    this.failures = 0
  }
}

/** A request may adopt a renewed token, never a different login. */
function sessionFields(cookie: string): string {
  return normalizeCookie(cookie).split('; ').filter(field => !field.startsWith('v=')).join('; ')
}

export class CookieSession implements CookieRecovery {
  private readonly scheduler: TokenRefreshScheduler
  private readonly lifetime = new AbortController()
  private status = ''
  constructor(private readonly options: TokenRefreshOptions) {
    this.scheduler = new TokenRefreshScheduler(options)
  }
  dispose() { this.lifetime.abort() }
  reset() { this.status = ''; this.scheduler.reset() }
  message() { return this.status || '请求暂时受限，请稍后刷新' }

  async current(cookie: string, signal: AbortSignal): Promise<string> {
    await this.scheduler.idle(signal)
    this.lifetime.signal.throwIfAborted()
    signal.throwIfAborted()
    const saved = normalizeCookie(await abortable(this.options.read(), signal) ?? '')
    if (!saved || sessionFields(saved) !== sessionFields(cookie)) throw new Error('登录已更改，请刷新')
    return saved
  }

  async recover(cookie: string, signal: AbortSignal): Promise<boolean> {
    if (await this.current(cookie, signal) !== cookie) return true
    this.status = '正在恢复登录状态…'
    const task = this.scheduler.trigger(this.lifetime.signal, cookie).then(async outcome => {
      if (outcome.kind === 'joined') {
        await this.scheduler.idle(signal)
        return
      }
      this.status = {
        refreshed: '登录已刷新，账本仍暂时不可用，请稍后重试',
        failed: '自动刷新失败，请稍后重试或重新登录',
        unmergeable: '无法自动刷新，请重新登录或连接官方 MCP',
        throttled: '自动刷新等待重试，请稍后再试',
      }[outcome.kind]
    }).catch(() => { this.status = '自动刷新失败，请重新登录' })
    await abortable(task, signal)
    return await this.current(cookie, signal) !== cookie
  }
}
