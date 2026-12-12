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
import { mergeRefreshedToken, refreshTokenSilently, type SilentRefreshResult } from './silent-refresh.ts'
import { beginTokenRefresh, resolveTokenRefresh } from './transport.ts'

/**
 * Minimum spacing between two silent refreshes.
 *
 * Shorter than a rate-limit cooldown because a stale `v` is a routine event
 * rather than a fault: the token stops being accepted and service only resumes
 * once a new one is minted. A launch costs about three seconds, far less than
 * leaving the card broken for minutes.
 */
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
  readonly apply: (cookie: string) => Promise<void>
  /** Test seam: the refresh itself; defaults to {@link refreshTokenSilently}. */
  readonly refresh?: (signal?: AbortSignal) => Promise<SilentRefreshResult>
  /** Test seam: clock; defaults to `Date.now`. */
  readonly now?: () => number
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
    if (elapsed >= this.backoffMs()) return true
    return false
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
  async trigger(signal?: AbortSignal): Promise<RefreshOutcome> {
    if (this.running) return { kind: 'joined' }
    if (!this.ready()) {
      // A refresh that policy declines to run must still release anyone parked
      // on it. The transport sets its spent flag when it sees a refusal and
      // waits for a refresh to clear it, so returning without resolving left
      // that flag set forever: every later request was refused, re-armed the
      // flag, and asked for a refresh the interval kept declining — the card
      // sat on "正在自动更新登录令牌…" indefinitely.
      resolveTokenRefresh(false)
      return { kind: 'throttled' }
    }
    this.running = this.attempt(signal).finally(() => { this.running = undefined })
    return this.running
  }

  private async attempt(signal?: AbortSignal): Promise<RefreshOutcome> {
    this.lastAttemptAt = this.now()
    // Publish the refresh before doing any work, so requests that meet a
    // refusal park here instead of guessing a cooldown. Every return below
    // releases them, including the failure paths: a broken browser launch must
    // not strand callers forever.
    beginTokenRefresh()
    try {
      return await this.run(signal)
    } finally {
      // `run` reports success through its outcome; the flag itself is set here
      // so the release always knows whether a usable token was stored.
      resolveTokenRefresh(this.lastOutcomeRefreshed)
    }
  }

  /** Set by {@link run} so the release in {@link attempt} sees the verdict. */
  private lastOutcomeRefreshed = false

  private async run(signal?: AbortSignal): Promise<RefreshOutcome> {
    this.lastOutcomeRefreshed = false
    let saved: string | undefined
    try {
      saved = await this.options.read()
    } catch {
      return { kind: 'unmergeable', reason: '无法读取已保存凭据' }
    }
    if (!saved) return { kind: 'unmergeable', reason: '未配置 Cookie' }

    const result = await this.refresh(signal)
    if (!result.ok || result.token === undefined) {
      this.failures++
      return { kind: 'failed', detail: result.detail ?? '静默刷新未生成新令牌' }
    }
    const merged = mergeRefreshedToken(saved, result.token)
    if (!merged.ok) return { kind: 'unmergeable', reason: merged.reason }

    try {
      await this.options.apply(merged.cookie)
    } catch {
      this.failures++
      return { kind: 'failed', detail: '保存刷新后的凭据失败' }
    }
    this.failures = 0
    this.lastOutcomeRefreshed = true
    return { kind: 'refreshed' }
  }

  /** Test seam: forget the interval and backoff state. */
  reset(): void {
    this.lastAttemptAt = Number.NEGATIVE_INFINITY
    this.failures = 0
  }
}
