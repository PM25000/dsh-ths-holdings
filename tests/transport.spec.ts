import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import {
  beginTokenRefresh, DEFAULT_REQUEST_TIMEOUT_MS, fetchLedger, isTokenSuspectedStale,
  requestsUsedOnToken, resetLedgerThrottle, resolveTokenRefresh, shouldRetireToken,
} from '../src/transport.ts'

describe('bounded ledger transport recovery', () => {
  // The refresh wait and spent flag are module-wide, so every case starts clean.
  beforeEach(() => { resetLedgerThrottle() })
  it('gives a request enough deadline to outlast a token refresh', async () => {
    // A blocked request waits for the host's token refresh rather than a fixed
    // cooldown, so the deadline must cover a windowless browser run (~3 s).
    assert.ok(DEFAULT_REQUEST_TIMEOUT_MS > 10_000,
      `deadline ${DEFAULT_REQUEST_TIMEOUT_MS}ms must comfortably exceed a refresh`)
  })
  it('spends the token on a refusal and reports the verdict once', async () => {
    const requests: RequestInit[] = []
    const response = await fetchLedger(async (_url, init) => {
      requests.push(init)
      return new Response('', { status: 403 })
    }, 'https://ledger.test/read', { method: 'POST', headers: { Cookie: 'private-cookie' }, body: 'fixed=payload', redirect: 'follow' },
    { skipThrottle: true })
    // One attempt, one verdict: the host refreshes, not the transport.
    assert.equal(response.status, 403)
    assert.equal(requests.length, 1)
    assert.equal(isTokenSuspectedStale(), true)
    assert.equal(requests[0]!.redirect, 'manual')
    assert.equal(requests[0]!.body, 'fixed=payload')
    assert.equal(new Headers(requests[0]!.headers).get('cookie'), 'private-cookie')
  })
  it('parks a later request until the in-flight refresh resolves', async () => {
    await fetchLedger(async () => new Response('', { status: 403 }), 'https://ledger.test/read', {}, { skipThrottle: true })
    assert.equal(isTokenSuspectedStale(), true)

    beginTokenRefresh()
    let calls = 0
    const started = Date.now()
    const pending = fetchLedger(async () => { calls++; return new Response('', { status: 200 }) }, 'https://ledger.test/read', {}, { skipThrottle: true })
    // The request must not reach the wire while the refresh is pending.
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(calls, 0, 'a parked request must not issue a request')

    resolveTokenRefresh(true)
    const response = await pending
    assert.equal(response.status, 200)
    assert.equal(calls, 1)
    assert.equal(isTokenSuspectedStale(), false)
    assert.ok(Date.now() - started >= 30, 'the wait is what released it')
  })
  it('releases parked requests when the refresh fails, keeping the spent flag', async () => {
    await fetchLedger(async () => new Response('', { status: 403 }), 'https://ledger.test/read', {}, { skipThrottle: true })
    beginTokenRefresh()
    let calls = 0
    const pending = fetchLedger(async () => { calls++; return new Response('', { status: 200 }) }, 'https://ledger.test/read', {}, { skipThrottle: true })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(calls, 0)
    // A failed refresh must still unblock callers, or one broken browser launch
    // would strand every later request.
    resolveTokenRefresh(false)
    assert.equal((await pending).status, 200)
    assert.equal(calls, 1)
    assert.equal(isTokenSuspectedStale(), true, 'a failed refresh leaves the token marked spent')
  })
  it('releases every rejected response body', async () => {
    let released = 0
    const response = await fetchLedger(
      async () => new Response(new ReadableStream({ cancel: () => { released++ } }), { status: 403 }),
      'https://ledger.test/read', {}, { skipThrottle: true })
    assert.equal(response.status, 403)
    assert.equal(released, 1)
  })
  it('retries a transient 5xx once', async () => {
    let calls = 0
    const result = await fetchLedger(
      async () => new Response('', { status: ++calls === 1 ? 503 : 200 }),
      'https://ledger.test/read', {}, { retryTransient: true, skipThrottle: true, wait: async () => {} })
    assert.equal(result.status, 200)
    assert.equal(calls, 2)
  })
  it('retries an ordinary transient failure once and never replays 401, redirects or business envelopes', async () => {
    let calls = 0
    await assert.rejects(fetchLedger(async () => { calls++; throw new Error('network') }, 'https://ledger.test/read', {}, { retryTransient: true, wait: async () => {} }))
    assert.equal(calls, 2)
    for (const status of [401, 302, 200]) {
      let count = 0
      await fetchLedger(async () => { count++; return new Response('{"error_code":"1"}', { status }) }, 'https://ledger.test/read', {})
      assert.equal(count, 1)
    }
  })
  it('retires a token before its quota runs out', async () => {
    // The quota measured 5-9 requests per token, so waiting for the gateway to
    // refuse means every token ends with a failure the user sees. The count
    // lets the host swap one in the background instead.
    const call = async (): Promise<void> => {
      await fetchLedger(async () => new Response('', { status: 200 }), 'https://ledger.test/read', {}, { skipThrottle: true })
    }
    for (let i = 0; i < 3; i++) {
      await call()
      assert.equal(shouldRetireToken(), false, `request ${i + 1} must not retire the token yet`)
    }
    await call()
    assert.equal(requestsUsedOnToken(), 4)
    assert.equal(shouldRetireToken(), true, 'the token is retired before the observed minimum')
  })
  it('gives a replacement token a full quota', async () => {
    await fetchLedger(async () => new Response('', { status: 200 }), 'https://ledger.test/read', {}, { skipThrottle: true })
    assert.equal(requestsUsedOnToken(), 1)
    beginTokenRefresh()
    resolveTokenRefresh(true)
    assert.equal(requestsUsedOnToken(), 0, 'a new token starts fresh')
    assert.equal(shouldRetireToken(), false)
  })
  it('retries a 5xx once and preserves the exact request across attempts', async () => {
    // The clock stays at zero, so both waits are visible: the 300 ms backoff
    // taken before the retry, then the 3000 ms spacing gate the retry passes.
    const waits: number[] = [], requests: RequestInit[] = []
    const response = await fetchLedger(async (_url, init) => {
      requests.push(init)
      return new Response('', { status: requests.length < 2 ? 503 : 200 })
    }, 'https://ledger.test/read', { method: 'POST', headers: { Cookie: 'private-cookie' }, body: 'fixed=payload', redirect: 'follow' }, {
      retryTransient: true, random: () => 0, now: () => 0, wait: async ms => { waits.push(ms) },
    })
    assert.equal(response.status, 200)
    assert.equal(requests.length, 2)
    assert.deepEqual(waits, [300, 3000])
    for (const init of requests) {
      assert.equal(init.redirect, 'manual'); assert.equal(init.body, 'fixed=payload')
      assert.equal(new Headers(init.headers).get('cookie'), 'private-cookie')
      assert.equal(init.signal, requests[0]!.signal)
    }
  })
  it('respects a pre-cancelled call without issuing a request', async () => {
    const controller = new AbortController(); controller.abort()
    let calls = 0
    await assert.rejects(fetchLedger(async () => { calls++; return new Response('') }, 'https://ledger.test/read', { signal: controller.signal }), { name: 'AbortError' })
    assert.equal(calls, 0)
  })
  it('cancels the request when the caller deadline expires', async () => {
    let calls = 0
    await assert.rejects(
      fetchLedger(async () => { calls++; return new Response('', { status: 503 }) }, 'https://ledger.test/read', { signal: AbortSignal.timeout(20) },
        { retryTransient: true, wait: async (ms, signal) => { await new Promise((_r, reject) => { const t = setTimeout(() => reject(new Error('unexpected')), ms); signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason) }, { once: true }) }) } }),
      { name: 'TimeoutError' },
    )
    assert.equal(calls, 1)
  })
  it('holds a second caller until the spacing gate opens', async () => {
    resetLedgerThrottle()
    let clock = 0
    const order: string[] = []
    const waitImpl = async (ms: number): Promise<void> => { clock += ms }
    await fetchLedger(async () => { order.push('first'); return new Response('{}', { status: 200 }) },
      'https://ledger.test/read', {}, { wait: waitImpl, now: () => clock })
    await fetchLedger(async () => { order.push('second'); return new Response('{}', { status: 200 }) },
      'https://ledger.test/read', {}, { wait: waitImpl, now: () => clock })
    assert.deepEqual(order, ['first', 'second'])
    assert.equal(clock, 3000)
  })
})
