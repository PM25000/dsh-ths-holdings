/** Bounded recovery for the plugin's read-only ledger requests. */
export interface CookieRecovery {
  current(cookie: string, signal: AbortSignal): Promise<string>
  recover(cookie: string, signal: AbortSignal): Promise<boolean>
  message(): string
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>
interface RecoveryOptions {
  session?: CookieRecovery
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

// The spacing gate is shared, but account state and recovery belong to the host.
export function resetLedgerThrottle(): void {
  nextAllowedAt = 0
  gate = Promise.resolve()
}

/** Stop waiting without cancelling shared work for other callers. */
export async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let cancel!: () => void
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([operation, aborted]) }
  finally { signal.removeEventListener('abort', cancel) }
}

async function throttle(
  waitImpl: (milliseconds: number, signal: AbortSignal) => Promise<void>,
  now: () => number,
  signal: AbortSignal,
  spacingMs: number,
  prepare: () => Promise<void>,
): Promise<void> {
  const previous = gate
  let release!: () => void
  const reservation = new Promise<void>(resolve => { release = resolve })
  // A cancelled middle waiter must not let its successor jump the queue.
  gate = previous.then(() => reservation)
  try {
    await abortable(previous, signal)
    signal.throwIfAborted()
    const delay = nextAllowedAt - now()
    if (delay > 0) await waitImpl(delay, signal)
    await prepare()
    nextAllowedAt = Math.max(now(), nextAllowedAt) + spacingMs
  } finally {
    release()
  }
}

/** Read-only requests share one deadline including queueing, recovery and retries. */
export async function fetchLedger(fetchImpl: FetchLike, url: string, init: RequestInit, options: RecoveryOptions = {}): Promise<Response> {
  const signal = init.signal ?? AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)
  const request: RequestInit = { ...init, redirect: 'manual', signal }
  const waitImpl = options.wait ?? wait
  const now = options.now ?? Date.now
  const spacingMs = options.spacingMs ?? MIN_REQUEST_SPACING_MS
  const spaced = options.skipThrottle !== true && spacingMs > 0
  const session = options.session
  const cookie = session ? new Headers(init.headers).get('Cookie') : null
  let retriedTransient = false
  let refreshed = false
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    let sent = cookie
    const prepare = async () => {
      if (!session || !cookie) return
      sent = await session.current(cookie, signal)
      const headers = new Headers(init.headers)
      headers.set('Cookie', sent)
      request.headers = headers
    }
    if (spaced) await throttle(waitImpl, now, signal, spacingMs, prepare)
    else await prepare()
    signal.throwIfAborted()
    let response: Response | undefined
    try { response = await fetchImpl(url, request) } catch (error) {
      if (signal.aborted || !options.retryTransient || retriedTransient || attempt >= 2) throw error
      retriedTransient = true
    }
    if (response) {
      if (response.ok) return response
      void response.body?.cancel().catch(() => {})
      if (response.headers.has('retry-after')) return response
      if (response.status === 403 && session && sent && !refreshed) {
        // A brief refusal can clear without changing the user's session.
        if (attempt >= 2) {
          if (!await session.recover(sent, signal)) return response
          refreshed = true
          continue
        }
      } else {
        const transient = response.status === 429 || (response.status >= 500 && response.status <= 599)
        if (!options.retryTransient || !transient || retriedTransient || attempt >= 2) return response
        retriedTransient = true
      }
    }
    signal.throwIfAborted()
    const delay = (attempt === 0 ? 300 : 900) + Math.floor((options.random ?? Math.random)() * 100)
    await waitImpl(delay, signal)
  }
}
