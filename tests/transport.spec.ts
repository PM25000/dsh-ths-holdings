import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { DEFAULT_REQUEST_TIMEOUT_MS, fetchLedger, resetLedgerThrottle } from '../src/transport.ts'
import { CookieSession } from '../src/token-refresh-scheduler.ts'

describe('bounded ledger transport recovery', () => {
  beforeEach(() => { resetLedgerThrottle() })
  it('gives a request enough deadline to outlast a token refresh', async () => {
    // A blocked request waits for the host's token refresh rather than a fixed
    // cooldown, so the deadline must cover a windowless browser run (~3 s).
    assert.ok(DEFAULT_REQUEST_TIMEOUT_MS > 10_000,
      `deadline ${DEFAULT_REQUEST_TIMEOUT_MS}ms must comfortably exceed a refresh`)
  })
  it('returns a refusal once without a session recovery policy', async () => {
    const requests: RequestInit[] = []
    const response = await fetchLedger(async (_url, init) => {
      requests.push(init)
      return new Response('', { status: 403 })
    }, 'https://ledger.test/read', { method: 'POST', headers: { Cookie: 'private-cookie' }, body: 'fixed=payload', redirect: 'follow' },
    { skipThrottle: true })
    // One attempt, one verdict: the host refreshes, not the transport.
    assert.equal(response.status, 403)
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.redirect, 'manual')
    assert.equal(requests[0]!.body, 'fixed=payload')
    assert.equal(new Headers(requests[0]!.headers).get('cookie'), 'private-cookie')
  })
  for (const success of [true, false]) {
    it('re-reads the credential after waiting on a refresh, success=' + success, async () => {
      const old = 'userid=test; v=' + 'A'.repeat(72)
      let saved = old
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      const session = new CookieSession({
        read: async () => saved, apply: async value => { saved = value },
        refresh: async () => { started.resolve(); await release.promise; return { ok: success, token: 'B'.repeat(72) } },
      })
      const recovery = session.recover(old, AbortSignal.timeout(2000))
      await started.promise
      const sent: string[] = []
      const pending = fetchLedger(async (_, init) => {
        sent.push(new Headers(init.headers).get('cookie')!)
        return new Response('')
      }, 'https://ledger.test/read', { headers: { Cookie: old } }, { session, spacingMs: 0 })
      await new Promise(done => setImmediate(done))
      assert.equal(sent.length, 0)
      release.resolve()
      assert.equal(await recovery, success)
      await pending
      assert.equal(saved === old, !success)
      assert.deepEqual(sent, [saved])
    })
  }
  it('cancels a queued request immediately without allowing the next one to overtake', async () => {
    const blocked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const sent: number[] = []
    let now = 0
    const send = (id: number, signal?: AbortSignal) => fetchLedger(async () => {
      sent.push(id)
      return new Response('')
    }, 'https://ledger.test/read', { signal }, { now: () => now, wait: async ms => {
      blocked.resolve(); await release.promise; now += ms
    } })
    await send(1)
    const first = send(2)
    await blocked.promise
    const controller = new AbortController()
    const second = send(3, controller.signal)
    const last = send(4)
    controller.abort()
    try {
      await assert.rejects(second, { name: 'AbortError' })
      assert.deepEqual(sent, [1])
    } finally { release.resolve() }
    await Promise.all([first, last])
    assert.deepEqual(sent, [1, 2, 4])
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
    await assert.rejects(fetchLedger(async () => { calls++; throw new Error('network') }, 'https://ledger.test/read', {}, { retryTransient: true, skipThrottle: true, wait: async () => {} }))
    assert.equal(calls, 2)
    for (const status of [401, 302, 200]) {
      let count = 0
      await fetchLedger(async () => { count++; return new Response('{"error_code":"1"}', { status }) }, 'https://ledger.test/read', {}, { skipThrottle: true })
      assert.equal(count, 1)
    }
  })
  it('never starts a browser just for reading many healthy snapshots', async () => {
    let runs = 0
    const session = new CookieSession({ read: async () => 'userid=one; v=fixture',
      apply: async () => {}, refresh: async () => { runs++; return { ok: false } } })
    for (let n = 0; n < 15; n++) {
      await fetchLedger(async () => new Response(''), 'https://ledger.test/', {
        headers: { Cookie: 'userid=one; v=fixture' },
      }, { session, spacingMs: 0 })
    }
    assert.equal(runs, 0)
  })
  it('uses a finite retry budget and respects Retry-After', async () => {
    let calls = 0
    const session = new CookieSession({ read: async () => 'userid=test', apply: async () => {} })
    const request = (retry: boolean) => fetchLedger(async () => {
      calls++
      return new Response(null, { status: 403, headers: retry ? { 'Retry-After': '60' } : {} })
    }, 'https://ledger.test/', { headers: { Cookie: 'userid=test' } }, { session, skipThrottle: true, wait: async () => {} })
    await request(true)
    assert.equal(calls, 1)
    await request(false)
    assert.equal(calls, 4)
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

it('does not combine a queued request for A with credentials from B', async () => {
  const session = new CookieSession({ read: async () => 'userid=B', apply: async () => {} })
  let sent = 0
  await assert.rejects(fetchLedger(async () => { sent++; return new Response('') },
    'https://ledger.test/', { headers: { Cookie: 'userid=A' } }, { session, spacingMs: 0 }), /登录已更改/)
  assert.equal(sent, 0)
})

it('uses the replacement credential for the recovery request and stops on a second refusal', async () => {
  let saved = 'userid=fixture; v=' + 'A'.repeat(72)
  const previous = saved
  const sent: string[] = []
  const session = new CookieSession({
    read: async () => saved, apply: async next => { saved = next },
    refresh: async () => ({ ok: true, token: 'B'.repeat(72) }),
  })
  const response = await fetchLedger(async (_, init) => {
    sent.push(new Headers(init.headers).get('Cookie')!)
    return new Response(null, { status: 403 })
  }, 'https://ledger.test/', { headers: { Cookie: previous } },
  { session, spacingMs: 0, wait: async () => {} })
  assert.equal(response.status, 403)
  assert.notEqual(previous, saved)
  assert.deepEqual(sent, [previous, previous, previous, saved])
})
