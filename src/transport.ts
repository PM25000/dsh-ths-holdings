/** Bounded recovery for the plugin's read-only ledger requests. */
import { refreshLedgerRequest } from './v-token.ts'

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>
interface RecoveryOptions {
  /** Existing model reads also recover once from network/429/5xx failures. */
  retryTransient?: boolean
  /** Test seams; production uses abortable timers and a small jitter. */
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>
  random?: () => number
  /** Test seam for the throttle clock; defaults to `Date.now`. */
  now?: () => number
  /**
   * Test seam: when true, the caller drives its own timing and the shared
   * spacing gate is bypassed. Callers that inject `wait`/`now` are simulating
   * the clock, so a real wall-clock delay would make their deadlines expire.
   */
  skipThrottle?: boolean
  /** Test seam: overrides {@link MIN_REQUEST_SPACING_MS}; `0` disables the gate. */
  spacingMs?: number
}
function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = (): void => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, milliseconds)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

/**
 * Minimum spacing between two ledger requests that leave this process.
 *
 * The ledger gateway rate-limits by client IP: about eight requests inside a
 * roughly twenty-second window, after which it answers `403 Nginx forbidden`
 * regardless of which token is presented. Spacing requests three seconds apart
 * keeps a two-request snapshot well under that budget.
 */
const MIN_REQUEST_SPACING_MS = 3_000

/**
 * Default deadline for one ledger operation.
 *
 * Sized for one request's worst case plus the spacing gate, and for waiting on
 * an in-flight token refresh, which takes about three seconds.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** Module-wide gate: the wall-clock time at which the next request may leave. */
let nextAllowedAt = 0
/** Serialises gate hand-offs so a waiter recomputes its delay after the prior one. */
let gate: Promise<void> = Promise.resolve()

/**
 * Whether the stored `v` has spent its quota.
 *
 * A `403` means the token is exhausted rather than that the client asked too
 * often: measured 2026-12-12 over three rounds, each token served 5-10 requests
 * and then every further request was refused, while a freshly minted `v` on
 * the same Cookie restored service **immediately** every time. So the quota
 * rides on the token, not on the client IP or a time window.
 */
let tokenSpent = false

/**
 * Resolves when the host's in-flight token refresh has finished.
 *
 * A refusal does not mean "wait some arbitrary interval": it means the host is
 * about to mint a replacement, and the correct thing for a blocked request is
 * to wait for *that* rather than to guess a duration. While this is set, every
 * request parks here instead of spending calls on a token that cannot succeed,
 * and it is released by {@link resolveTokenRefresh} once the outcome is known —
 * success or failure. A failure releases it too, so a broken browser launch
 * cannot strand callers forever.
 */
let pendingRefresh: Promise<void> | undefined
let releaseRefresh: (() => void) | undefined

/**
 * Requests sent with the current token, and the count at which to retire it.
 *
 * The quota measured 5-9 requests per `v` across five tokens, so waiting for
 * the gateway to refuse means every token ends with a visible failure. Retiring
 * one early turns that into a background swap. The threshold is well below the
 * observed minimum: a snapshot costs two requests, so this retires a token
 * after two snapshots and never risks the fifth request being refused.
 */
let requestsOnToken = 0
const RETIRE_AFTER_REQUESTS = 4

/**
 * Whether the current token is close enough to its quota to replace it now.
 *
 * The host uses this to refresh in the background, before a refusal the user
 * would see.
 */
export function shouldRetireToken(): boolean {
  return requestsOnToken >= RETIRE_AFTER_REQUESTS
}

/** Requests already sent with the current token; for diagnostics and tests. */
export function requestsUsedOnToken(): number {
  return requestsOnToken
}

/** Whether the stored `v` has spent its request quota. */
export function isTokenSuspectedStale(): boolean {
  return tokenSpent
}

/**
 * Announce that the host is minting a replacement token.
 *
 * Callers already on the wire keep their result; every later request parks on
 * the returned promise, so a burst cannot form while the refresh is in flight.
 * Calling this again while one is pending keeps the earlier promise, so the
 * several refusals a snapshot produces share a single wait.
 */
export function beginTokenRefresh(): void {
  if (pendingRefresh) return
  pendingRefresh = new Promise<void>(resolve => { releaseRefresh = resolve })
}

/**
 * Release everyone waiting on {@link beginTokenRefresh}.
 *
 * Called with the refresh's outcome, success or failure: a failed refresh must
 * still unblock callers, otherwise one broken browser launch would strand every
 * subsequent request. On success the spent flag clears; on failure it stays so
 * the next poll tries again.
 *
 * @param refreshed - whether a usable replacement token was stored.
 */
export function resolveTokenRefresh(refreshed: boolean): void {
  if (refreshed) {
    tokenSpent = false
    // A replacement token starts with a full quota.
    requestsOnToken = 0
  }
  const release = releaseRefresh
  pendingRefresh = undefined
  releaseRefresh = undefined
  release?.()
}

/** Whether a token refresh is currently in flight. */
export function isTokenRefreshPending(): boolean {
  return pendingRefresh !== undefined
}

/** Test seam: clear the spent flag and drop any pending refresh wait. */
export function resetLedgerThrottle(): void {
  nextAllowedAt = 0
  tokenSpent = false
  requestsOnToken = 0
  pendingRefresh = undefined
  releaseRefresh = undefined
  gate = Promise.resolve()
}

/**
 * Block until the in-flight token refresh finishes, or until the caller's
 * deadline expires.
 *
 * The wait is bounded by the caller's own signal, so a refresh that never
 * returns cannot hang a request past its deadline. When no refresh is pending
 * the call is a no-op, which is the common case once a replacement has landed.
 *
 * @param signal - the operation deadline; aborting rejects the wait.
 */
async function waitForRefresh(signal: AbortSignal): Promise<void> {
  const pending = pendingRefresh
  if (!pending) return
  signal.throwIfAborted()
  await Promise.race([
    pending,
    new Promise<never>((_resolve, reject) => {
      const cancel = (): void => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      // The listener is removed by the race settling; keeping it registered on
      // a long-lived signal would leak one closure per blocked request.
      void pending.finally(() => signal.removeEventListener('abort', cancel))
    }),
  ])
}

/**
 * Wait until the shared gate permits one request.
 *
 * Reservations are chained rather than computed independently: each caller
 * first awaits the previous holder's release, then measures its own delay
 * against a freshly read clock. Reserving from a shared stale reading instead
 * would make every queued caller sleep the full interval from the same origin,
 * so four concurrent callers would depart at 0/1500/4500/9000 rather than one
 * spacing apart. The chain also keeps the gate correct when a waiter is
 * aborted, because the release always runs.
 */
async function throttle(
  waitImpl: (milliseconds: number, signal: AbortSignal) => Promise<void>,
  now: () => number,
  signal: AbortSignal,
  spacingMs: number,
): Promise<void> {
  const previous = gate
  let release!: () => void
  gate = new Promise<void>(resolve => { release = resolve })
  try {
    await previous
    signal.throwIfAborted()
    const delay = nextAllowedAt - now()
    if (delay > 0) await waitImpl(delay, signal)
    nextAllowedAt = Math.max(now(), nextAllowedAt) + spacingMs
  } finally {
    release()
  }
}

/**
 * No redirects, stored-credential mutation, or replay of business failures.
 *
 * A `403` marks the stored token as spent and is reported once; the host mints
 * a replacement, and {@link beginTokenRefresh} parks later requests on that
 * refresh so they resume the moment a usable token is stored. Network faults,
 * `429` and `5xx` keep the short backoff.
 */
export async function fetchLedger(fetchImpl: FetchLike, url: string, init: RequestInit, options: RecoveryOptions = {}): Promise<Response> {
  const signal = init.signal ?? AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)
  const request: RequestInit = { ...init, redirect: 'manual', signal }
  const waitImpl = options.wait ?? wait
  const now = options.now ?? Date.now
  const spacingMs = options.spacingMs ?? MIN_REQUEST_SPACING_MS
  const spaced = options.skipThrottle !== true && spacingMs > 0
  let transientRetries = 0
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    // Wait for the spacing gate first, then for any token refresh. Ordering the
    // refresh wait first would let concurrent callers all observe a finished
    // refresh and then all hit the wire together, which is the burst the gate
    // exists to prevent; the gate serialises them so each re-checks in turn.
    if (spaced) await throttle(waitImpl, now, signal, spacingMs)
    // A refusal spends the token and the host starts minting a replacement.
    // Waiting for *that* is exact, unlike guessing an interval: a fresh token
    // restores service immediately, so this returns as soon as it is stored.
    if (tokenSpent) await waitForRefresh(signal)
    let response: Response | undefined
    try { response = await fetchImpl(url, refreshLedgerRequest(url, request)) } catch (error) {
      if (signal.aborted || !options.retryTransient || transientRetries >= 1 || attempt >= 2) throw error
      transientRetries++
    }
    if (response) {
      // Each response spends one unit of the token's quota, whatever it said.
      requestsOnToken++
      // A refusal spends the rest: the host observes the returned verdict and
      // starts minting a replacement, so this request simply reports it.
      if (response.status === 403) tokenSpent = true
      const transient = options.retryTransient
        && (response.status === 429 || response.status >= 500 && response.status <= 599)
        && transientRetries < 1
      if (!transient) {
        if (!response.ok) void response.body?.cancel().catch(() => {})
        return response
      }
      transientRetries++
      // Release rejected bodies without allowing an untrusted stream to stall the deadline.
      void response.body?.cancel().catch(() => {})
    }
    signal.throwIfAborted()
    const delay = (attempt === 0 ? 300 : 900) + Math.floor((options.random ?? Math.random)() * 100)
    await waitImpl(delay, signal)
  }
}
